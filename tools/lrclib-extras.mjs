#!/usr/bin/env node
/**
 * lrclib-extras.mjs
 * Mencari track tambahan di LRCLIB untuk tiap band (yang mungkin tidak ada di hasil riset
 * diskografi), lalu membersihkan entri sampah (upload YouTube, preview beberapa detik),
 * dan menulis data/research/_lrclib-extras.json.
 *
 * Pakai: node tools/lrclib-extras.mjs
 */
import { writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'data', 'research', '_lrclib-extras.json');

const BANDS = [
  { slug: 'colorcode', name: 'COLORCODE', queries: ['Shiver', 'Collapsing Castle', 'Where the Sea Sleeps', 'All Is Gone', 'Submerge', 'Trauma Response', 'Merra', 'Check My Sanity', 'Planetarium', 'Convx'] },
  { slug: 'eleventwelfth', name: 'eleventwelfth', queries: ['SIMILAR', 'everything after', 'DIFFERENT', '11', '12', 'back-when-i-leaned', 'stayhere', 'ant/ara', 'ka/la', 'another night awake', 'so:LOUD+MORE,less', 'out of nowhere'] },
  { slug: 'beijing-connection', name: 'Beijing Connection', queries: ['When This Is All over', 'end of the world for me', 'We Should', 'We aren', 'TITIK', 'Nowadays', 'This ending', 'keep remembering', 'How Could I Know', 'Aku Tidak Berencana', 'Kontemplasi'] },
  { slug: 'enjoy-drink', name: 'Enjoy Drink', queries: ['Rachel', 'was it goodbye', 'Khayalan Sehat', 'Berantakan', 'Pemenangmu', 'Hey Anak Kecil', 'Ambigu', 'Yakinkan', 'Hati Yang Tegar', 'Plumeria', 'Vivid Dream', 'teenage blue', 'you losing the star'] },
];

const HEADERS = { 'User-Agent': 'SingAlongLyrics/1.0 (local static site)' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (s) => (s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
// "core" title: buang kredit feat./ft. dan kata band, supaya varian judul tidak dobel.
const core = (s, band) =>
  norm(s)
    .replace(/\b(feat\.?|ft\.?)\b.*$/, '')
    .replace(new RegExp(`\\b${norm(band).split(' ').join('\\b|\\b')}\\b`, 'g'), ' ')
    .replace(/\s+/g, ' ')
    .trim();

const JUNK_ALBUM = [/ditonton/i, /\bvideos?\b/i, /^null$/, /^\d+:\d+$/, /^.+ - (single|ep)$/i];

async function api(pathname) {
  const res = await fetch(`https://lrclib.net${pathname}`, { headers: HEADERS });
  if (res.status === 404) return null;
  if (res.status === 429) { await sleep((Number(res.headers.get('retry-after') || 5) + 1) * 1000); return api(pathname); }
  if (!res.ok) throw new Error(`LRCLIB ${res.status}`);
  return res.json();
}

const stripPrefix = (title, band) => {
  const esc = band.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return title
    .replace(new RegExp(`^\\s*${esc}\\s*(?:[-–—:]|\\s)\\s*`, 'i'), '')                    // "BAND - judul" / "BAND judul"
    .replace(/\s*\((?:official\s+)?(?:lyric|music|audio|visualizer)[^)]*\)\s*$/i, '')          // suffix video
    .replace(/\s*\[(?:official\s+)?(?:lyric|music|audio|visualizer)[^\]]*\]\s*$/i, '')
    .trim();
};

async function main() {
  const research = {};
  for (const b of BANDS) {
    const f = path.join(ROOT, 'data', 'research', `${b.slug}.json`);
    if (!existsSync(f)) continue;
    research[b.slug] = JSON.parse(await readFile(f, 'utf8'));
  }

  const out = [];
  for (const band of BANDS) {
    const src = research[band.slug];
    const known = new Set();
    if (src) for (const a of src.albums) for (const t of a.tracks) known.add(core(t.title, src.name));

    // Query: nama band + semua judul album/EP + kata kunci tambahan dari config.
    const queries = new Set([band.name, ...band.queries]);
    if (src) for (const a of src.albums) if (a.type !== 'single') queries.add(a.title);

    const seen = new Map();
    for (const q of queries) {
      const list = (await api('/api/search?' + new URLSearchParams({ q }))) || [];
      for (const r of list) {
        if (norm(r.artistName) !== norm(band.name)) continue;
        const title = stripPrefix(r.trackName, band.name);
        const c = core(title, band.name);
        if (!c) continue;
        const dur = Math.round(Number(r.duration) || 0);
        if (dur && dur < 20) continue;                      // preview / potongan
        if (JUNK_ALBUM.some((re) => re.test(r.albumName || ''))) continue;
        if (!r.plainLyrics && !r.syncedLyrics && !r.instrumental) continue;
        const current = seen.get(c);
        if (!current || (!current.hasSync && !!r.syncedLyrics)) {
          seen.set(c, { title, duration: dur || null, lrclibId: r.id, hasSync: !!r.syncedLyrics, album: r.albumName || 'Singles', instrumental: !!r.instrumental });
        }
      }
      await sleep(350);
    }

    // index: dipakai build-catalog untuk mengisi lrclibId pada track hasil riset.
    const index = {};
    for (const [c, t] of seen) index[c] = { title: t.title, lrclibId: t.lrclibId, hasSync: t.hasSync, duration: t.duration, album: t.album, instrumental: t.instrumental };

    // albums: hanya track yang belum ada di hasil riset (dikelompokkan per nama album LRCLIB).
    const albums = new Map();
    for (const [c, t] of seen) {
      if (known.has(c)) continue;
      if (!albums.has(t.album)) albums.set(t.album, []);
      albums.get(t.album).push({ title: t.title, duration: t.duration, lrclibId: t.lrclibId, hasSync: t.hasSync, instrumental: t.instrumental });
    }
    const albumList = [...albums].map(([title, tracks]) => ({
      title,
      year: null,
      type: tracks.length === 1 ? 'single' : 'album',
      tracks,
    }));
    out.push({ slug: band.slug, name: band.name, albums: albumList, index });
    process.stdout.write(
      `${band.name}: ${Object.keys(index).length} track ada di LRCLIB, ` +
      `+${albumList.reduce((n, a) => n + a.tracks.length, 0)} di antaranya belum ada di riset\n`,
    );
  }
  await writeFile(OUT, JSON.stringify(out, null, 1) + '\n');
  process.stdout.write(`-> ${path.relative(ROOT, OUT)}\n`);
}

main().catch((e) => { console.error(e); process.exit(1); });
