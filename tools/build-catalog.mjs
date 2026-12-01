#!/usr/bin/env node
/**
 * build-catalog.mjs
 * Menggabungkan hasil riset diskografi (data/research/*.json) dengan pencarian LRCLIB
 * menjadi data/catalog.json yang dipakai app.
 *
 * Hanya metadata (judul, durasi, id LRCLIB) yang ditulis — teks lirik tidak pernah
 * disimpan di repo, lirik diambil app dari LRCLIB saat dibuka.
 *
 * Pakai: node tools/build-catalog.mjs [--refresh]
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const RESARCH_DIR = path.join(ROOT, 'data', 'research');
const OUT_FILE = path.join(ROOT, 'data', 'catalog.json');
const CACHE_FILE = path.join(__dirname, '.lrclib-cache.json');

const BANDS = [
  { slug: 'colorcode', file: 'colorcode.json' },
  { slug: 'eleventwelfth', file: 'eleventwelfth.json' },
  { slug: 'beijing-connection', file: 'beijing-connection.json' },
  { slug: 'enjoy-drink', file: 'enjoy-drink.json' },
];

const REFRESH = process.argv.includes('--refresh');
const HEADERS = { 'User-Agent': 'SingAlongLyrics/1.0 (local static site)' };
const DELAY_MS = 400;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const norm = (s) =>
  (s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const qs = (o) =>
  new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();

// Judul inti tanpa kredit feat./ft. dan tanpa kata nama band — dipakai untuk mendeteksi duplikat antar sumber.
const core = (s, band) =>
  norm(s)
    .replace(/\b(feat\.?|ft\.?)\b.*$/, '')
    .replace(band ? new RegExp(`\\b${norm(band).split(' ').join('\\b|\\b')}\\b`, 'g') : /(?:)/, ' ')
    .replace(/\s+/g, ' ')
    .trim();

async function api(pathname) {
  const res = await fetch(`https://lrclib.net${pathname}`, { headers: HEADERS });
  if (res.status === 404) return null;
  if (res.status === 429) {
    const wait = Number(res.headers.get('retry-after') || 5) * 1000 + 500;
    process.stderr.write(`rate limited, tunggu ${wait}ms\n`);
    await sleep(wait);
    return api(pathname);
  }
  if (!res.ok) throw new Error(`LRCLIB ${res.status} untuk ${pathname}`);
  return res.json();
}

function score(record, bandName, track) {
  if (!record || (!record.plainLyrics && !record.syncedLyrics && !record.instrumental)) return -Infinity;
  let s = 0;
  if (norm(record.artistName) === norm(bandName)) s += 6;
  else if (norm(record.artistName).includes(norm(bandName))) s += 3;
  const rt = norm(record.trackName);
  const wt = norm(track.title);
  if (rt === wt) s += 6;
  else if (rt.includes(wt) || wt.includes(rt)) s += 2;
  if (record.syncedLyrics) s += 2;
  if (record.plainLyrics) s += 1;
  const dur = Number(record.duration) || 0;
  if (dur >= 45) s += 1;
  if (track.duration && dur) {
    const diff = Math.abs(dur - track.duration);
    if (diff <= 5) s += 4;
    else if (diff <= 15) s += 1;
    else s -= 3;
  }
  return s;
}

const pick = (records, bandName, track) =>
  (records || []).reduce((best, r) => (score(r, bandName, track) > (best ? score(best, bandName, track) : -Infinity) ? r : best), null);

async function resolveTrack(bandName, track, cache, stats) {
  const key = `${bandName}||${track.title}||${track.duration || ''}`;
  if (!REFRESH && cache[key] !== undefined) { stats.cached += 1; return cache[key]; }

  const bare = track.title.replace(/\s*[([][^)\]]*(feat|ft)\.[^)\]]*[)\]]/i, '').replace(/\s{2,}/g, ' ').trim();
  const attempts = [
    { path: '/api/get?' + qs({ artist_name: bandName, track_name: track.title, duration: track.duration || undefined }), exact: true },
    { path: '/api/get?' + qs({ artist_name: bandName, track_name: bare }) },
    { path: '/api/search?' + qs({ track_name: bare, artist_name: bandName }), list: true },
    { path: '/api/search?' + qs({ q: `${bare} ${bandName}` }), list: true },
  ];

  let record = null;
  for (const attempt of attempts) {
    const res = await api(attempt.path);
    await sleep(DELAY_MS);
    record = attempt.list ? pick(res, bandName, { ...track, title: bare }) : res;
    if (record) break;
  }

  const resolved = record
    ? {
        lrclibId: record.id,
        hasSync: !!record.syncedLyrics,
        instrumental: !!record.instrumental && !record.plainLyrics,
        matchedDuration: Math.round(Number(record.duration) || 0) || null,
      }
    : null;
  cache[key] = resolved;
  resolved ? (stats.found += 1) : (stats.missing += 1);
  return resolved;
}

async function main() {
  const cache = (!REFRESH && existsSync(CACHE_FILE)) ? JSON.parse(await readFile(CACHE_FILE, 'utf8')) : {};
  const stats = { found: 0, missing: 0, cached: 0 };
  const bands = [];
  const missing = [];

  const extrasFile = path.join(RESARCH_DIR, '_lrclib-extras.json');
  const extras = existsSync(extrasFile) ? JSON.parse(await readFile(extrasFile, 'utf8')) : [];
  const extrasBySlug = new Map(extras.map((e) => [e.slug, e]));

  for (const cfg of BANDS) {
    const srcFile = path.join(RESARCH_DIR, cfg.file);
    if (!existsSync(srcFile)) { process.stdout.write(`\n${cfg.slug}: file riset belum ada, dilewati\n`); continue; }
    const src = JSON.parse(await readFile(srcFile, 'utf8'));
    const band = { slug: cfg.slug, name: src.name, albums: [] };
    process.stdout.write(`\n${src.name}\n`);

    for (const album of src.albums) {
      const out = { title: album.title, year: album.year ?? null, type: album.type || 'album', tracks: [] };
      for (const track of album.tracks) {
        const hit = await resolveTrack(src.name, track, cache, stats);
        out.tracks.push({
          title: track.title,
          duration: track.duration ?? null,
          lrclibId: hit?.lrclibId ?? null,
          hasSync: hit?.hasSync ?? false,
          instrumental: hit?.instrumental ?? false,
        });
        if (!hit) missing.push(`${src.name} — ${album.title} — ${track.title}`);
      }
      const ok = out.tracks.filter((t) => t.lrclibId).length;
      process.stdout.write(`  ${ok === out.tracks.length ? 'OK ' : '!  '} ${album.title} (${ok}/${out.tracks.length})\n`);
      band.albums.push(out);
    }

    const extra = extrasBySlug.get(cfg.slug);
    if (extra) {
      const index = extra.index || {};
      let filled = 0;
      const knownCore = new Set();
      for (const album of band.albums) for (const t of album.tracks) knownCore.add(core(t.title, band.name));

      // A. isi lrclibId untuk track hasil riset yang belum berhasil diresolusi langsung.
      for (const album of band.albums) {
        for (const t of album.tracks) {
          if (t.lrclibId) continue;
          const hit = index[core(t.title, band.name)];
          if (hit) {
            t.lrclibId = hit.lrclibId;
            t.hasSync = !!hit.hasSync;
            t.instrumental = !!hit.instrumental;
            filled += 1;
          }
        }
      }

      // B. tambahkan album/track yang ada di LRCLIB tapi belum ada di hasil riset.
      let added = 0;
      for (const ea of extra.albums) {
        const key = norm(ea.title);
        const target = band.albums.find((a) => norm(a.title) === key || norm(a.title).includes(key) || key.includes(norm(a.title)));
        const dest = target || { title: ea.title, year: ea.year ?? null, type: ea.type || (ea.tracks.length === 1 ? 'single' : 'album'), tracks: [] };
        if (!target) band.albums.push(dest);
        for (const t of ea.tracks) {
          if (knownCore.has(core(t.title, band.name))) continue;
          dest.tracks.push({ title: t.title, duration: t.duration ?? null, lrclibId: t.lrclibId ?? null, hasSync: !!t.hasSync, instrumental: !!t.instrumental });
          knownCore.add(core(t.title, band.name));
          added += 1;
        }
      }
      if (filled || added) process.stdout.write(`  + ${filled} id diisi dari index LRCLIB, ${added} track tambahan\n`);
    }
    bands.push(band);
  }

  await mkdir(path.dirname(CACHE_FILE), { recursive: true });
  await writeFile(CACHE_FILE, JSON.stringify(cache, null, 1));

  const payload = {
    generatedAt: new Date().toISOString(),
    lyricSource: 'https://lrclib.net',
    note: 'Katalog menyimpan metadata saja; lirik diambil app dari LRCLIB saat lagu dibuka.',
    bands,
  };
  await writeFile(OUT_FILE, JSON.stringify(payload, null, 1) + '\n');

  const totals = bands.flatMap((b) => b.albums.flatMap((a) => a.tracks));
  process.stdout.write(
    `\ncatalog.json -> ${totals.filter((t) => t.lrclibId).length}/${totals.length} track punya lirik ` +
    `(${totals.filter((t) => t.hasSync).length} dengan timing LRC, ${stats.cached} dari cache)\n`,
  );
  if (missing.length) {
    process.stdout.write(`\nBelum ada di LRCLIB (${missing.length}):\n${missing.map((m) => '  - ' + m).join('\n')}\n`);
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
