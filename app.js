/**
 * KALAHANIFY — satu device keluarin suara, device lain ikut lirik & antrean.
 * - Audio: embed resmi YouTube (IFrame API) / Bandcamp
 * - Lirik: LRCLIB on-demand + cache localStorage
 * - Sesi: MQTT publik (broker.emqx.io) tanpa akun
 */

import { askAI, findCatalogTracks } from './ai.js';

const LRCLIB_BASE = 'https://lrclib.net';
const CACHE_PREFIX = 'lrc:v1:';
const SCALE_KEY = 'lrc:fontScale';
const MIN_SCALE = 0.7;
const MAX_SCALE = 1.8;
const MQTT_URL = 'wss://broker.emqx.io:8084/mqtt';
const MQTT_CDN = 'https://cdn.jsdelivr.net/npm/mqtt@5.10.4/dist/mqtt.esm.js';
const BAND_PHOTO = (slug) => `assets/bands/${slug}.jpg`;
const CHORDS_URL = 'data/chords.json';
const SIDEBAR_KEY = 'kalah:sidebar';
const AI_KEY_STORE = 'kalah:geminiKey';
const AI_KEY_MESSAGES = { empty: 'API key belum diisi.', invalid: 'API key tidak valid' };
const MOBILE_QUERY = '(max-width: 880px)';

const state = {
  bands: [],
  query: '',
  view: 'empty',            // empty | band | lyrics
  bandSlug: null,
  openBands: new Set(),
  openAlbums: new Set(),
  current: null,
  queue: [],
  queueIndex: -1,
  media: {},
  chords: { entries: {} },
  fontScale: Number(localStorage.getItem(SCALE_KEY)) || 1,
  showTs: false,
  videoOpen: sessionStorage.getItem('kalah:video') === '1',
  autoplay: localStorage.getItem('kalah:autoplay') !== '0',
  shuffle: localStorage.getItem('kalah:shuffle') === '1',
  resumePlay: false,
  ai: { messages: [], busy: false, key: localStorage.getItem(AI_KEY_STORE) || '', keyError: '' },
};

const $ = (id) => document.getElementById(id);
const els = {
  search: $('search'), clearSearch: $('clearSearch'), menuBtn: $('menuBtn'), scrim: $('scrim'),
  sideLabel: $('sideLabel'), bandList: $('bandList'), searchResults: $('searchResults'),
  lBand: $('lBand'), lTitle: $('lTitle'), lAlbum: $('lAlbum'), backBtn: $('backBtn'),
  videoBtn: $('videoBtn'), offsetCtl: $('offsetCtl'), offsetDown: $('offsetDown'), offsetUp: $('offsetUp'), offsetLabel: $('offsetLabel'),
  sessionBtn: $('sessionBtn'), sessionBtnText: $('sessionBtnText'),
  brandBtn: $('brandBtn'),
  homeView: $('homeView'), bandCards: $('bandCards'), homeBandCount: $('homeBandCount'),
  homeSessionActions: $('homeSessionActions'), homeManageBtn: $('homeManageBtn'),
  homeRoom: $('homeRoom'), homeJoinBtn: $('homeJoinBtn'), homeHostBtn: $('homeHostBtn'),
  homeSessionStatus: $('homeSessionStatus'), homeSessionError: $('homeSessionError'),
  npStrip: $('npStrip'), npBand: $('npBand'), npTitle: $('npTitle'),
  bandView: $('bandView'), bandPhoto: $('bandPhoto'), bandName: $('bandName'), bandStats: $('bandStats'), bandAlbums: $('bandAlbums'),
  lyricsView: $('lyricsView'), playerCard: $('playerCard'), ytHolder: $('ytHolder'), bcPlayer: $('bcPlayer'),
  status: $('lyricsStatus'), pane: $('lyricsPane'), body: $('lyricsBody'),
  queuePanel: $('queuePanel'), queueNow: $('queueNow'), queueList: $('queueList'), queueClose: $('queueClose'),
  queueBtn: $('queueBtn'), queueCount: $('queueCount'), autoplayToggle: $('autoplayToggle'), queueHint: $('queueHint'),
  chordBtn: $('chordBtn'), chordPanel: $('chordPanel'), chordClose: $('chordClose'),
  chordNow: $('chordNow'), chordNowChips: $('chordNowChips'), chordBody: $('chordBody'),
  backdrop: $('backdrop'),
  transport: $('transport'), shuffleBtn: $('shuffleBtn'), prev: $('prevBtn'), playBtn: $('playBtn'), playIcon: $('playIcon'), next: $('nextBtn'),
  back5: $('back5'), fwd5: $('fwd5'), curTime: $('curTime'), durTime: $('durTime'), seek: $('seek'), seekFill: $('seekFill'), seekKnob: $('seekKnob'),
  volume: $('volume'), volumeWrap: $('volumeWrap'), muteBtn: $('muteBtn'), followBtn: $('followBtn'), lyricsBtn: $('lyricsBtn'),
  fontDown: $('fontDown'), fontUp: $('fontUp'),
  dialog: $('sessionDialog'), dialogClose: $('dialogClose'),
  sessionIdle: $('sessionIdle'), sessionHost: $('sessionHost'), sessionGuest: $('sessionGuest'),
  hostBtn: $('hostBtn'), joinBtn: $('joinBtn'), roomInput: $('roomInput'), sessionError: $('sessionError'),
  roomCode: $('roomCode'), guestCode: $('guestCode'), hostStatus: $('hostStatus'), guestStatus: $('guestStatus'),
  copyLinkBtn: $('copyLinkBtn'), endSessionBtn: $('endSessionBtn'), leaveSessionBtn: $('leaveSessionBtn'),
  aiBtn: $('aiBtn'), aiPanel: $('aiPanel'), aiClose: $('aiClose'), aiChips: $('aiChips'), aiKeyBtn: $('aiKeyBtn'),
  aiMessages: $('aiMessages'), aiForm: $('aiForm'), aiInput: $('aiInput'), aiSend: $('aiSend'),
};

/* ------------------------------------------------------------------ utils */

const norm = (s) =>
  (s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const qs = (obj) =>
  new URLSearchParams(Object.entries(obj).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();

const entryKey = (e) => (e ? `${e.band.slug}|${e.album.title}|${e.track.title}` : '');
const mediaKey = (band, track) => `${band.slug}|${norm(track.title)}`;
const offsetKey = (band, track) => `lrc:offset:${band.slug}|${norm(track.title)}`;

const fmtTime = (sec) => {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
};

const randomId = (n = 6) => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < n; i += 1) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
};

function closeNav() {
  document.body.classList.remove('nav-open');
  els.scrim.hidden = true;
  updateSidebarToggleUi();
}

/* ------------------------------------------------------- view chrome */

const isMobile = () => window.matchMedia(MOBILE_QUERY).matches;

function sidebarCollapsed() {
  return document.body.classList.contains('sidebar-collapsed');
}

function updateSidebarToggleUi() {
  const mobile = isMobile();
  const expanded = mobile ? document.body.classList.contains('nav-open') : !sidebarCollapsed();
  const title = mobile
    ? 'Daftar band'
    : expanded ? 'Sembunyikan daftar band' : 'Tampilkan daftar band';
  els.menuBtn.setAttribute('aria-expanded', String(expanded));
  els.menuBtn.title = title;
}

function setSidebarCollapsed(collapsed, { persist = true } = {}) {
  document.body.classList.toggle('sidebar-collapsed', collapsed);
  if (persist) {
    try { localStorage.setItem(SIDEBAR_KEY, collapsed ? '0' : '1'); } catch { /* ignore */ }
  }
  updateSidebarToggleUi();
}

function toggleSidebar() {
  if (isMobile()) {
    const open = !document.body.classList.contains('nav-open');
    document.body.classList.toggle('nav-open', open);
    els.scrim.hidden = !open;
    updateSidebarToggleUi();
    return;
  }
  setSidebarCollapsed(!sidebarCollapsed());
}

/** Fixed blurred layer using the current band photo; null clears it (home). */
function setBandBackdrop(slug) {
  if (!slug) {
    document.body.style.removeProperty('--band-photo');
    els.backdrop.classList.remove('on');
    return;
  }
  document.body.style.setProperty('--band-photo', `url("${BAND_PHOTO(slug)}")`);
  els.backdrop.classList.add('on');
}

function isPlayingNow() {
  if (session.mode === 'guest') return !!session.remote?.playing;
  return !!player.playing;
}

function updateDocTitle() {
  const cur = state.current;
  if (state.view === 'lyrics' && cur) {
    document.title = `${isPlayingNow() ? '▶ ' : ''}${cur.track.title} · ${cur.band.name} — KALAHANIFY`;
    return;
  }
  document.title = 'KALAHANIFY';
}

function toast(text) {
  let el = document.getElementById('toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    el.className = 'toast';
    document.body.append(el);
  }
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => el.classList.remove('show'), 2200);
}

/* ------------------------------------------------------------- LRCLIB */

async function lrclibGet(path) {
  const res = await fetch(LRCLIB_BASE + path, { headers: { 'Lrclib-Client': 'KALAHANIFY v1.1' } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`LRCLIB ${res.status}`);
  return res.json();
}

function pickBest(records, bandName, track) {
  const wantedArtist = norm(bandName);
  const wantedTrack = norm(track.title);
  let best = null;
  let bestScore = -Infinity;
  for (const r of records || []) {
    if (!r.plainLyrics && !r.syncedLyrics && !r.instrumental) continue;
    let score = 0;
    if (norm(r.artistName) === wantedArtist) score += 6;
    else if (norm(r.artistName).includes(wantedArtist)) score += 3;
    const rt = norm(r.trackName);
    if (rt === wantedTrack) score += 6;
    else if (rt.includes(wantedTrack) || wantedTrack.includes(rt)) score += 2;
    if (r.syncedLyrics) score += 2;
    if (r.plainLyrics) score += 1;
    const dur = Number(r.duration) || 0;
    if (dur >= 45) score += 1;
    if (track.duration && dur) {
      const diff = Math.abs(dur - track.duration);
      if (diff <= 5) score += 4;
      else if (diff <= 15) score += 1;
      else score -= 2;
    }
    if (score > bestScore) { bestScore = score; best = r; }
  }
  return best;
}

async function fetchLyrics(band, track) {
  const cacheKey = CACHE_PREFIX + band.slug + '|' + norm(track.title);
  const cached = localStorage.getItem(cacheKey);
  if (cached) {
    try { return { ...JSON.parse(cached), fromCache: true }; } catch { /* entry rusak */ }
  }

  let record = null;
  if (track.lrclibId) record = await lrclibGet(`/api/get/${track.lrclibId}`);
  if (!record) {
    record = await lrclibGet('/api/get?' + qs({
      artist_name: band.name,
      track_name: track.title,
      album_name: track.albumTitle || undefined,
      duration: track.duration || undefined,
    }));
  }
  if (!record) {
    const list = await lrclibGet('/api/search?' + qs({ track_name: track.title, artist_name: band.name }));
    record = pickBest(list, band.name, track);
  }
  if (record) {
    try { localStorage.setItem(cacheKey, JSON.stringify(record)); } catch { /* quota */ }
  }
  return record;
}

function parseLrc(text) {
  const lines = [];
  for (const raw of (text || '').split('\n')) {
    const m = raw.match(/^((?:\[\d+:\d+(?:[.:]\d+)?\])+)(.*)$/);
    if (!m) continue;
    const lyricText = m[2].trimEnd();
    for (const stamp of m[1].match(/\[\d+:\d+(?:[.:]\d+)?\]/g)) {
      const [, mm, ss] = stamp.match(/\[(\d+):(\d+(?:[.:]\d+)?)\]/);
      lines.push({ t: Number(mm) * 60 + Number(ss.replace(':', '.')), text: lyricText });
    }
  }
  return lines.sort((a, b) => a.t - b.t);
}

/* -------------------------------------------------------------- catalog */

async function loadCatalog() {
  const res = await fetch('data/catalog.json', { cache: 'no-cache' });
  if (!res.ok) throw new Error(`catalog.json ${res.status}`);
  const data = await res.json();
  state.bands = data.bands || [];
  for (const b of state.bands) {
    b.albums = (b.albums || []).map((a) => ({ ...a, tracks: a.tracks || [] })).filter((a) => a.tracks.length);
  }
}

async function loadMedia() {
  try {
    const res = await fetch('data/media.json', { cache: 'no-cache' });
    if (!res.ok) return;
    const data = await res.json();
    state.media = data.entries || {};
  } catch { /* opsional */ }
  if (state.current && state.view === 'lyrics') applyPlayer(state.current.band, state.current.track);
}

const bandBySlug = (slug) => state.bands.find((b) => b.slug === slug);

function allTracks() {
  const out = [];
  for (const band of state.bands) {
    for (const album of band.albums) {
      for (const track of album.tracks) out.push({ band, album, track });
    }
  }
  return out;
}

/* ------------------------------------------------------------ searching */

function matches(entry, q) {
  const n = norm(q);
  if (!n) return true;
  const hay = `${norm(entry.track.title)} ${norm(entry.band.name)} ${norm(entry.album.title)}`;
  return n.split(' ').every((word) => hay.includes(word));
}

function score(entry, q) {
  const n = norm(q);
  const title = norm(entry.track.title);
  if (title === n) return 100;
  if (title.startsWith(n)) return 80;
  if (title.includes(n)) return 60;
  if (norm(entry.band.name).includes(n)) return 30;
  if (norm(entry.album.title).includes(n)) return 20;
  return 10;
}

/* --------------------------------------------------------------- sidebar */

function renderSidebar() {
  const q = state.query.trim();
  const searchMode = !!q;
  els.searchResults.hidden = !searchMode;
  els.bandList.hidden = searchMode;
  els.sideLabel.textContent = searchMode ? 'Hasil' : 'Band';

  if (searchMode) {
    els.searchResults.innerHTML = '';
    const found = allTracks().filter((e) => matches(e, q)).sort((a, b) => score(b, q) - score(a, q));
    if (!found.length) {
      const p = document.createElement('p');
      p.className = 'muted';
      p.textContent = 'Tidak ada lagu yang cocok.';
      els.searchResults.append(p);
      return;
    }
    for (const e of found) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'search-row';
      const name = document.createElement('span');
      name.className = 'sname';
      name.textContent = e.track.title;
      const meta = document.createElement('span');
      meta.className = 'smeta';
      meta.textContent = `${e.band.name} · ${e.album.title}`;
      row.append(name, meta);
      row.addEventListener('click', () => onTrackPicked(e, { fromAlbum: false }));
      els.searchResults.append(row);
    }
    return;
  }

  els.bandList.innerHTML = '';
  for (const band of state.bands) {
    const group = document.createElement('div');
    group.className = 'band-group';

    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'band-row';
    row.dataset.band = band.slug;
    row.dataset.open = String(state.openBands.has(band.slug));
    if (state.view === 'band' && state.bandSlug === band.slug) row.setAttribute('aria-current', 'true');

    const img = document.createElement('img');
    img.src = BAND_PHOTO(band.slug);
    img.alt = '';
    img.loading = 'lazy';
    const name = document.createElement('span');
    name.className = 'bname';
    name.textContent = band.name;
    const count = document.createElement('span');
    count.className = 'bcount';
    count.textContent = String(band.albums.length);
    const chev = document.createElement('span');
    chev.className = 'chev';
    chev.textContent = '▶';
    row.append(img, name, count, chev);
    row.addEventListener('click', () => {
      if (state.openBands.has(band.slug)) state.openBands.delete(band.slug);
      else state.openBands.add(band.slug);
      openBand(band.slug);
      renderSidebar();
    });

    const sub = document.createElement('div');
    sub.className = 'band-sub';
    for (const album of band.albums) {
      const link = document.createElement('button');
      link.type = 'button';
      link.className = 'album-link';
      const t = document.createElement('span');
      t.textContent = album.title;
      const meta = document.createElement('span');
      meta.className = 'ameta';
      meta.textContent = `${album.year || ''}`;
      link.append(t, meta);
      link.addEventListener('click', (ev) => {
        ev.stopPropagation();
        state.openAlbums.add(`${band.slug}::${album.title}`);
        openBand(band.slug);
        renderSidebar();
        requestAnimationFrame(() => {
          document.getElementById(`album-${band.slug}-${album.title}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
        });
      });
      sub.append(link);
    }

    group.append(row, sub);
    els.bandList.append(group);
  }
}

/* ------------------------------------------------------------------ home */

function renderHome() {
  els.bandCards.innerHTML = '';
  for (const band of state.bands) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'band-card';
    card.dataset.band = band.slug;
    const img = document.createElement('img');
    img.src = BAND_PHOTO(band.slug);
    img.alt = '';
    img.loading = 'lazy';
    const name = document.createElement('span');
    name.className = 'bc-name';
    name.textContent = band.name;
    const meta = document.createElement('span');
    meta.className = 'bc-meta';
    const tracks = band.albums.reduce((n, a) => n + a.tracks.length, 0);
    meta.textContent = `${band.albums.length} album · ${tracks} lagu`;
    card.append(img, name, meta);
    card.addEventListener('click', () => openBand(band.slug));
    els.bandCards.append(card);
  }
  els.homeBandCount.textContent = `${state.bands.length} band`;
}

function showHome() {
  state.view = 'empty';
  state.bandSlug = null;
  state.query = '';
  els.search.value = '';
  els.clearSearch.hidden = true;
  els.homeView.hidden = false;
  els.bandView.hidden = true;
  els.lyricsView.hidden = true;
  els.backBtn.hidden = true;
  els.lBand.textContent = '';
  els.lTitle.textContent = 'KALAHANIFY';
  els.lAlbum.textContent = '';
  document.body.className = document.body.className.replace(/\bband-[\w-]+/g, '').trim();
  setBandBackdrop(null);
  updateDocTitle();
  toggleQueue(false);
  toggleChords(false);
  toggleAi(false);
  renderHome();
  renderSidebar();
  updateSessionUi();
  updateTransportUi();
  updateNowPlaying();
  closeNav();
}

function updateNowPlaying() {
  const cur = state.current;
  els.npStrip.hidden = !cur;
  els.transport.hidden = !cur;
  if (!cur) return;
  els.npBand.textContent = cur.band.name;
  els.npTitle.textContent = cur.track.title;
}

/* -------------------------------------------------------------- band view */

function openBand(slug, { albumTitle } = {}) {
  const band = bandBySlug(slug);
  if (!band) return;
  state.query = '';
  els.search.value = '';
  els.clearSearch.hidden = true;
  state.view = 'band';
  state.bandSlug = slug;
  if (albumTitle) state.openAlbums.add(`${slug}::${albumTitle}`);
  els.homeView.hidden = true;
  els.lyricsView.hidden = true;
  els.bandView.hidden = false;
  els.backBtn.hidden = true;

  document.body.className = document.body.className.replace(/\bband-[\w-]+/g, '').trim();
  document.body.classList.add(`band-${slug}`);
  document.body.dataset.band = slug;
  setBandBackdrop(slug);
  updateDocTitle();

  els.lBand.textContent = 'Artist';
  els.lTitle.textContent = band.name;
  const albums = band.albums.length;
  const tracks = band.albums.reduce((n, a) => n + a.tracks.length, 0);
  els.lAlbum.textContent = `${albums} album · ${tracks} lagu`;

  els.bandPhoto.src = BAND_PHOTO(slug);
  els.bandPhoto.alt = band.name;
  els.bandName.textContent = band.name;
  els.bandStats.textContent = `${albums} album · ${tracks} lagu`;

  renderBandAlbums(band);
  renderSidebar();
  closeNav();
  updateTransportUi();
}

function renderBandAlbums(band) {
  els.bandAlbums.innerHTML = '';
  for (const album of band.albums) {
    const key = `${band.slug}::${album.title}`;
    const block = document.createElement('div');
    block.className = 'album-block';
    block.id = `album-${band.slug}-${album.title}`;
    block.dataset.open = String(state.openAlbums.has(key));

    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'album-head';
    const chev = document.createElement('span');
    chev.className = 'chev';
    chev.textContent = '▶';
    const title = document.createElement('span');
    title.className = 'album-name';
    title.textContent = album.title;
    const meta = document.createElement('span');
    meta.className = 'album-meta';
    const kind = album.type === 'single' ? 'single' : album.type === 'ep' ? 'EP' : 'album';
    meta.textContent = `${kind}${album.year ? ` · ${album.year}` : ''} · ${album.tracks.length} lagu`;
    head.append(chev, title, meta);
    head.addEventListener('click', () => {
      const open = !state.openAlbums.has(key);
      if (open) state.openAlbums.add(key); else state.openAlbums.delete(key);
      block.dataset.open = String(open);
    });

    const body = document.createElement('div');
    body.className = 'album-body';
    album.tracks.forEach((track, i) => {
      const entry = { band, album, track };
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'song';
      if (entryKey(state.current) === entryKey(entry)) row.setAttribute('aria-current', 'true');
      const num = document.createElement('span');
      num.className = 'num';
      num.textContent = String(i + 1).padStart(2, '0');
      const name = document.createElement('span');
      name.className = 'song-name';
      name.textContent = track.title;
      row.append(num, name);
      if (!track.lrclibId) {
        const tag = document.createElement('span');
        tag.className = 'tag';
        tag.textContent = 'lirik?';
        row.append(tag);
      }
      const dur = document.createElement('span');
      dur.className = 'song-dur';
      dur.textContent = fmtTime(track.duration || 0);
      const add = document.createElement('button');
      add.type = 'button';
      add.className = 'song-add';
      add.title = 'Tambah ke antrean';
      add.textContent = '+';
      add.addEventListener('click', (ev) => {
        ev.stopPropagation();
        addToQueue(entry);
      });
      row.append(dur, add);
      row.addEventListener('click', () => onTrackPicked(entry, { fromAlbum: true, album, index: i }));
      body.append(row);
    });

    block.append(head, body);
    els.bandAlbums.append(block);
  }
}

function onTrackPicked(entry, { fromAlbum = false, album, index = -1 } = {}) {
  if (session.mode === 'guest') { addToQueue(entry); return; }
  if (fromAlbum) {
    state.queue = album.tracks.map((track) => ({ band: entry.band, album, track }));
    playQueueIndex(index, { autoplay: true });
  } else {
    state.queue = [entry];
    playQueueIndex(0, { autoplay: true });
  }
  if (state.query) {
    state.query = '';
    els.search.value = '';
    els.clearSearch.hidden = true;
    renderSidebar();
  }
}

/* ---------------------------------------------------------------- queue */

function addToQueue(entry) {
  const persisted = serializeTrack(entry);
  if (session.mode === 'guest') {
    publish({ type: 'queue-add', item: persisted });
    toast('Ditambahkan ke antrean device utama');
    return;
  }
  state.queue.push(entry);
  if (!state.current) {
    // Belum ada yang diputar: cukup masukkan antrean, device utama yang memulai.
  }
  broadcastQueue();
  renderQueue();
  toast('Ditambahkan ke antrean');
}

function removeFromQueue(index) {
  if (session.mode === 'guest') return;
  if (index === state.queueIndex) return;
  state.queue.splice(index, 1);
  if (index < state.queueIndex) state.queueIndex -= 1;
  broadcastQueue();
  renderQueue();
}

function playQueueIndex(index, { autoplay = true } = {}) {
  if (session.mode === 'guest') return;
  const entry = state.queue[index];
  if (!entry) return;
  state.queueIndex = index;
  state.current = entry;
  state.resumePlay = autoplay;
  updateNowPlaying();
  applyVideoLayout();
  renderLyrics();
  renderQueue();
  broadcastQueue();
  broadcastState(true);
}

function nextQueueIndex() {
  if (!state.queue.length) return -1;
  if (state.shuffle && state.queue.length > 1) {
    let i = state.queueIndex;
    while (i === state.queueIndex) i = Math.floor(Math.random() * state.queue.length);
    return i;
  }
  return state.queueIndex + 1;
}

/** Random catalog entry (never the current one when there is a choice). */
function pickRandomEntry() {
  const pool = allTracks();
  if (!pool.length) return null;
  const curKey = entryKey(state.current);
  const candidates = pool.length > 1 ? pool.filter((e) => entryKey(e) !== curKey) : pool;
  const list = candidates.length ? candidates : pool;
  return list[Math.floor(Math.random() * list.length)] || null;
}

/** Queue is exhausted: keep the music going with a random catalog track. */
function playRandomTrack({ manual = false } = {}) {
  const entry = pickRandomEntry();
  if (!entry) return;
  state.queue = [entry];
  playQueueIndex(0, { autoplay: true });
  toast(manual ? 'Antrean habis — lanjut acak' : `Lanjut acak: ${entry.track.title}`);
}

function playNext({ manual = false } = {}) {
  if (session.mode === 'guest') return;
  const i = nextQueueIndex();
  if (i < 0 || i >= state.queue.length) {
    playRandomTrack({ manual });
    return;
  }
  playQueueIndex(i, { autoplay: true });
}

function playPrev() {
  if (session.mode === 'guest') return;
  if (state.queueIndex > 0) playQueueIndex(state.queueIndex - 1, { autoplay: true });
  else if (player.mode === 'youtube' && player.ytReady) {
    player.yt.seekTo(0, true);
    player.yt.playVideo();
    broadcastState(true);
  }
}

function queueLength() {
  if (session.mode === 'guest') return session.queue?.length || 0;
  return state.queue.length;
}

function renderQueue() {
  const items = session.mode === 'guest' ? (session.queue || []) : state.queue;
  const index = session.mode === 'guest' ? (session.queueIndex ?? -1) : state.queueIndex;
  const now = items[index] || state.current;
  els.queueCount.textContent = String(items.length);

  els.queueNow.innerHTML = '';
  if (now) {
    const label = document.createElement('p');
    label.className = 'qlabel';
    label.textContent = 'Sekarang';
    const title = document.createElement('p');
    title.className = 'qtitle';
    title.textContent = now.track.title;
    const meta = document.createElement('p');
    meta.className = 'qmeta';
    meta.textContent = `${now.band.name} · ${now.album.title}`;
    els.queueNow.append(label, title, meta);
  } else {
    const p = document.createElement('p');
    p.className = 'muted';
    p.textContent = 'Belum ada lagu.';
    els.queueNow.append(p);
  }

  els.queueList.innerHTML = '';
  const upcoming = items.slice(index + 1);
  if (!upcoming.length) {
    const li = document.createElement('li');
    li.className = 'queue-empty';
    li.textContent = session.mode === 'guest'
      ? 'Antrean kosong. Pilih lagu di sidebar buat ditambahkan ke device utama.'
      : 'Antrean kosong. Klik + di lagu untuk menambah.';
    els.queueList.append(li);
  }
  upcoming.forEach((entry, i) => {
    const realIndex = index + 1 + i;
    const li = document.createElement('li');
    li.className = 'queue-item';
    const num = document.createElement('span');
    num.className = 'qi';
    num.textContent = String(realIndex + 1).padStart(2, '0');
    const main = document.createElement('span');
    main.className = 'qmain';
    const title = document.createElement('span');
    title.className = 'qtitle';
    title.textContent = entry.track.title;
    const meta = document.createElement('span');
    meta.className = 'qmeta';
    meta.textContent = `${entry.band.name} · ${entry.album.title}`;
    main.append(title, meta);
    li.append(num, main);
    if (session.mode !== 'guest') {
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'qrm';
      rm.title = 'Hapus dari antrean';
      rm.textContent = '×';
      rm.addEventListener('click', (ev) => { ev.stopPropagation(); removeFromQueue(realIndex); });
      li.append(rm);
      li.addEventListener('click', () => playQueueIndex(realIndex, { autoplay: true }));
    }
    els.queueList.append(li);
  });

  els.queueHint.textContent = session.mode === 'guest'
    ? 'Tamu cuma bisa menambah lagu; skip/play diatur device utama.'
    : 'Klik lagu di antrean buat lompat.';
  els.autoplayToggle.checked = state.autoplay;
  els.autoplayToggle.disabled = session.mode === 'guest';
}

/* ---------------------------------------------------------------- player */

const player = {
  mode: null,
  yt: null,
  ytFrame: null,
  ytReady: false,
  videoId: null,
  playing: false,
  duration: 0,
  volume: 100,
  muted: false,
  polledAt: 0,
  polledTime: 0,
  creating: false,
  pendingVideoId: null,
};

const sync = {
  lines: [],
  nodes: [],
  active: -1,
  follow: true,
  manualOff: false,
  raf: 0,
  manualStart: 0,
  resumeTimer: 0,
};

const session = {
  mode: null,        // null | 'host' | 'guest'
  room: null,
  client: null,
  id: null,
  remote: null,
  trackKey: null,
  queue: [],
  queueIndex: -1,
  guests: null,
  lastStateSent: 0,
  timer: 0,
};

let mqttLibPromise = null;

async function getMqtt() {
  if (!mqttLibPromise) {
    mqttLibPromise = import(MQTT_CDN)
      .then((mod) => (mod.connect ? mod : mod.default))
      .catch((err) => { mqttLibPromise = null; throw err; });
  }
  return mqttLibPromise;
}

const TAB_ID = randomId(8);
const TAB_CHANNEL_NAME = 'kalahonify:tabs';
let tabChannel = null;
try { tabChannel = new BroadcastChannel(TAB_CHANNEL_NAME); } catch { /* browser lama */ }

function announceTab(type) {
  try { tabChannel?.postMessage({ type, id: TAB_ID, role: session.mode }); } catch { /* ignore */ }
}

/** Tab lain buka / mulai play: hentikan audio tab ini supaya tidak dobel. */
function pauseFromOtherTab() {
  if (session.mode === 'guest') return;   // tab pendengar tidak punya audio
  const wasYt = player.playing;
  const wasManual = !!sync.manualStart;
  if (player.mode === 'youtube' && player.ytReady) {
    try { player.yt.pauseVideo(); } catch { /* ignore */ }
  }
  if (player.mode === 'bandcamp') {
    try { els.bcPlayer.src = 'about:blank'; } catch { /* ignore */ }
  }
  sync.manualStart = 0;
  paintPlayButton();
  if (wasYt || wasManual) toast('Audio dijeda — ada tab KALAHANIFY lain');
}

tabChannel?.addEventListener('message', (event) => {
  const msg = event.data;
  if (!msg || msg.id === TAB_ID) return;
  if (msg.type === 'tab-open' && msg.role !== 'guest') pauseFromOtherTab();
  else if (msg.type === 'play') pauseFromOtherTab();
});

const sessionTopic = (room) => `kalahonify/v1/room/${room}`;

let ytApiPromise = null;

function loadYouTubeApi() {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (!ytApiPromise) {
    ytApiPromise = new Promise((resolve) => {
      window.onYouTubeIframeAPIReady = () => resolve(window.YT);
      const s = document.createElement('script');
      s.src = 'https://www.youtube.com/iframe_api';
      document.head.append(s);
    });
  }
  return ytApiPromise;
}

function onYouTubeState(e) {
  const S = window.YT.PlayerState;
  if (e.data === S.PLAYING) {
    player.playing = true;
    player.duration = player.yt.getDuration() || player.duration;
    player.polledAt = 0;
    announceTab('play');
  } else if (e.data === S.PAUSED || e.data === S.CUED) {
    player.playing = false;
    player.polledTime = player.yt.getCurrentTime?.() || 0;
    player.polledAt = performance.now();
  } else if (e.data === S.ENDED) {
    player.playing = false;
    if (state.autoplay) playNext(); else paintPlayButton();
  }
  paintPlayButton();
  broadcastState(true);
}

function mountYouTube(videoId, autoplay) {
  const same = player.mode === 'youtube' && player.videoId === videoId && player.ytReady;
  player.mode = 'youtube';
  player.videoId = videoId;
  els.playerCard.hidden = false;
  els.bcPlayer.hidden = true;
  els.playerCard.dataset.provider = 'youtube';
  applyVideoLayout();

  if (same) { paintPlayButton(); return; }

  if (player.yt && player.ytReady) {
    if (autoplay) player.yt.loadVideoById(videoId); else player.yt.cueVideoById(videoId);
    player.playing = false;
    player.polledAt = 0;
    player.polledTime = 0;
    resetTransportBar();
    paintPlayButton();
    return;
  }

  if (player.creating) { player.pendingVideoId = videoId; return; }
  player.creating = true;

  loadYouTubeApi()
    .then((YT) => {
      player.yt = new YT.Player(els.ytHolder, {
        videoId,
        playerVars: { rel: 0, playsinline: 1, origin: location.origin },
        events: {
          onReady: () => {
            player.ytReady = true;
            player.creating = false;
            player.ytFrame = player.yt.getIframe();
            player.duration = player.yt.getDuration() || 0;
            resetTransportBar();
            player.yt.setVolume(player.volume);
            if (player.muted) player.yt.mute();
            if (autoplay) player.yt.playVideo();
            paintPlayButton();
            broadcastState(true);
          },
          onStateChange: onYouTubeState,
        },
      });
    })
    .catch(() => showStatus('Player audio gagal dimuat. Cek koneksi lalu pilih lagu lagi.', true));
}

function mountBandcamp(media) {
  const src =
    `https://bandcamp.com/EmbeddedPlayer/v=2/track=${encodeURIComponent(media.trackId)}` +
    `/size=large/tracklist=false/artwork=small/bgcol=181a1b/linkcol=6f8dff/transparent=true/`;
  const same = player.mode === 'bandcamp' && els.bcPlayer.getAttribute('src') === src;
  player.mode = 'bandcamp';
  player.playing = false;
  try { player.yt?.pauseVideo?.(); } catch { /* belum siap */ }
  player.polledAt = 0;
  player.polledTime = 0;
  player.duration = media.duration || state.current?.track?.duration || 0;
  els.playerCard.hidden = false;
  els.playerCard.dataset.provider = 'bandcamp';
  els.bcPlayer.hidden = false;
  if (!same) {
    els.bcPlayer.src = src;
    resetTransportBar();
  }
  applyVideoLayout();
  paintPlayButton();
}

function applyVideoLayout() {
  if (session.mode === 'guest') {
    els.videoBtn.hidden = true;
    els.lyricsView.classList.remove('with-video');
    return;
  }
  const media = state.current ? state.media[mediaKey(state.current.band, state.current.track)] : null;
  const isYoutube = media?.provider !== 'bandcamp' && !!media?.videoId;
  const open = isYoutube && state.videoOpen;
  els.lyricsView.classList.toggle('with-video', open);
  els.videoBtn.hidden = !isYoutube;
  els.videoBtn.setAttribute('aria-pressed', String(open));
  const videoLabel = isMobile() ? 'Video' : open ? 'Sembunyikan video' : 'Tampilkan video';
  els.videoBtn.textContent = videoLabel;
  els.videoBtn.title = open ? 'Sembunyikan video' : 'Tampilkan video';
}

function resetTransportBar() {
  els.curTime.textContent = '0:00';
  els.durTime.textContent = fmtTime(player.duration || state.current?.track?.duration || 0);
  els.seekFill.style.width = '0%';
  els.seekKnob.style.left = '0%';
}

function getOffset(entry = state.current) {
  if (!entry) return 0;
  const raw = localStorage.getItem(offsetKey(entry.band, entry.track));
  return Number(raw) || 0;
}

function setOffset(delta) {
  if (!state.current) return;
  const entry = state.current;
  const next = Math.round((getOffset(entry) + delta) * 100) / 100;
  localStorage.setItem(offsetKey(entry.band, entry.track), String(next));
  updateOffsetUi();
  sync.active = -1;
  const t = liveTime();
  if (t != null) {
    const i = indexForTime(t + next);
    sync.active = i;
    paintActive(i);
    if (sync.follow && i >= 0) scrollToActive(i);
  }
}

function updateOffsetUi() {
  const show = !!state.current && state.view === 'lyrics';
  els.offsetCtl.hidden = !show;
  if (!show) return;
  const off = getOffset();
  els.offsetLabel.textContent = `${off > 0 ? '+' : ''}${off.toFixed(1)}s`;
}

/** Waktu berjalan (detik); null kalau tidak ada sumber. */
function liveTime() {
  if (session.mode === 'guest') {
    const r = session.remote;
    if (!r) return null;
    return (r.t || 0) + (r.playing ? (Date.now() - (r.receivedAt || r.at)) / 1000 : 0);
  }
  if (player.mode === 'youtube' && player.ytReady && player.yt.getCurrentTime) {
    const now = performance.now();
    if (!player.polledAt || now - player.polledAt > 120) {
      player.polledTime = player.yt.getCurrentTime() || 0;
      player.polledAt = now;
      const d = player.yt.getDuration?.() || 0;
      if (d) player.duration = d;
    }
    return player.playing ? player.polledTime + Math.min((now - player.polledAt) / 1000, 0.3) : player.polledTime;
  }
  if (sync.manualStart) return (performance.now() - sync.manualStart) / 1000;
  return null;
}

function seekTo(sec) {
  if (session.mode === 'guest') return;
  if (player.mode === 'youtube' && player.ytReady) {
    player.yt.seekTo(Math.max(0, sec), true);
    player.polledAt = 0;
    broadcastState(true);
    return;
  }
  if (player.mode === 'bandcamp') {
    sync.manualStart = performance.now() - Math.max(0, sec) * 1000;
    broadcastState(true);
  }
}

function paintPlayButton() {
  const isPlaying = player.mode === 'youtube' ? player.playing : false;
  els.playBtn.disabled = session.mode === 'guest' || player.mode !== 'youtube' || !player.ytReady;
  els.playIcon.setAttribute('d', isPlaying ? 'M7 5h4v14H7zM13 5h4v14h-4z' : 'M8 5.5v13l11-6.5z');
  els.playBtn.setAttribute('aria-label', isPlaying ? 'Jeda' : 'Putar');
  updateDocTitle();
}

function updateTransportUi() {
  const guest = session.mode === 'guest';
  const yt = player.mode === 'youtube';
  els.transport.classList.toggle('guest', guest);
  els.shuffleBtn.setAttribute('aria-pressed', String(state.shuffle));
  els.shuffleBtn.disabled = guest;
  els.prev.disabled = guest || !state.current;
  els.next.disabled = guest || !state.current;
  els.back5.disabled = guest || !yt;
  els.fwd5.disabled = guest || !yt;
  els.playBtn.disabled = guest || !yt || !player.ytReady;
  els.seek.style.pointerEvents = guest || !yt ? 'none' : '';
  els.seek.style.opacity = guest || !yt ? '.55' : '';
  els.volume.disabled = guest || !yt;
  els.muteBtn.disabled = guest || !yt;
  els.volumeWrap.style.opacity = guest || !yt ? '.4' : '';
  const label = guest ? 'Ikuti' : yt ? 'Ikuti' : sync.manualStart ? 'Stop ikuti' : 'Ikuti dari awal';
  els.followBtn.innerHTML = `<span class="dotlive"></span> ${label}`;
  els.followBtn.disabled = guest;
  els.lyricsBtn.hidden = !state.current || state.view === 'lyrics';

  const chordsReady = !!chordEntryFor();
  const chordsOpen = !els.chordPanel.hidden;
  els.chordBtn.hidden = !state.current;
  els.chordBtn.disabled = !chordsReady;
  els.chordBtn.classList.toggle('unavailable', !chordsReady);
  els.chordBtn.setAttribute('aria-pressed', String(chordsReady && chordsOpen));
  els.chordBtn.title = !chordsReady
    ? 'Chord belum tersedia'
    : chordsOpen ? 'Tutup chord' : 'Buka chord';
}

/* ---------------------------------------------------------------- lyrics */

function renderLines(lines) {
  els.body.innerHTML = '';
  sync.lines = [];
  sync.nodes = [];
  sync.active = -1;
  for (const line of lines) {
    if (!line.text.trim()) {
      const gap = document.createElement('div');
      gap.className = 'gap';
      els.body.append(gap);
      continue;
    }
    const p = document.createElement('p');
    p.className = 'line';
    if (line.t != null) {
      const ts = document.createElement('span');
      ts.className = 'ts';
      ts.textContent = fmtTime(line.t);
      p.append(ts);
      p.dataset.t = String(line.t);
      p.addEventListener('click', () => onLineClick(line.t));
      sync.lines.push(line);
      sync.nodes.push(p);
    }
    const parts = line.text.split(/(\s+)/);
    let wordIndex = 0;
    for (const part of parts) {
      if (!part) continue;
      if (/^\s+$/.test(part)) {
        p.append(document.createTextNode(part));
      } else {
        const w = document.createElement('span');
        w.className = 'w';
        w.style.setProperty('--i', String(wordIndex));
        w.textContent = part;
        p.append(w);
        wordIndex += 1;
      }
    }
    els.body.append(p);
  }
}

function indexForTime(t) {
  let lo = 0;
  let hi = sync.lines.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((sync.lines[mid].t ?? 0) <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

function paintActive(i) {
  sync.nodes.forEach((node, idx) => {
    node.classList.toggle('active', idx === i);
    node.classList.toggle('past', idx < i);
  });
  syncChordActive(i);
}

function scrollToActive(i, smooth = true) {
  const node = sync.nodes[i];
  if (!node) return;
  const target = node.offsetTop + node.offsetHeight / 2 - els.body.clientHeight / 2;
  els.body.scrollTo({ top: Math.max(0, target), behavior: smooth ? 'smooth' : 'auto' });
}

/* ---------------------------------------------------------------- chords */

const chord = {
  mode: 'none',      // none | lines | raw
  nodes: [],
  norms: [],
  active: -1,
  lastRawPaint: 0,
};

function chordEntryFor(entry = state.current) {
  if (!entry) return null;
  return state.chords.entries[mediaKey(entry.band, entry.track)] || null;
}

async function loadChords() {
  try {
    const res = await fetch(CHORDS_URL, { cache: 'no-cache' });
    if (!res.ok) throw new Error(String(res.status));
    const data = await res.json();
    state.chords = { entries: (data && data.entries) || {} };
  } catch {
    state.chords = { entries: {} };   // data belum ada → tombol Chord tetap mati
  }
  updateTransportUi();
  if (!els.chordPanel.hidden) renderChordPanel();
}

function setChordChip(text, { muted = false } = {}) {
  els.chordNowChips.textContent = text || '';
  els.chordNowChips.style.color = muted ? 'var(--muted-2)' : '';
  els.chordNow.hidden = !text;
}

/** Chord text of a block, falling back to the last chord printed before it. */
function chordTextFor(idx) {
  for (let i = idx; i >= 0; i -= 1) {
    const text = chord.nodes[i]?.querySelector('.chord-line')?.textContent.trim();
    if (text) return text;
  }
  return '';
}

function centerChordBlock(node) {
  const block = node.getBoundingClientRect();
  const box = els.chordBody.getBoundingClientRect();
  const delta = block.top + block.height / 2 - (box.top + box.height / 2);
  if (Math.abs(delta) < 4) return;
  els.chordBody.scrollBy({ top: delta, behavior: 'smooth' });
}

/** Cocokkan baris lirik panel dengan lirik aktif (exact dulu, lalu contains). */
function chordIndexForText(text) {
  const n = norm(text);
  if (!n) return -1;
  let fuzzy = -1;
  for (let i = 0; i < chord.norms.length; i += 1) {
    const c = chord.norms[i];
    if (!c) continue;
    if (c === n) return i;
    if (fuzzy < 0 && (c.includes(n) || n.includes(c))) fuzzy = i;
  }
  return fuzzy;
}

/** Highlight chord block yang cocok + chip chord + auto-scroll. */
function syncChordActive(i) {
  if (els.chordPanel.hidden || chord.mode !== 'lines') return;
  const idx = i >= 0 ? chordIndexForText(sync.lines[i]?.text) : -1;
  if (idx === chord.active) return;
  chord.active = idx;
  chord.nodes.forEach((node, n) => node.classList.toggle('active', n === idx));
  const node = idx >= 0 ? chord.nodes[idx] : null;
  const text = node ? chordTextFor(idx) : '';
  setChordChip(node ? (text || '—') : '', { muted: !!node && !text });
  if (node && sync.follow) centerChordBlock(node);
}

/** Chart tanpa lines[]: gulir proporsional, tanpa highlight. */
function syncChordRawProgress(t) {
  if (chord.mode !== 'raw' || els.chordPanel.hidden || !sync.follow) return;
  const dur = player.duration || state.current?.track?.duration || 0;
  if (!dur || !t) return;
  const now = performance.now();
  if (now - chord.lastRawPaint < 250) return;
  chord.lastRawPaint = now;
  const max = els.chordBody.scrollHeight - els.chordBody.clientHeight;
  if (max <= 0) return;
  els.chordBody.scrollTop = Math.min(max, Math.max(0, (t / dur) * max));
}

function renderChordPanel() {
  els.chordBody.innerHTML = '';
  chord.nodes = [];
  chord.norms = [];
  chord.active = -1;
  chord.mode = 'none';
  setChordChip('');

  const entry = chordEntryFor();
  if (!entry) {
    const p = document.createElement('p');
    p.className = 'chord-empty';
    p.textContent = 'Chord belum tersedia untuk lagu ini.';
    els.chordBody.append(p);
    return;
  }

  const lines = Array.isArray(entry.lines) ? entry.lines.filter(Boolean) : [];
  if (lines.length) {
    chord.mode = 'lines';
    lines.forEach((line, i) => {
      const block = document.createElement('div');
      block.className = 'chord-block';
      block.dataset.i = String(i);
      const chords = String(line.chords || '').trim();
      if (chords) {
        const c = document.createElement('p');
        c.className = 'chord-line';
        c.textContent = chords;
        block.append(c);
      }
      const lyric = String(line.lyric || '');
      const l = document.createElement('p');
      l.className = 'chord-lyric';
      l.textContent = lyric.trim() || '·';
      block.append(l);
      els.chordBody.append(block);
      chord.nodes.push(block);
      chord.norms.push(norm(lyric));
    });
  } else {
    const raw = String(entry.raw || '').trim();
    if (!raw) {
      const p = document.createElement('p');
      p.className = 'chord-empty';
      p.textContent = 'Chart chord kosong.';
      els.chordBody.append(p);
      return;
    }
    chord.mode = 'raw';
    const pre = document.createElement('pre');
    pre.className = 'chord-raw';
    pre.textContent = raw;
    els.chordBody.append(pre);
  }

  if (entry.url) {
    const src = document.createElement('p');
    src.className = 'chord-source';
    const a = document.createElement('a');
    a.href = entry.url;
    a.target = '_blank';
    a.rel = 'noopener';
    a.textContent = 'Sumber: Ultimate Guitar';
    src.append(a);
    els.chordBody.append(src);
  }

  if (chord.mode === 'lines') syncChordActive(sync.active);
}

function toggleChords(open = els.chordPanel.hidden) {
  if (open === !els.chordPanel.hidden) return;
  if (open && state.videoOpen) {
    state.videoOpen = false;
    sessionStorage.setItem('kalah:video', '0');
    applyVideoLayout();
  }
  if (open && !els.queuePanel.hidden) toggleQueue(false);
  if (open && !els.aiPanel.hidden) toggleAi(false);
  els.chordPanel.hidden = !open;
  if (open) {
    renderChordPanel();
  } else {
    chord.mode = 'none';
    chord.nodes = [];
    chord.norms = [];
    chord.active = -1;
    setChordChip('');
  }
  updateTransportUi();
}

let lastBarPaint = 0;
function paintTransport(t) {
  const now = performance.now();
  if (now - lastBarPaint < 80) return;
  lastBarPaint = now;
  const duration = session.mode === 'guest'
    ? (session.remote?.duration || state.current?.track?.duration || 0)
    : (player.duration || state.current?.track?.duration || 0);
  els.curTime.textContent = fmtTime(t);
  els.durTime.textContent = fmtTime(duration);
  const pct = duration ? Math.min(1, Math.max(0, t / duration)) : 0;
  els.seekFill.style.width = `${pct * 100}%`;
  els.seekKnob.style.left = `${pct * 100}%`;
}

function loop() {
  sync.raf = requestAnimationFrame(loop);
  const base = liveTime();
  if (base == null) return;
  paintTransport(base);
  syncChordRawProgress(base);
  if (!sync.lines.length) return;
  const t = base + getOffset();
  const i = indexForTime(t);
  if (i !== sync.active) {
    sync.active = i;
    paintActive(i);
    if (sync.follow) scrollToActive(i);
  }
}

function setFollow(on) {
  sync.follow = on;
  els.followBtn.setAttribute('aria-pressed', String(on));
}

function pauseFollowTemporarily() {
  if (sync.manualOff) return;
  setFollow(false);
  clearTimeout(sync.resumeTimer);
  sync.resumeTimer = setTimeout(() => { if (!sync.manualOff) setFollow(true); }, 5000);
}

function onLineClick(t) {
  if (session.mode === 'guest') { toast('Pendengar cuma bisa menambah lagu ke antrean'); return; }
  if (player.mode === 'youtube' && player.ytReady) {
    seekTo(t - getOffset());
    player.yt.playVideo();
    setFollow(true);
    sync.manualOff = false;
    return;
  }
  if (player.mode === 'bandcamp') {
    sync.manualStart = performance.now() - t * 1000;
    setFollow(true);
    sync.manualOff = false;
    updateTransportUi();
    broadcastState(true);
    showStatus('Mulai dari lirik yang diklik — tekan ▶ di player Bandcamp di waktu yang sama.');
  }
}

function showStatus(text, isError = false) {
  els.status.textContent = text || '';
  els.status.classList.toggle('error', !!isError);
}

/* --------------------------------------------------------------- session */

function serializeTrack(entry) {
  return {
    bandSlug: entry.band.slug,
    bandName: entry.band.name,
    album: entry.album.title,
    year: entry.album.year || 0,
    type: entry.album.type || '',
    title: entry.track.title,
    duration: entry.track.duration || 0,
    lrclibId: entry.track.lrclibId || null,
  };
}

function entryFromPayload(p) {
  return {
    band: { slug: p.bandSlug, name: p.bandName },
    album: { title: p.album, year: p.year, type: p.type },
    track: { title: p.title, duration: p.duration, lrclibId: p.lrclibId },
  };
}

function publish(payload) {
  if (!session.client) return;
  session.client.publish(sessionTopic(session.room), JSON.stringify(payload), { qos: 0 });
}

function broadcastState(force = false) {
  if (session.mode !== 'host' || !session.client) return;
  const now = Date.now();
  if (!force && !player.playing && now - session.lastStateSent < 3000) return;
  session.lastStateSent = now;
  publish({
    type: 'state',
    track: state.current ? serializeTrack(state.current) : null,
    t: liveTime() ?? 0,
    playing: player.playing,
    duration: player.duration || state.current?.track?.duration || 0,
    at: now,
  });
}

function broadcastQueue() {
  if (session.mode !== 'host' || !session.client) return;
  publish({
    type: 'queue',
    index: state.queueIndex,
    items: state.queue.map(serializeTrack),
  });
}

function handleSessionMessage(topic, payload) {
  let msg;
  try { msg = JSON.parse(payload.toString()); } catch { return; }

  if (session.mode === 'host') {
    if (msg.type === 'hello') {
      session.guests = session.guests || new Set();
      if (msg.id) session.guests.add(msg.id);
      els.hostStatus.textContent = `${session.guests.size} teman tersambung`;
      broadcastState(true);
      broadcastQueue();
    } else if (msg.type === 'queue-add' && msg.item) {
      const entry = entryFromPayload(msg.item);
      state.queue.push(entry);
      broadcastQueue();
      renderQueue();
      toast(`${entry.track.title} ditambahkan ke antrean`);
    } else if (msg.type === 'bye') {
      session.guests?.delete(msg.id);
      if (session.guests) els.hostStatus.textContent = `${session.guests.size} teman tersambung`;
    }
    return;
  }

  if (session.mode === 'guest') {
    if (msg.type === 'state') applyRemoteState(msg);
    else if (msg.type === 'queue') applyRemoteQueue(msg);
    else if (msg.type === 'bye') {
      endSession(true);
      showStatus('Device utama mengakhiri sesi.', true);
      toast('Sesi berakhir');
    }
  }
}

function applyRemoteState(msg) {
  msg.receivedAt = Date.now();
  session.remote = msg;
  if (!msg.track) return;
  const key = `${msg.track.bandSlug}|${norm(msg.track.title)}`;
  els.guestStatus.textContent = msg.playing ? 'Lirik mengikuti device utama…' : 'Device utama sedang jeda';
  const firstState = !session.guestSawTrack;
  const changed = key !== session.trackKey;
  if (changed) {
    session.trackKey = key;
    state.current = entryFromPayload(msg.track);
    state.queueIndex = session.queueIndex;
    session.guestSawTrack = true;
    updateNowPlaying();
  }
  els.transport.hidden = false;
  updateDocTitle();
  // State pertama setelah join: langsung tampilkan lirik walau tamu sedang buka band.
  if (changed && (firstState || state.view !== 'band')) renderLyrics();
  else updateTransportUi();
}

function applyRemoteQueue(msg) {
  session.queue = (msg.items || []).map(entryFromPayload);
  session.queueIndex = Number(msg.index) || 0;
  state.queueIndex = session.queueIndex;
  if (session.queue[session.queueIndex]) state.current = session.queue[session.queueIndex];
  renderQueue();
}

async function openSession(role, room) {
  const mqtt = await getMqtt();
  const clientId = `kalahonify-${randomId(8)}`;
  const client = mqtt.connect(MQTT_URL, {
    clientId,
    clean: true,
    connectTimeout: 8000,
    reconnectPeriod: 3000,
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Tidak bisa terhubung ke server sesi.')), 10000);
    client.once('connect', () => { clearTimeout(timer); resolve(); });
    client.once('error', (err) => { clearTimeout(timer); reject(err); });
  });

  client.on('message', (topic, payload) => handleSessionMessage(topic, payload));
  client.subscribe(sessionTopic(room), { qos: 0 });

  session.mode = role;
  session.room = room;
  session.client = client;
  session.id = clientId;
  session.remote = null;
  session.trackKey = null;
  session.guestSawTrack = false;
  session.queue = [];
  session.queueIndex = -1;
  session.guests = new Set();

  if (role === 'host') {
    try { sessionStorage.setItem('kalah:host', room); } catch { /* ignore */ }
    session.timer = setInterval(() => { broadcastState(); }, 1500);
    broadcastState(true);
    broadcastQueue();
    els.hostStatus.textContent = 'Menunggu teman…';
  } else {
    document.body.classList.add('guest');
    client.publish(sessionTopic(room), JSON.stringify({ type: 'hello', id: clientId }), { qos: 0 });
    els.guestStatus.textContent = 'Menunggu device utama…';
    setFollow(true);
  }

  const url = new URL(location.href);
  url.searchParams.set('room', room);
  history.replaceState(null, '', url);
  updateSessionUi();
  updateTransportUi();
  renderQueue();
}

function endSession(remote = false) {
  clearInterval(session.timer);
  const client = session.client;
  const room = session.room;
  const id = session.id;
  let done = false;

  const finish = () => {
    if (done) return;
    done = true;
    try { client?.end(true); } catch { /* ignore */ }
    session.mode = null;
    session.room = null;
    session.client = null;
    session.id = null;
    session.remote = null;
    session.trackKey = null;
    session.queue = [];
    session.queueIndex = -1;
    session.guests = null;
    document.body.classList.remove('guest');
    try { sessionStorage.removeItem('kalah:host'); } catch { /* ignore */ }
    const url = new URL(location.href);
    url.searchParams.delete('room');
    history.replaceState(null, '', url);
    updateSessionUi();
    updateTransportUi();
    renderQueue();
  };

  if (client && !remote) {
    try {
      client.publish(sessionTopic(room), JSON.stringify({ type: 'bye', id }), { qos: 1 }, () => setTimeout(finish, 120));
      setTimeout(finish, 900);
      return;
    } catch { /* fall through */ }
  }
  finish();
}

function updateSessionUi() {
  const mode = session.mode;
  els.sessionIdle.hidden = !!mode;
  els.sessionHost.hidden = mode !== 'host';
  els.sessionGuest.hidden = mode !== 'guest';
  els.sessionBtn.classList.toggle('live', !!mode);
  const mobileSession = isMobile();
  els.sessionBtnText.textContent = mode === 'host'
    ? (mobileSession ? 'Sesi' : `Sesi ${session.room}`)
    : mode === 'guest'
      ? (mobileSession ? 'Pendengar' : `Pendengar ${session.room}`)
      : 'Sesi';
  if (mode === 'host') els.roomCode.textContent = session.room;
  if (mode === 'guest') els.guestCode.textContent = session.room;
  els.backBtn.hidden = mode === 'guest' || state.view !== 'lyrics';
  els.homeSessionActions.hidden = !!mode;
  els.homeManageBtn.hidden = !mode;
  els.homeSessionStatus.textContent = mode
    ? `Sesi ${session.room} aktif — ${mode === 'host' ? 'device utama' : 'pendengar'}.`
    : '';
  els.queueHint.textContent = mode === 'guest'
    ? 'Tamu cuma bisa menambah lagu; skip/play diatur device utama.'
    : 'Klik lagu di antrean buat lompat.';
}

/* ---------------------------------------------------------------- player ui */

function applyPlayer(band, track) {
  if (session.mode === 'guest') {
    els.playerCard.hidden = true;
    updateTransportUi();
    return;
  }
  const media = state.media[mediaKey(band, track)];
  if (!media) {
    els.playerCard.hidden = true;
    player.mode = null;
    updateTransportUi();
    return;
  }

  const samePlayer = media.provider === 'bandcamp'
    ? player.mode === 'bandcamp' && (els.bcPlayer.getAttribute('src') || '').includes(`track=${media.trackId}`)
    : player.mode === 'youtube' && player.videoId === media.videoId && player.ytReady;
  if (!samePlayer) {
    player.duration = 0;
    resetTransportBar();
  }

  if (media.provider === 'bandcamp' && media.trackId) {
    mountBandcamp(media);
  } else if (media.videoId) {
    mountYouTube(media.videoId, state.resumePlay);
  } else {
    els.playerCard.hidden = true;
  }
  updateTransportUi();
}

/* ------------------------------------------------------------- lyrics view */

function applyFontScale() {
  state.fontScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, state.fontScale));
  document.documentElement.style.setProperty('--lyrics-size', `calc(clamp(22px, 1.9vw, 34px) * ${state.fontScale})`);
  localStorage.setItem(SCALE_KEY, String(state.fontScale));
}

async function renderLyrics() {
  const cur = state.current;
  if (!cur) return;
  const { band, album, track } = cur;
  const guest = session.mode === 'guest';

  state.view = 'lyrics';
  els.homeView.hidden = true;
  els.bandView.hidden = true;
  els.lyricsView.hidden = false;
  els.backBtn.hidden = guest;

  document.body.className = document.body.className.replace(/\bband-[\w-]+/g, '').trim();
  document.body.classList.add(`band-${band.slug}`);
  if (guest) document.body.classList.add('guest');
  document.body.dataset.band = band.slug;
  setBandBackdrop(band.slug);
  updateDocTitle();

  els.lBand.textContent = band.name;
  els.lTitle.textContent = track.title;
  els.lAlbum.textContent = `${album.title}${album.year ? ` · ${album.year}` : ''}${track.duration ? ` · ${fmtTime(track.duration)}` : ''}`;

  els.transport.hidden = false;
  updateNowPlaying();
  applyPlayer(band, track);
  applyVideoLayout();
  updateTransportUi();
  applyFontScale();
  updateOffsetUi();
  els.body.classList.remove('instrumental', 'show-ts');
  els.body.classList.toggle('show-ts', state.showTs);
  sync.lines = [];
  sync.nodes = [];
  sync.active = -1;
  els.body.innerHTML = '';
  setFollow(true);
  if (!els.chordPanel.hidden) renderChordPanel();
  showStatus(guest ? `Sesi ${session.room} · memuat lirik...` : 'Memuat lirik dari LRCLIB...');

  let record;
  try {
    record = await fetchLyrics(band, track);
  } catch (err) {
    showStatus(`Gagal memuat lirik (${err.message}). Cek koneksi lalu pilih lagu ini lagi.`, true);
    return;
  }
  if (state.current !== cur) return;

  if (!record) {
    showStatus('Lirik belum tersedia di LRCLIB untuk lagu ini.', true);
    els.body.innerHTML = '<p class="line">—</p>';
    return;
  }
  if (record.instrumental || (!record.plainLyrics && !record.syncedLyrics)) {
    showStatus('Track instrumental — tidak ada lirik.');
    els.body.classList.add('instrumental');
    els.body.innerHTML = '<p>🎸 instrumental</p>';
    return;
  }

  const lrc = record.syncedLyrics ? parseLrc(record.syncedLyrics) : [];
  const plain = (record.plainLyrics || '').split('\n').map((text) => ({ t: null, text }));
  const useLrc = lrc.length > 1;
  renderLines(useLrc ? lrc : plain);

  showStatus('');
  if (sync.nodes.length) scrollToActive(Math.max(0, indexForTime((liveTime() ?? 0) + getOffset())), false);
}

/* -------------------------------------------------------------- transport */

function updateQueuePanel() {
  const open = !els.queuePanel.hidden;
  els.queueBtn.setAttribute('aria-pressed', String(open));
}

function toggleQueue(open = els.queuePanel.hidden) {
  if (open && state.videoOpen) {
    state.videoOpen = false;
    sessionStorage.setItem('kalah:video', '0');
    applyVideoLayout();
  }
  if (open && !els.chordPanel.hidden) toggleChords(false);
  if (open && !els.aiPanel.hidden) toggleAi(false);
  els.queuePanel.hidden = !open;
  updateQueuePanel();
  if (open) renderQueue();
}

/* ------------------------------------------------------------------- ai */

/** Katalog unik [{band, title}] untuk prompt & pencocokan balasan. */
function aiCatalog() {
  const seen = new Set();
  const out = [];
  for (const e of allTracks()) {
    const key = `${e.band.name}|${e.track.title}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ band: e.band.name, title: e.track.title });
  }
  return out;
}

/** Konteks yang dikirim bareng tiap pesan ke ai.js. */
function aiContext() {
  const cur = state.current;
  const lines = sync.lines;
  let activeLine = '';
  let lyrics = [];
  if (lines.length) {
    let i = sync.active;
    if (i < 0) i = indexForTime((liveTime() ?? 0) + getOffset());
    if (i < 0) i = 0;
    activeLine = lines[i]?.text || '';
    const from = Math.max(0, i - 4);
    const to = Math.min(lines.length, i + 5);
    lyrics = lines.slice(from, to).map((l) => l.text).filter((t) => t && t.trim());
  }
  const guest = session.mode === 'guest';
  const items = guest ? (session.queue || []) : state.queue;
  const qIndex = guest ? (session.queueIndex ?? -1) : state.queueIndex;
  const queueNext = items.slice(qIndex + 1, qIndex + 4).map((e) => e.track.title);
  return {
    role: session.mode || 'host',
    track: cur ? { band: cur.band.name, title: cur.track.title, album: cur.album.title } : null,
    activeLine,
    lyrics,
    hasChords: !!chordEntryFor(),
    queueNext,
    catalog: aiCatalog(),
  };
}

/** Balikkan {band, title} dari ai.js ke entry katalog penuh. */
function entryForAiTrack(t) {
  if (!t) return null;
  return allTracks().find((e) => e.band.name === t.band && e.track.title === t.title) || null;
}

/** Aksi chip: host memutar, tamu hanya menambah ke antrean. */
function runAiAction(t) {
  const entry = entryForAiTrack(t);
  if (!entry) return;
  if (session.mode === 'guest') {
    addToQueue(entry);
    return;
  }
  state.queue = [entry];
  playQueueIndex(0, { autoplay: true });
}

/** True kalau panel perlu minta key (belum ada atau key bermasalah). */
function aiNeedsKey() {
  return !state.ai.key || !!state.ai.keyError;
}

const aiKeyFromStorage = () => (localStorage.getItem(AI_KEY_STORE) || '').trim();

/** Ada pesan user yang belum dibalas — mis. dikirim sebelum key disimpan. */
function aiAwaitingReply() {
  const last = state.ai.messages[state.ai.messages.length - 1];
  return !!last && last.role === 'user';
}

function saveAiKey(raw) {
  const key = (raw || '').trim();
  if (!key) {
    state.ai.keyError = 'empty';
    renderAiMessages({ focusKey: true });
    return;
  }
  try {
    localStorage.setItem(AI_KEY_STORE, key);
  } catch {
    /* localStorage diblokir: key tetap dipakai dari memori sesi ini. */
  }
  state.ai.key = key;
  state.ai.keyError = '';
  renderAiMessages();
  if (aiAwaitingReply() && !state.ai.busy) runAiRequest();
}

function clearAiKey() {
  if (state.ai.busy) return;
  try {
    localStorage.removeItem(AI_KEY_STORE);
  } catch {
    /* abaikan: yang penting state di memori ikut dikosongkan. */
  }
  state.ai.key = '';
  state.ai.keyError = '';
  renderAiMessages({ focusKey: true });
}

/** Kartu setup API key yang tampil di atas riwayat pesan. */
function buildAiSetupCard() {
  const card = document.createElement('div');
  card.className = 'ai-setup';

  const title = document.createElement('h3');
  title.className = 'ai-setup-title';
  title.textContent = 'AI butuh API key gratis';

  const text = document.createElement('p');
  text.className = 'ai-setup-text';
  text.textContent = 'KALAHANIFY pakai Google Gemini. Tempel API key gratis kamu, lalu AI siap ditanya soal lagu dan sesi.';

  const form = document.createElement('form');
  form.className = 'ai-setup-form';
  const input = document.createElement('input');
  input.type = 'password';
  input.className = 'ai-setup-input';
  input.placeholder = 'Tempel API key Gemini';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.setAttribute('aria-label', 'API key Gemini');
  const save = document.createElement('button');
  save.type = 'submit';
  save.className = 'btn primary';
  save.textContent = 'Simpan';
  form.append(input, save);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    saveAiKey(input.value);
  });

  const error = document.createElement('p');
  error.className = 'ai-setup-error';
  error.setAttribute('role', 'alert');
  const message = AI_KEY_MESSAGES[state.ai.keyError] || '';
  error.textContent = message;
  error.hidden = !message;

  const link = document.createElement('a');
  link.className = 'ai-setup-link';
  link.href = 'https://aistudio.google.com/app/apikey';
  link.target = '_blank';
  link.rel = 'noopener';
  link.textContent = 'Dapatkan key gratis di aistudio.google.com/app/apikey';

  const note = document.createElement('p');
  note.className = 'ai-setup-note';
  note.textContent = 'Key cuma disimpan di browser ini (localStorage).';

  card.append(title, text, form, error, link, note);
  return card;
}

function renderAiMessages({ scroll = true, focusKey = false } = {}) {
  const box = els.aiMessages;
  box.innerHTML = '';
  const guest = session.mode === 'guest';
  const needsKey = aiNeedsKey();
  els.aiKeyBtn.hidden = !state.ai.key;
  for (const m of state.ai.messages) {
    const wrap = document.createElement('div');
    wrap.className = `ai-msg ${m.role}${m.error ? ' error' : ''}`;
    const bubble = document.createElement('div');
    bubble.className = 'ai-bubble';
    bubble.textContent = m.content;
    wrap.append(bubble);
    if (m.role === 'assistant' && m.tracks && m.tracks.length) {
      const row = document.createElement('div');
      row.className = 'ai-actions';
      for (const t of m.tracks.slice(0, 4)) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ai-chip action';
        btn.textContent = `${guest ? 'Tambah' : 'Putar'} ${t.title}`;
        btn.addEventListener('click', () => runAiAction(t));
        row.append(btn);
      }
      wrap.append(row);
    }
    box.append(wrap);
  }
  if (needsKey) box.append(buildAiSetupCard());
  if (state.ai.busy) {
    const t = document.createElement('div');
    t.className = 'ai-msg assistant ai-typing';
    t.innerHTML = '<div class="ai-bubble"><span class="dot"></span><span class="dot"></span><span class="dot"></span></div>';
    box.append(t);
  }
  if (scroll) box.scrollTop = box.scrollHeight;
  if (focusKey && needsKey) box.querySelector('.ai-setup-input')?.focus();
}

function setAiBusy(busy) {
  state.ai.busy = busy;
  els.aiSend.disabled = busy;
  els.aiInput.disabled = busy;
  els.aiChips.querySelectorAll('button').forEach((b) => { b.disabled = busy; });
}

async function sendAi(raw) {
  const content = (raw ?? '').trim();
  if (!content || state.ai.busy) return;
  state.ai.messages.push({ role: 'user', content });
  els.aiInput.value = '';
  if (aiNeedsKey()) {
    // Belum ada key: simpan prompt di riwayat, kirim otomatis setelah key disimpan.
    renderAiMessages({ focusKey: true });
    return;
  }
  await runAiRequest();
}

/** Kirim riwayat ke Gemini; prompt yang tertunda ikut terkirim setelah key disimpan. */
async function runAiRequest() {
  if (!state.ai.key || state.ai.keyError || state.ai.busy) return;
  setAiBusy(true);
  renderAiMessages();
  try {
    const context = aiContext();
    const history = state.ai.messages
      .filter((m) => !m.error)
      .map((m) => ({ role: m.role, content: m.content }));
    const { text } = await askAI({ messages: history, context, apiKey: state.ai.key });
    const clean = (text || '').trim() || '(AI tidak mengirim balasan)';
    const tracks = findCatalogTracks(clean, context.catalog);
    state.ai.messages.push({ role: 'assistant', content: clean, tracks });
  } catch (err) {
    const code = err?.code || '';
    if (code === 'AI_KEY_REQUIRED' || code === 'AI_INVALID_KEY') {
      if (code === 'AI_KEY_REQUIRED') state.ai.key = aiKeyFromStorage();
      state.ai.keyError = code === 'AI_INVALID_KEY' ? 'invalid' : '';
      // Pesan user terakhir tetap menunggu; simpan key baru -> otomatis dikirim.
    } else {
      state.ai.messages.push({
        role: 'assistant',
        content: err?.message || 'AI sedang sibuk, coba lagi sebentar.',
        error: true,
      });
    }
  } finally {
    setAiBusy(false);
    renderAiMessages({ focusKey: !!state.ai.keyError });
  }
}

function toggleAi(open = els.aiPanel.hidden) {
  if (open === !els.aiPanel.hidden) return;
  if (open && state.videoOpen) {
    state.videoOpen = false;
    sessionStorage.setItem('kalah:video', '0');
    applyVideoLayout();
  }
  if (open) {
    if (!els.queuePanel.hidden) toggleQueue(false);
    if (!els.chordPanel.hidden) toggleChords(false);
  }
  els.aiPanel.hidden = !open;
  els.aiBtn.setAttribute('aria-pressed', String(open));
  if (open) {
    renderAiMessages({ focusKey: aiNeedsKey() });
    if (!aiNeedsKey()) els.aiInput.focus();
  }
}

function bindTransport() {
  els.playBtn.addEventListener('click', () => {
    if (session.mode === 'guest' || player.mode !== 'youtube' || !player.ytReady) return;
    if (player.playing) player.yt.pauseVideo(); else player.yt.playVideo();
  });

  els.prev.addEventListener('click', playPrev);
  els.next.addEventListener('click', () => playNext({ manual: true }));

  els.shuffleBtn.addEventListener('click', () => {
    if (session.mode === 'guest') return;
    state.shuffle = !state.shuffle;
    localStorage.setItem('kalah:shuffle', state.shuffle ? '1' : '0');
    els.shuffleBtn.setAttribute('aria-pressed', String(state.shuffle));
    toast(state.shuffle ? 'Shuffle aktif' : 'Shuffle mati');
  });

  els.back5.addEventListener('click', () => {
    if (session.mode === 'guest') return;
    const t = liveTime();
    if (t != null) seekTo(t - 5);
  });
  els.fwd5.addEventListener('click', () => {
    if (session.mode === 'guest') return;
    const t = liveTime();
    if (t != null) seekTo(t + 5);
  });

  els.muteBtn.addEventListener('click', () => {
    if (player.mode !== 'youtube' || !player.ytReady) return;
    player.muted = !player.muted;
    if (player.muted) player.yt.mute(); else player.yt.unMute();
    els.muteBtn.textContent = player.muted ? '🔇' : '♫';
  });

  els.volume.addEventListener('input', () => {
    player.volume = Number(els.volume.value);
    if (player.mode === 'youtube' && player.ytReady) {
      player.yt.setVolume(player.volume);
      if (player.volume > 0 && player.muted) {
        player.muted = false;
        player.yt.unMute();
        els.muteBtn.textContent = '♫';
      }
    }
  });

  const seekRatio = (event) => {
    const rect = els.seek.getBoundingClientRect();
    return Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
  };
  const preview = (event) => {
    const ratio = seekRatio(event);
    els.seekFill.style.width = `${ratio * 100}%`;
    els.seekKnob.style.left = `${ratio * 100}%`;
    els.curTime.textContent = fmtTime(ratio * (player.duration || 0));
  };

  els.seek.addEventListener('pointerdown', (event) => {
    if (session.mode === 'guest' || player.mode !== 'youtube') return;
    els.seek.dataset.dragging = 'true';
    els.seek.setPointerCapture(event.pointerId);
    preview(event);
  });
  els.seek.addEventListener('pointermove', (event) => {
    if (els.seek.dataset.dragging === 'true') preview(event);
  });
  els.seek.addEventListener('pointerup', (event) => {
    if (session.mode === 'guest' || player.mode !== 'youtube') return;
    els.seek.dataset.dragging = 'false';
    seekTo(seekRatio(event) * (player.duration || 0));
  });

  els.followBtn.addEventListener('click', () => {
    if (session.mode === 'guest') return;
    if (player.mode === 'youtube') {
      const next = !sync.follow || sync.manualOff;
      sync.manualOff = !next;
      setFollow(next);
      if (next && sync.active >= 0) scrollToActive(sync.active);
      return;
    }
    if (sync.manualStart) {
      sync.manualStart = 0;
      sync.active = -1;
      paintActive(-1);
      setFollow(false);
    } else {
      sync.manualStart = performance.now();
      setFollow(true);
    }
    updateTransportUi();
  });

  els.queueBtn.addEventListener('click', () => toggleQueue());
  els.queueClose.addEventListener('click', () => toggleQueue(false));
  els.chordBtn.addEventListener('click', () => {
    if (!chordEntryFor()) return;
    toggleChords();
  });
  els.chordClose.addEventListener('click', () => toggleChords(false));
  els.chordBody.addEventListener('wheel', pauseFollowTemporarily, { passive: true });
  els.chordBody.addEventListener('touchstart', pauseFollowTemporarily, { passive: true });
  els.aiBtn.addEventListener('click', () => toggleAi());
  els.aiClose.addEventListener('click', () => toggleAi(false));
  els.aiKeyBtn.addEventListener('click', () => clearAiKey());
  els.aiChips.querySelectorAll('button').forEach((b) => {
    b.addEventListener('click', () => sendAi(b.textContent));
  });
  els.aiForm.addEventListener('submit', (e) => {
    e.preventDefault();
    sendAi(els.aiInput.value);
  });
  els.autoplayToggle.addEventListener('change', () => {
    if (session.mode === 'guest') return;
    state.autoplay = els.autoplayToggle.checked;
    localStorage.setItem('kalah:autoplay', state.autoplay ? '1' : '0');
  });
  els.lyricsBtn.addEventListener('click', () => {
    if (state.current) renderLyrics();
  });

  els.videoBtn.addEventListener('click', () => {
    if (session.mode === 'guest') return;
    state.videoOpen = !state.videoOpen;
    sessionStorage.setItem('kalah:video', state.videoOpen ? '1' : '0');
    applyVideoLayout();
  });

  els.offsetDown.addEventListener('click', () => setOffset(-0.25));
  els.offsetUp.addEventListener('click', () => setOffset(0.25));
  els.offsetLabel.addEventListener('click', () => setOffset(-getOffset()));

  els.body.addEventListener('wheel', pauseFollowTemporarily, { passive: true });
  els.body.addEventListener('touchstart', pauseFollowTemporarily, { passive: true });

  if ('ResizeObserver' in window) {
    new ResizeObserver(() => {
      if (sync.follow && sync.active >= 0) scrollToActive(sync.active, false);
    }).observe(els.pane);
  }
}

/* --------------------------------------------------------------- dialog */

function bindSessionUi() {
  const openDialog = () => {
    updateSessionUi();
    els.sessionError.hidden = true;
    els.dialog.showModal();
  };

  const showError = (el, text) => { el.textContent = text; el.hidden = false; };

  async function startHost(errorEl) {
    errorEl.hidden = true;
    try {
      await openSession('host', randomId(5));
      els.dialog.close();
      toast('Sesi dibuat — bagikan kodenya');
    } catch (err) {
      showError(errorEl, `Gagal memulai sesi: ${err.message || err}`);
    }
  }

  async function joinRoom(inputEl, errorEl) {
    const room = inputEl.value.trim().toUpperCase();
    errorEl.hidden = true;
    if (room.length < 4) { showError(errorEl, 'Kode sesi minimal 4 huruf.'); return; }
    try {
      await openSession('guest', room);
      els.dialog.close();
    } catch (err) {
      showError(errorEl, `Gagal gabung: ${err.message || err}`);
    }
  }

  els.sessionBtn.addEventListener('click', openDialog);
  els.homeManageBtn.addEventListener('click', openDialog);
  els.dialogClose.addEventListener('click', () => els.dialog.close());

  els.hostBtn.addEventListener('click', () => startHost(els.sessionError));
  els.homeHostBtn.addEventListener('click', () => startHost(els.homeSessionError));
  els.joinBtn.addEventListener('click', () => joinRoom(els.roomInput, els.sessionError));
  els.homeJoinBtn.addEventListener('click', () => joinRoom(els.homeRoom, els.homeSessionError));
  els.homeRoom.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') joinRoom(els.homeRoom, els.homeSessionError);
  });

  els.copyLinkBtn.addEventListener('click', async () => {
    const url = new URL(location.href);
    url.searchParams.set('room', session.room);
    try {
      await navigator.clipboard.writeText(url.toString());
      els.copyLinkBtn.textContent = 'Tersalin ✓';
      setTimeout(() => { els.copyLinkBtn.textContent = 'Salin link'; }, 1600);
    } catch {
      els.sessionError.textContent = `Salin manual: ${url}`;
      els.sessionError.hidden = false;
    }
  });

  els.endSessionBtn.addEventListener('click', () => { endSession(false); els.dialog.close(); });
  els.leaveSessionBtn.addEventListener('click', () => { endSession(false); els.dialog.close(); });
}

/* ------------------------------------------------------------------ setup */

function bindEvents() {
  let debounce;
  els.search.addEventListener('input', () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      state.query = els.search.value;
      els.clearSearch.hidden = !state.query;
      renderSidebar();
    }, 90);
  });
  els.clearSearch.addEventListener('click', () => {
    els.search.value = '';
    state.query = '';
    els.clearSearch.hidden = true;
    renderSidebar();
    els.search.focus();
  });
  els.brandBtn.addEventListener('click', showHome);
  els.menuBtn.addEventListener('click', toggleSidebar);
  els.scrim.addEventListener('click', closeNav);
  els.backBtn.addEventListener('click', () => {
    if (state.current) openBand(state.current.band.slug, { albumTitle: state.current.album.title });
  });
  els.fontUp.addEventListener('click', () => { state.fontScale += 0.08; applyFontScale(); });
  els.fontDown.addEventListener('click', () => { state.fontScale -= 0.08; applyFontScale(); });

  document.addEventListener('keydown', (e) => {
    const typing = /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName || '');
    if (e.key === '/' && !typing) { e.preventDefault(); els.search.focus(); return; }
    if (e.key === 'Escape') {
      if (!els.aiPanel.hidden) toggleAi(false);
      else if (typing) els.search.blur();
      else if (!els.chordPanel.hidden) toggleChords(false);
      else if (!els.queuePanel.hidden) toggleQueue(false);
      else closeNav();
      return;
    }
    if (typing || !state.current) return;
    if (e.key === 'ArrowLeft') playPrev();
    if (e.key === 'ArrowRight') playNext({ manual: true });
    if (e.key === ' ' && state.view === 'lyrics') {
      e.preventDefault();
      if (session.mode === 'guest' || player.mode !== 'youtube' || !player.ytReady) return;
      if (player.playing) player.yt.pauseVideo(); else player.yt.playVideo();
    }
    if (e.key === 't' || e.key === 'T') {
      state.showTs = !state.showTs;
      els.body.classList.toggle('show-ts', state.showTs);
    }
  });

  bindTransport();
  bindSessionUi();
}

async function init() {
  bindEvents();
  applyFontScale();
  document.body.classList.toggle('sidebar-collapsed', localStorage.getItem(SIDEBAR_KEY) === '0');
  updateSidebarToggleUi();
  window.addEventListener('resize', () => { updateSidebarToggleUi(); applyVideoLayout(); }, { passive: true });
  sync.raf = requestAnimationFrame(loop);
  loadChords();
  try {
    await loadCatalog();
  } catch (err) {
    els.bandList.innerHTML = `<p class="muted">Gagal memuat data/catalog.json (${err.message}). Jalankan lewat server lokal: <code>python -m http.server</code>.</p>`;
    return;
  }
  renderSidebar();
  renderHome();
  updateSessionUi();
  loadMedia();

  const room = new URL(location.href).searchParams.get('room')?.toUpperCase();
  if (room) {
    els.roomInput.value = room;
    let role = 'guest';
    try { if (sessionStorage.getItem('kalah:host') === room) role = 'host'; } catch { /* ignore */ }
    try {
      await openSession(role, room);
      els.dialog.close();
    } catch { /* biarkan manual */ }
  }
  announceTab('tab-open');
}

init();