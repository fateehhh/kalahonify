/**
 * Pelengkap tools/resolve-youtube.mjs: track yang tidak punya audio YouTube
 * dicari di Bandcamp (embed track, streaming penuh, gratis, tanpa login).
 * Hasil digabung ke data/media.json.
 *
 * Pakai: node tools/resolve-bandcamp.mjs
 */

import { readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const CATALOG_PATH = 'data/catalog.json';
const MEDIA_PATH = 'data/media.json';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const DELAY_MS = 250;
const execFileAsync = promisify(execFile);

const norm = (s) =>
  (s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const words = (s) => norm(s).split(' ').filter((w) => w && !['feat', 'ft', 'featuring'].includes(w));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const decodeEntities = (s) =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');

// Bandcamp kadang menerapkan "Client Challenge" ke fetch Node; curl lebih jarang kena.
async function curlText(url) {
  const { stdout } = await execFileAsync('curl', ['-sL', '--max-time', '25', url], {
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
}

async function fetchPage(url, { retries = 4 } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    let text = '';
    try { text = await curlText(url); } catch { /* coba fetch biasa */ }
    if (!text.includes('data-tralbum')) {
      try {
        const res = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' } });
        if (res.ok) text = await res.text();
      } catch { /* biarkan kosong */ }
    }
    if (text.includes('data-tralbum')) return text;
    if (attempt >= retries) return null;
    await sleep(1200 * (attempt + 1));
  }
}

function readTralbum(html) {
  const m = html.match(/data-tralbum="([^"]*)"/);
  if (!m) return null;
  try { return JSON.parse(decodeEntities(m[1])); } catch { return null; }
}

async function pageTracks(url) {
  const html = await fetchPage(url);
  if (!html) return [];
  const data = readTralbum(html);
  if (!data?.trackinfo) return [];
  const origin = new URL(url).origin;
  return data.trackinfo
    .filter((t) => t.id && t.title)
    .map((t) => ({
      trackId: t.id,
      title: t.title,
      duration: Number(t.duration) || 0,
      url: t.title_link ? origin + t.title_link : url,
      album: data.current?.title || null,
      artist: t.artist || data.current?.artist || null,
    }));
}

function coverage(target, title) {
  const tw = words(target);
  if (!tw.length) return 0;
  const have = new Set(words(title));
  return tw.filter((w) => have.has(w)).length / tw.length;
}

async function main() {
  const catalog = JSON.parse(await readFile(CATALOG_PATH, 'utf8'));
  const media = JSON.parse(await readFile(MEDIA_PATH, 'utf8').catch(() => '{"entries":{}}'));
  const entries = media.entries || {};

  // Track unik yang belum punya audio.
  const pending = new Map();
  for (const band of catalog.bands || []) {
    for (const album of band.albums || []) {
      for (const track of album.tracks || []) {
        const key = `${band.slug}|${norm(track.title)}`;
        if (entries[key]) continue;
        if (!pending.has(key)) pending.set(key, { band, track, durations: [] });
        if (track.duration) pending.get(key).durations.push(track.duration);
      }
    }
  }
  console.log(`Cari ${pending.size} track di Bandcamp...`);

  for (const [key, item] of pending) {
    let research = { sources: [] };
    try { research = JSON.parse(await readFile(`data/research/${item.band.slug}.json`, 'utf8')); } catch { /* opsional */ }

    const sources = (research.sources || []).filter((s) => s.includes('bandcamp.com'));
    const domains = [...new Set(sources.map((s) => new URL(s).origin))];
    if (!domains.length) { console.log(`MISS ${key} (tidak ada Bandcamp)`); continue; }

    const pages = new Set();
    for (const domain of domains) {
      for (const s of sources) {
        if (s.startsWith(domain) && /\/(album|track)\//.test(s)) pages.add(s);
      }
      // Single lama kadang tidak terdaftar di halaman artis; coba slug judul langsung.
      if (!item.track.title.includes('/')) {
        pages.add(`${domain}/track/${norm(item.track.title).replace(/ /g, '-')}`);
      }
      await sleep(DELAY_MS);
    }

    const duration = item.durations.sort((a, b) => b - a)[0] || 0;
    let best = null;
    for (const page of pages) {
      let tracks = [];
      try { tracks = await pageTracks(page); } catch { continue; }   // 404 / halaman bukan rilis
      for (const t of tracks) {
        const cov = coverage(item.track.title, t.title);
        if (cov < 0.8) continue;
        if (duration && t.duration && Math.abs(t.duration - duration) > 10) continue;
        if (!best || cov > best.cov) best = { ...t, cov };
      }
      await sleep(DELAY_MS);
    }

    if (!best) { console.log(`MISS ${key}`); continue; }
    entries[key] = {
      provider: 'bandcamp',
      trackId: best.trackId,
      title: best.title,
      duration: Math.round(best.duration),
      url: best.url,
      album: best.album,
    };
    console.log(`OK   ${key} -> bandcamp track ${best.trackId} (${best.title})`);
  }

  const totalTracks = new Set(
    (catalog.bands || []).flatMap((b) => (b.albums || []).flatMap((a) => (a.tracks || []).map((t) => `${b.slug}|${norm(t.title)}`))),
  ).size;

  media.generatedAt = new Date().toISOString();
  media.provider = 'youtube+bandcamp';
  media.resolvedAtGeneration = Object.keys(entries).length;
  media.totalTracks = totalTracks;
  media.entries = entries;
  await writeFile(MEDIA_PATH, JSON.stringify(media, null, 1) + '\n');
  console.log(`Selesai: ${Object.keys(entries).length}/${totalTracks} track punya audio.`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});