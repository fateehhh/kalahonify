/**
 * Mengambil chord sheet (kunci gitar) dari Ultimate Guitar untuk setiap track
 * di data/catalog.json, lalu menulis data/chords.json.
 *
 * Pemakaian:
 *   node tools/resolve-chords.mjs [opsi]
 *
 * Opsi:
 *   --limit=80        maksimum track yang diproses dalam satu run (default 80)
 *   --budget=480000   berhenti memulai track baru setelah MS milidetik (default 8 menit)
 *   --concurrency=1   jumlah worker paralel (default 1, aman untuk rate limit)
 *   --retry-miss      coba lagi track yang sebelumnya tercatat "tidak ada chord"
 *   --refresh         abaikan hasil per-track di cache (resolve ulang)
 *   --no-cache        abaikan cache HTTP (pencarian & halaman tab)
 *   --only=NAMA       proses hanya key yang mengandung NAMA (tanpa tanda baca)
 *   --debug=NAMA      cetak kandidat hasil pencarian untuk key yang mengandung NAMA, lalu keluar
 *
 * Cache HTTP + hasil: tools/.ug-cache.json.
 * Output ditulis bertahap, jadi run yang terpotong tetap menghasilkan JSON valid.
 * Track tanpa halaman chord di UG tidak dimasukkan (tombol Chord di UI dinonaktifkan).
 *
 * Catatan: halaman publik Ultimate Guitar saja. Songsterr tidak digunakan karena
 * kebijakan robots/AI-nya melarang akses otomatis.
 */

import { readFile, writeFile } from 'node:fs/promises';

const CATALOG_PATH = 'data/catalog.json';
const OUT_PATH = 'data/chords.json';
const CACHE_PATH = 'tools/.ug-cache.json';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const HEADERS = {
  'User-Agent': UA,
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  Referer: 'https://www.ultimate-guitar.com/',
};
const REQUEST_TIMEOUT_MS = 25000;
const REQ_DELAY_MS = 1200; // jeda antar request supaya tidak kena rate-limit
const SEARCH_URL = 'https://www.ultimate-guitar.com/search.php';
const MAX_TABS_PER_TRACK = 3;

const argvValue = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const argvFlag = (name) => process.argv.includes(`--${name}`);

const LIMIT = Math.max(0, Number(argvValue('limit', '80')) || 0);
const BUDGET_MS = Math.max(0, Number(argvValue('budget', '480000')) || 0);
const CONCURRENCY = Math.max(1, Number(argvValue('concurrency', '1')) || 1);
const RETRY_MISS = argvFlag('retry-miss');
const REFRESH = argvFlag('refresh');
const NO_CACHE = argvFlag('no-cache');
const ONLY = argvValue('only', '');
const DEBUG = argvValue('debug', '');

/** norm(s) sesuai kontrak data/chords.json. */
const norm = (s) =>
  (s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function loadJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return fallback;
  }
}

/* ------------------------------------------------------------------ *
 * HTML / JSON store
 * ------------------------------------------------------------------ */

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  rsquo: '\u2019',
  lsquo: '\u2018',
  rdquo: '\u201d',
  ldquo: '\u201c',
  sbquo: '\u201a',
  bdquo: '\u201e',
  hellip: '\u2026',
  mdash: '\u2014',
  ndash: '\u2013',
  minus: '\u2212',
  middot: '\u00b7',
  bull: '\u2022',
  times: '\u00d7',
  divide: '\u00f7',
  deg: '\u00b0',
  copy: '\u00a9',
  reg: '\u00ae',
  trade: '\u2122',
  euro: '\u20ac',
  pound: '\u00a3',
  yen: '\u00a5',
  cent: '\u00a2',
  sect: '\u00a7',
  para: '\u00b6',
  micro: '\u00b5',
  frac12: '\u00bd',
  frac14: '\u00bc',
  frac34: '\u00be',
  laquo: '\u00ab',
  raquo: '\u00bb',
  eacute: '\u00e9',
  egrave: '\u00e8',
  ecirc: '\u00ea',
  agrave: '\u00e0',
  aacute: '\u00e1',
  acirc: '\u00e2',
  auml: '\u00e4',
  aring: '\u00e5',
  ccedil: '\u00e7',
  iacute: '\u00ed',
  ntilde: '\u00f1',
  oacute: '\u00f3',
  ocirc: '\u00f4',
  ouml: '\u00f6',
  oslash: '\u00f8',
  uacute: '\u00fa',
  uuml: '\u00fc',
  szlig: '\u00df',
};

function decodeEntities(text) {
  return String(text).replace(/&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]{1,31});/g, (match, entity) => {
    if (entity[0] === '#') {
      const hex = entity[1] === 'x' || entity[1] === 'X';
      const code = parseInt(hex ? entity.slice(2) : entity.slice(1), hex ? 16 : 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return match;
      try {
        return String.fromCodePoint(code);
      } catch {
        return match;
      }
    }
    const named = NAMED_ENTITIES[entity.toLowerCase()];
    return named === undefined ? match : named;
  });
}

/** Ambil objek JSON dari <div class="js-store" data-content="...">. */
function extractStore(html) {
  let pos = 0;
  while (pos < html.length) {
    pos = html.indexOf('js-store', pos);
    if (pos < 0) break;
    const tagStart = html.lastIndexOf('<', pos);
    const tagEnd = html.indexOf('>', pos);
    pos += 1;
    if (tagStart < 0 || tagEnd < 0) continue;
    const tag = html.slice(tagStart, tagEnd + 1);
    const attr = tag.match(/data-content="([^"]*)"/);
    if (!attr) continue;
    try {
      const json = JSON.parse(decodeEntities(attr[1]));
      if (json && json.store) return json;
    } catch {
      /* coba kemunculan js-store berikutnya */
    }
  }
  return null;
}

/**
 * Ambil HTML. Ultimate Guitar membalas 404 untuk pencarian tanpa hasil
 * (dengan body + js-store yang valid), jadi 404 dikembalikan apa adanya
 * dan pemanggil yang memutuskan artinya.
 */
async function fetchText(url, { retries = 2 } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    let res;
    try {
      res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (err) {
      if (attempt < retries) {
        await sleep(1500 * (attempt + 1));
        continue;
      }
      throw new Error(`fetch gagal: ${err.cause?.code || err.name || err.message}`);
    }
    if (res.ok || res.status === 404) return res.text();
    if ((res.status === 429 || res.status >= 500) && attempt < retries) {
      await sleep(2000 * (attempt + 1));
      continue;
    }
    throw new Error(`HTTP ${res.status} ${url}`);
  }
}

/* ------------------------------------------------------------------ *
 * Konversi BBCode -> teks + baris terstruktur
 * ------------------------------------------------------------------ */

// Tag BBCode UG yang dikenal. [Intro]/[Verse 1]/... bukan tag, jadi dibiarkan
// sebagai teks lalu disaring terpisah oleh isSectionMarker().
const TAG_RE =
  /\[\/?(?:tab|ch|crd|b|i|u|s|size|color|colour|font|centre|center|left|right|quote|spoiler|url|img|code|list|tr|td|\*)(?:=[^\]]*)?\]/gi;

const cleanLine = (raw) =>
  decodeEntities(String(raw).replace(TAG_RE, ''))
    .replace(/\u00a0/g, ' ')
    .replace(/\s+$/g, '')
    .trim();

const DUP_MARKER_RE = /^\.{3}\s*\(\s*\d+\s*duplicate lines?\s*\)$/i;

const SECTION_WORDS =
  /^(?:intro|outro|verse|pre[\s-]?chorus|post[\s-]?chorus|chorus|bridge|interlude|solo|refrain|instrumental|hook|breakdown|coda|finale|ending|prelude|tuning|capo|key|chords used|chords|rhythm|lead|riff|pattern)\b/i;

function isSectionMarker(text) {
  const bare = text.trim().replace(/^[[(]+/, '').replace(/[\])]+$/, '').replace(/:+$/, '').trim();
  if (!bare) return false;
  if (!SECTION_WORDS.test(bare)) return false;
  return bare.length <= 60 && !/[.!?]/.test(bare);
}

// Token chord. Root wajib huruf besar A-G supaya kata lirik ("Every", "And")
// tidak ikut terdeteksi.
const CHORD_ROOT_RE = /^(?:N\.?C\.?|[A-G](?:#|b|##|bb)?(?:maj|min|dim|aug|sus|add|alt|no|dom|m|M|Δ|°|ø|\+|-|[0-9]|\/|\(|\)|#|b)*)$/;
const FINGERING_RE = /^[xX0-9]{4,6}$/;

function isChordToken(token) {
  const t = token.replace(/^[|([]+/, '').replace(/[|)\]]+$/, '').trim();
  if (!t) return true; // pemisah netral
  if (FINGERING_RE.test(t)) return false;
  if (/^(?:x\d+|\d+x|N\.?C\.?)$/i.test(t)) return true;
  return CHORD_ROOT_RE.test(t);
}

function isChordLine(text) {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return false;
  const chordTokens = tokens.filter(isChordToken).length;
  return chordTokens >= 1 && chordTokens / tokens.length >= 0.6;
}

const isFingeringLine = (text) => text.split(/\s+/).some((t) => FINGERING_RE.test(t.replace(/^[|([]+/, '').replace(/[|)\]]+$/, '')));

// Baris tablature ASCII ("e|--4--|", "B|---5-|") bukan chord maupun lirik.
const ASCII_TAB_RE = /^[eEbBgGdDaA]\s*\|[-0-9|~/\\()^*+.hpbrxtsv,'\u2019\s]*\|?\s*$/;
const isAsciiTabLine = (text) => ASCII_TAB_RE.test(text);

/**
 * Ubah konten wiki_tab menjadi daftar baris teks (tanpa tag). Tag [tab]/[/tab]
 * diganti newline supaya baris tidak saling menempel, lalu penandanya dibuang.
 */
function toTextLines(content) {
  const marked = String(content)
    .replace(/\r\n?/g, '\n')
    .replace(/\[tab\]/gi, '\n\u0001\n')
    .replace(/\[\/tab\]/gi, '\n\u0002\n');
  return marked
    .split('\n')
    .filter((raw) => !/[\u0001\u0002]/.test(raw))
    .map((raw) => cleanLine(raw));
}

/** Pasangkan baris chord dengan baris lirik berikutnya. */
function buildLines(textLines) {
  const flat = [];
  for (const text of textLines) {
    if (!text) continue;
    if (DUP_MARKER_RE.test(text)) continue;
    if (isSectionMarker(text)) continue;
    if (isFingeringLine(text)) continue;
    if (isAsciiTabLine(text)) continue;
    flat.push(text);
  }
  const lines = [];
  for (let i = 0; i < flat.length; i += 1) {
    const text = flat[i];
    if (isChordLine(text)) {
      let lyric = '';
      if (flat[i + 1] !== undefined && !isChordLine(flat[i + 1])) {
        lyric = flat[i + 1].replace(/\s+/g, ' ').trim();
        i += 1;
      }
      // Spasi di dalam baris chord dipertahankan (posisi chord terhadap lirik).
      lines.push({ chords: text.trim(), lyric });
    } else {
      lines.push({ chords: '', lyric: text.replace(/\s+/g, ' ').trim() });
    }
  }
  return lines;
}

function buildRaw(textLines) {
  const trimmed = [...textLines];
  while (trimmed.length && !trimmed[0]) trimmed.shift();
  while (trimmed.length && !trimmed[trimmed.length - 1]) trimmed.pop();
  const collapsed = [];
  let blanks = 0;
  for (const line of trimmed) {
    if (!line) {
      blanks += 1;
      if (blanks > 1) continue;
    } else {
      blanks = 0;
    }
    collapsed.push(line);
  }
  return collapsed.join('\n');
}

/* ------------------------------------------------------------------ *
 * Pencarian + pemilihan hasil
 * ------------------------------------------------------------------ */

function stripFeat(title) {
  return String(title)
    .replace(/\s*[([{]\s*(?:feat|ft|featuring|with|w\/)\b[^)\]}]*[)\]}]/gi, '')
    .replace(/\s*[-–]\s*(?:feat|ft)\b.*$/i, '')
    .replace(/\s+(?:feat|ft|featuring)\.?\s+.*$/i, '')
    .trim();
}

async function search(query) {
  const url = `${SEARCH_URL}?search_type=title&value=${encodeURIComponent(query)}`;
  const html = await fetchText(url);
  const store = extractStore(html);
  const data = store?.store?.page?.data;
  if (!data || !Array.isArray(data.results)) throw new Error('struktur pencarian tidak dikenal');
  return data.results
    .filter((r) => r && r.tab_url)
    .map((r) => ({
      id: r.id,
      song_name: r.song_name || '',
      artist_name: r.artist_name || '',
      type: r.type || '',
      votes: Number(r.votes) || 0,
      rating: Number(r.rating) || 0,
      tab_access_type: r.tab_access_type || '',
      tab_url: r.tab_url,
    }));
}

const containsAll = (needles, haystack) => needles.size > 0 && [...needles].every((t) => haystack.has(t));

function titleMatchScore(resultTitle, trackTitle) {
  const resultTokens = new Set(norm(resultTitle).split(' ').filter(Boolean));
  const trackTokens = new Set(norm(trackTitle).split(' ').filter(Boolean));
  if (!resultTokens.size || !trackTokens.size) return 0;
  const rt = norm(resultTitle);
  const tt = norm(trackTitle);
  if (rt === tt) return 3;
  if (containsAll(resultTokens, trackTokens) || containsAll(trackTokens, resultTokens)) return 2;
  const hits = [...trackTokens].filter((t) => resultTokens.has(t)).length;
  return hits / trackTokens.size >= 0.8 ? 1 : 0;
}

function artistMatches(resultArtist, bandName) {
  const a = norm(resultArtist);
  const b = norm(bandName);
  if (!a || !b) return 0;
  if (a === b) return 2;
  const short = a.length <= b.length ? a : b;
  const long = a.length <= b.length ? b : a;
  return short.length >= 4 && long.includes(short) ? 1 : 0;
}

function rankResults(results, band, track) {
  const trackTitle = stripFeat(track.title) || track.title;
  const ranked = [];
  for (const r of results) {
    if (norm(r.type) !== 'chords') continue; // hanya tipe "Chords" (bukan Tab/Bass/Drums/Ukulele)
    const artist = artistMatches(r.artist_name, band.name);
    if (!artist) continue;
    const title = titleMatchScore(r.song_name, trackTitle);
    if (!title) continue;
    const isPublic = r.tab_access_type.toLowerCase() === 'public';
    const score =
      title * 5 + artist * 4 + (isPublic ? 3 : 0) + Math.min(r.votes, 10) * 0.3 + Math.min(r.rating, 5) * 0.4;
    ranked.push({ r, score, title, artist, isPublic });
  }
  ranked.sort((x, y) => y.score - x.score || x.r.id - y.r.id);
  return ranked;
}

/** Ambil halaman tab dan konversi menjadi entri chord. */
function parseTabPage(html, url, band, track) {
  const store = extractStore(html);
  const view = store?.store?.page?.data?.tab_view;
  const content = view?.wiki_tab?.content;
  if (!content || typeof content !== 'string' || !content.trim()) {
    return { ok: false, reason: view?.blocked ? 'tab diblokir' : 'tanpa konten chord' };
  }
  const textLines = toTextLines(content);
  const lines = buildLines(textLines);
  const raw = buildRaw(textLines);
  if (!raw || !lines.length) return { ok: false, reason: 'konten kosong setelah parsing' };
  return {
    ok: true,
    entry: {
      url,
      artist: band.name,
      title: track.title,
      type: 'Chords',
      lines,
      raw,
    },
  };
}

async function resolveTrack(track, fetchers) {
  const band = track.band;
  const queries = [...new Set([`${band.name} ${stripFeat(track.title) || track.title}`, `${band.name} ${track.title}`])].filter(
    (q) => q.trim(),
  );

  const candidates = [];
  const seen = new Set();
  const errors = [];
  for (const query of queries) {
    let results;
    try {
      results = await fetchers.search(query);
    } catch (err) {
      errors.push(err);
      continue;
    }
    for (const cand of rankResults(results, band, track)) {
      if (seen.has(cand.r.tab_url)) continue;
      seen.add(cand.r.tab_url);
      candidates.push({ ...cand, query });
    }
    if (candidates.some((c) => c.score >= 15)) break;
  }

  // Semua pencarian gagal (jaringan/HTTP): jangan catat sebagai miss permanen.
  if (!candidates.length && errors.length === queries.length) {
    throw new Error(`pencarian gagal: ${errors[0].message}`);
  }

  candidates.sort((a, b) => b.score - a.score);
  const tried = [];
  for (const cand of candidates.slice(0, MAX_TABS_PER_TRACK)) {
    let html;
    try {
      html = await fetchers.tab(cand.r.tab_url);
    } catch (err) {
      tried.push(`${cand.r.tab_url} (${err.message})`);
      continue;
    }
    const parsed = parseTabPage(html, cand.r.tab_url, band, track);
    if (parsed.ok) return { entry: parsed.entry, url: cand.r.tab_url, score: cand.score, tried };
    tried.push(`${cand.r.tab_url} (${parsed.reason})`);
  }
  return { entry: null, tried, candidateCount: candidates.length };
}

/* ------------------------------------------------------------------ *
 * Main
 * ------------------------------------------------------------------ */

function collectTracks(catalog) {
  const tracks = new Map();
  for (const band of catalog.bands || []) {
    for (const album of band.albums || []) {
      for (const tr of album.tracks || []) {
        const key = `${band.slug}|${norm(tr.title)}`;
        if (!tracks.has(key)) tracks.set(key, { key, band, title: tr.title });
      }
    }
  }
  return tracks;
}

function buildOutput(entries, tracks) {
  const out = {};
  for (const [key, entry] of Object.entries(entries)) {
    if (entry && tracks.has(key)) out[key] = entry;
  }
  return {
    generatedAt: new Date().toISOString(),
    source: 'ultimate-guitar.com',
    entries: out,
  };
}

async function main() {
  const catalog = await loadJson(CATALOG_PATH, null);
  if (!catalog || !Array.isArray(catalog.bands)) throw new Error(`${CATALOG_PATH} tidak valid`);
  const tracks = collectTracks(catalog);

  const cache = await loadJson(CACHE_PATH, {});
  cache.searches = cache.searches || {};
  cache.tabs = cache.tabs || {};
  cache.entries = cache.entries || {};

  // Benih dari output sebelumnya supaya track yang sudah pernah selesai tidak diambil ulang.
  const previous = await loadJson(OUT_PATH, null);
  for (const [key, entry] of Object.entries(previous?.entries || {})) {
    if (cache.entries[key] === undefined) cache.entries[key] = entry;
  }

  const existingCount = Object.values(cache.entries).filter(Boolean).length;

  let todo;
  if (DEBUG) {
    todo = [...tracks.values()].filter((t) => t.key.includes(norm(DEBUG)) || t.key.includes(DEBUG));
  } else {
    todo = [...tracks.values()].filter(({ key }) => REFRESH || cache.entries[key] === undefined || (RETRY_MISS && cache.entries[key] === null));
    if (ONLY) todo = todo.filter(({ key }) => key.includes(norm(ONLY)));
    if (LIMIT) todo = todo.slice(0, LIMIT);
  }

  if (!DEBUG) {
    console.log(
      `Resolve ${todo.length} track (${tracks.size} unik, ${existingCount} sudah ada di cache). ` +
        `limit=${LIMIT || '-'} budget=${BUDGET_MS ? Math.round(BUDGET_MS / 1000) + 's' : '-'} concurrency=${CONCURRENCY}`,
    );
  }

  let dirty = false;
  const writeOutput = async () => {
    await writeFile(OUT_PATH, JSON.stringify(buildOutput(cache.entries, tracks), null, 1) + '\n');
  };
  const writeCache = async () => {
    await writeFile(CACHE_PATH, JSON.stringify(cache, null, 1));
  };

  const fetchers = {
    search: async (query) => {
      const cached = NO_CACHE ? undefined : cache.searches[query];
      if (cached && Array.isArray(cached.results)) return cached.results;
      const results = await search(query);
      cache.searches[query] = { at: new Date().toISOString(), results };
      await sleep(REQ_DELAY_MS);
      return results;
    },
    tab: async (url) => {
      const cached = NO_CACHE ? undefined : cache.tabs[url];
      if (cached && typeof cached.content === 'string') return cached.content;
      const content = await fetchText(url);
      cache.tabs[url] = { at: new Date().toISOString(), content };
      await sleep(REQ_DELAY_MS);
      return content;
    },
  };

  if (DEBUG) {
    for (const t of todo) {
      console.log(`\nKEY ${t.key} (${t.band.name} - ${t.title})`);
      for (const query of [`${t.band.name} ${stripFeat(t.title) || t.title}`, `${t.band.name} ${t.title}`]) {
        console.log(`  QUERY ${query}`);
        let results = [];
        try {
          results = await search(query);
        } catch (err) {
          console.log(`    ERR ${err.message}`);
          continue;
        }
        const ranked = rankResults(results, t.band, t);
        console.log(`    ${results.length} hasil, ${ranked.length} kandidat "Chords"`);
        for (const c of ranked.slice(0, 8)) {
          console.log(
            `    ${c.score.toFixed(1)} ${c.r.type} | ${c.r.song_name} | ${c.r.artist_name} | ${c.r.tab_access_type} | ${c.r.tab_url}`,
          );
        }
        await sleep(REQ_DELAY_MS);
      }
    }
    return;
  }

  const startedAt = Date.now();
  let stoppedEarly = false;
  let processed = 0;
  let resolvedThisRun = 0;

  const worker = async () => {
    for (;;) {
      if (stoppedEarly) return;
      const track = todo.shift();
      if (!track) return;
      if (BUDGET_MS && Date.now() - startedAt > BUDGET_MS) {
        stoppedEarly = true;
        console.log('Batas waktu tercapai, berhenti memulai track baru.');
        return;
      }
      processed += 1;
      try {
        const found = await resolveTrack(track, fetchers);
        cache.entries[track.key] = found.entry;
        if (found.entry) {
          resolvedThisRun += 1;
          console.log(
            `OK   ${track.key} -> ${found.entry.url} (${found.entry.lines.length} baris)`,
          );
        } else {
          console.log(`MISS ${track.key} (${found.tried.length} tab dicoba)`);
        }
      } catch (err) {
        console.error(`ERR  ${track.key}: ${err.message}`);
      }
      dirty = true;
      await writeCache();
      await writeOutput();
    }
  };

  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  if (!dirty) {
    await writeCache();
    await writeOutput();
  }

  const totalEntries = Object.values(cache.entries).filter(Boolean).length;
  const missing = [...tracks.keys()].filter((k) => !cache.entries[k]);
  console.log(
    `\nSelesai: ${totalEntries}/${tracks.size} track punya chord sheet ` +
      `(+${resolvedThisRun} run ini, ${processed} diproses).`,
  );
  if (missing.length) console.log(`Belum ada (${missing.length}): ${missing.join(', ')}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
