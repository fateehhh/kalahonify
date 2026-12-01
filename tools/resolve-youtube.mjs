/**
 * Mencari video YouTube paling cocok untuk setiap track di data/catalog.json,
 * lalu menulis data/media.json yang dipakai app untuk memutar lagu in-page.
 *
 * YouTube dipilih karena satu-satunya sumber gratis yang bisa diputar tanpa
 * login dan jangkauannya paling luas untuk katalog ini; video diputar lewat
 * player resmi YouTube (bukan stream ilegal).
 *
 * Pakai:
 *   node tools/resolve-youtube.mjs              # pakai cache, hanya resolve yang belum ada
 *   node tools/resolve-youtube.mjs --refresh    # query ulang semua track
 *   node tools/resolve-youtube.mjs --limit=10   # coba beberapa track saja
 */

import { readFile, writeFile } from 'node:fs/promises';

const CACHE_PATH = 'tools/.youtube-cache.json';
const CATALOG_PATH = 'data/catalog.json';
const OUT_PATH = 'data/media.json';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const QUERY_DELAY_MS = 500;   // jeda antar query supaya tidak kena rate-limit
const CONCURRENCY = 2;
const MIN_SCORE = 11;         // skor minimal agar dianggap yakin
const REFRESH = process.argv.includes('--refresh');
const RETRY_MISS = process.argv.includes('--retry-miss');
const DEBUG = (process.argv.find((a) => a.startsWith('--debug=')) || '').split('=')[1];
const LIMIT = Number((process.argv.find((a) => a.startsWith('--limit=')) || '').split('=')[1]) || 0;

const norm = (s) =>
  (s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const parseDuration = (text) => {
  const parts = String(text || '').split(':').map(Number);
  if (!parts.length || parts.some((n) => Number.isNaN(n))) return 0;
  return parts.reduce((total, n) => total * 60 + n, 0);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadJson(path, fallback) {
  return readFile(path, 'utf8')
    .then((text) => JSON.parse(text))
    .catch(() => fallback);
}

async function fetchText(url, { retries = 4 } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    let res;
    try {
      res = await fetch(url, {
        headers: {
          'User-Agent': UA,
          'Accept-Language': 'en-US,en;q=0.9',
          Cookie: 'CONSENT=YES+1',
        },
      });
    } catch (err) {
      if (attempt < retries) {
        await sleep(2000 * (attempt + 1));
        continue;
      }
      throw new Error(`fetch gagal: ${err.cause?.code || err.message}`);
    }
    if (res.ok) return res.text();
    if ((res.status === 429 || res.status >= 500) && attempt < retries) {
      await sleep(2000 * (attempt + 1));
      continue;
    }
    throw new Error(`HTTP ${res.status} ${url}`);
  }
}

/** Ambil objek ytInitialData dari HTML hasil pencarian YouTube. */
function extractInitialData(html) {
  const marker = 'ytInitialData';
  const start = html.indexOf(marker);
  if (start < 0) throw new Error('ytInitialData tidak ditemukan');
  const brace = html.indexOf('{', start);
  let depth = 0;
  for (let i = brace; i < html.length; i += 1) {
    const ch = html[i];
    if (ch === '"') {                       // lewati string JSON (bisa berisi { } )
      i += 1;
      while (i < html.length && html[i] !== '"') {
        if (html[i] === '\\') i += 1;
        i += 1;
      }
    } else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return JSON.parse(html.slice(brace, i + 1));
    }
  }
  throw new Error('ytInitialData tidak lengkap');
}

function collectVideos(node, out) {
  if (!node || typeof node !== 'object') return out;
  if (node.videoRenderer) out.push(node.videoRenderer);
  for (const value of Object.values(node)) collectVideos(value, out);
  return out;
}

const text = (runs) => (runs || []).map((r) => r.text || '').join('');

function scoreCandidate(v, band, track) {
  const title = text(v.title?.runs) || v.title?.simpleText || '';
  const channel = text(v.ownerText?.runs) || v.longBylineText?.runs?.[0]?.text || '';
  const duration = parseDuration(v.lengthText?.simpleText);
  const nt = norm(title);
  const nband = norm(band.name);

  // Cocokkan kata judul (tanpa "feat."), toleran urutan dan tanda baca.
  const words = (s) => norm(s).split(' ').filter(Boolean);
  const titleWords = new Set(words(title));
  const targetWords = words(track.title).filter((w) => !['feat', 'ft', 'featuring'].includes(w));
  const hits = targetWords.filter((w) => titleWords.has(w)).length;
  const coverage = targetWords.length ? hits / targetWords.length : 0;

  let score = 0;
  if (coverage === 1) score += 6;
  else if (coverage >= 0.7) score += 3;
  else if (coverage >= 0.5) score += 1;
  else return { score: -Infinity, title, channel, duration };

  if (nt.includes(nband) || norm(channel).includes(nband)) score += 5;
  if (/topic\s*$/.test(norm(channel))) score += 2;                 // channel auto-generated label
  const official = /official (audio|video|music video|lyric)|lyric video|visualizer|\bmv\b|\bm v\b/.test(nt);
  if (official) score += 2;
  const alternate = /\b(cover|karaoke|nightcore|slowed|reverb|reaction|tutorial|lesson|playthrough|rehearsal|acoustic)\b/.test(nt)
    || (!track.instrumental && /\blive\b/.test(nt));
  if (alternate) return { score: -Infinity, title, channel, duration };

  if (track.duration && duration) {
    const diff = Math.abs(duration - track.duration);
    if (official) {
      if (diff <= 120) score += 6;          // MV sering punya intro/outro
      else if (diff <= 180) score += 3;
    } else if (diff <= 4) score += 6;
    else if (diff <= 12) score += 3;
    else if (diff > 30) score -= 10;
  }
  return { score, title, channel, duration };
}

async function searchVideos(query) {
  const url =
    'https://www.youtube.com/results?search_query=' +
    encodeURIComponent(query) +
    '&sp=EgIQAQ%3D%3D&hl=en';
  const html = await fetchText(url);
  const data = extractInitialData(html);
  return collectVideos(data, []);
}

async function isEmbeddable(videoId) {
  try {
    const url =
      'https://www.youtube.com/oembed?url=' +
      encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`) +
      '&format=json';
    const res = await fetch(url, { headers: { 'User-Agent': UA } });
    return res.ok;
  } catch {
    return false;
  }
}

function buildQueries(band, track) {
  const noFeat = track.title
    .replace(/\s*[([{]\s*(?:feat|ft)\.?[^)\]}]*[)\]}]/gi, '')
    .trim();
  return [...new Set([
    `${band.name} ${noFeat}`,
    `${band.name} ${track.title}`,
    `${noFeat} ${band.name} audio`,
  ])];
}

async function resolveTrack(band, track) {
  const queries = buildQueries(band, track);

  const seen = new Set();
  const ranked = [];
  for (const query of queries) {
    let videos = [];
    try {
      videos = await searchVideos(query);
    } catch (err) {
      if (!ranked.length) throw err;
      continue;
    }
    for (const v of videos) {
      if (seen.has(v.videoId)) continue;
      seen.add(v.videoId);
      const scored = scoreCandidate(v, band, track);
      if (scored.score > 0) ranked.push({ v, query, ...scored });
    }
    if (ranked.some((r) => r.score >= MIN_SCORE)) break;   // sudah cukup yakin
    await sleep(250);
  }

  if (!seen.size) throw new Error('pencarian kosong');   // jangan cache, coba lagi nanti

  ranked.sort((a, b) => b.score - a.score);
  for (const cand of ranked.slice(0, 5)) {
    if (cand.score < MIN_SCORE) break;
    if (!(await isEmbeddable(cand.v.videoId))) continue;
    return {
      videoId: cand.v.videoId,
      title: cand.title,
      channel: cand.channel,
      duration: cand.duration,
      score: Math.round(cand.score * 10) / 10,
      query: cand.query,
    };
  }
  return null;
}

async function pool(items, worker, concurrency) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: concurrency }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await worker(items[index], index);
      await sleep(QUERY_DELAY_MS);
    }
  });
  await Promise.all(runners);
  return results;
}

async function main() {
  const catalog = JSON.parse(await readFile(CATALOG_PATH, 'utf8'));
  const cache = await loadJson(CACHE_PATH, {});

  // Satu entri per (band, judul track); durasi diambil yang paling sering muncul.
  const tracks = new Map();
  for (const band of catalog.bands || []) {
    for (const album of band.albums || []) {
      for (const track of album.tracks || []) {
        const key = `${band.slug}|${norm(track.title)}`;
        const entry = tracks.get(key) || { band, track: { title: track.title }, durations: [] };
        if (track.duration) entry.durations.push(track.duration);
        tracks.set(key, entry);
      }
    }
  }

  let todo = [...tracks.entries()];
  if (DEBUG) {
    const needle = norm(DEBUG);
    for (const [key, entry] of todo) {
      if (!key.includes(needle)) continue;
      const counts = new Map();
      for (const d of entry.durations) counts.set(d, (counts.get(d) || 0) + 1);
      const duration = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || 0;
      console.log(`\nKEY ${key} (dur ${duration})`);
      const seen = new Set();
      for (const query of buildQueries(entry.band, { ...entry.track, duration })) {
        console.log(`  QUERY: ${query}`);
        let videos = [];
        try { videos = await searchVideos(query); } catch (err) { console.log(`    ERR ${err.message}`); continue; }
        const ranked = videos
          .filter((v) => !seen.has(v.videoId))
          .map((v) => { seen.add(v.videoId); return { v, ...scoreCandidate(v, entry.band, { ...entry.track, duration }) }; })
          .filter((r) => r.score > 0)
          .sort((a, b) => b.score - a.score)
          .slice(0, 6);
        for (const r of ranked) {
          const embed = await isEmbeddable(r.v.videoId);
          console.log(`    ${r.score} ${embed ? 'EMBED' : 'NO-EMBED'} ${r.v.videoId} | ${r.title} | ${r.channel} | ${r.duration}s`);
        }
        await sleep(300);
      }
    }
    return;
  }
  if (!REFRESH) {
    todo = todo.filter(([key]) => cache[key] === undefined || (RETRY_MISS && cache[key] === null));
  }
  if (LIMIT) todo = todo.slice(0, LIMIT);
  console.log(`Resolve ${todo.length} track (${tracks.size} unik, cache ${Object.keys(cache).length}).`);

  let done = 0;
  await pool(
    todo,
    async ([key, entry]) => {
      const counts = new Map();
      for (const d of entry.durations) counts.set(d, (counts.get(d) || 0) + 1);
      const duration = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || 0;
      try {
        const found = await resolveTrack(entry.band, { ...entry.track, duration });
        cache[key] = found || null;
        console.log(`${found ? 'OK ' : 'MISS'} ${key}${found ? ` -> ${found.videoId} (${found.score}) ${found.title}` : ''}`);
      } catch (err) {
        console.error(`ERR  ${key}: ${err.message}`);
      }
      done += 1;
      if (done % 10 === 0) await writeFile(CACHE_PATH, JSON.stringify(cache, null, 1));
    },
    CONCURRENCY,
  );

  await writeFile(CACHE_PATH, JSON.stringify(cache, null, 1));

  const entries = {};
  for (const [key, value] of Object.entries(cache)) {
    if (!value) continue;
    const { score, query, ...media } = value;
    entries[key] = { provider: 'youtube', ...media };
  }
  const resolvedKeys = Object.keys(entries);
  const totalKeys = tracks.size;
  await writeFile(
    OUT_PATH,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        provider: 'youtube',
        note: 'Diputar lewat IFrame Player resmi YouTube. Track tanpa entri berarti tidak ada video yang cocok/embed-able.',
        resolvedAtGeneration: resolvedKeys.length,
        totalTracks: totalKeys,
        entries,
      },
      null,
      1,
    ) + '\n',
  );

  const missing = [...tracks.keys()].filter((key) => !entries[key]);
  console.log(`\nSelesai: ${resolvedKeys.length}/${totalKeys} track punya audio YouTube.`);
  if (missing.length) console.log(`Belum ada: ${missing.join(', ')}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});