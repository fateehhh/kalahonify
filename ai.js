/**
 * ai.js — transport Gemini + catalog matching untuk fitur "Tanya AI" di KALAHANIFY.
 *
 * Transport: POST https://generativelanguage.googleapis.com/v1beta/models/
 * <model>:generateContent?key=<API key pengguna>. Model pertama
 * 'gemini-2.5-flash'; kalau Gemini menjawab 404 "model tidak ditemukan",
 * dicoba 'gemini-2.0-flash'. Key disimpan pemanggil (mis. localStorage) dan
 * dikirim ke Google langsung dari browser; modul ini tidak menyimpan apa pun.
 *
 * Tidak ada akses DOM / localStorage / import dari app.js: modul ini murni
 * fungsi sehingga bisa dipakai di browser maupun diuji dari Node.
 */

export const MODEL = 'gemini-2.5-flash';

// Model pertama yang dicoba, lalu cadangan kalau Gemini menjawab 404
// "model tidak ditemukan" (model pensiun/diganti nama).
const MODEL_CHAIN = [MODEL, 'gemini-2.0-flash'];
const API_ROOT = 'https://generativelanguage.googleapis.com/v1beta/models';

function endpointFor(model) {
  return `${API_ROOT}/${model}:generateContent`;
}

const HISTORY_LIMIT = 10;
const MAX_TOKENS = 600;
const TEMPERATURE = 0.7;
const TIMEOUT_MS = 30_000;
const DETAIL_LIMIT = 300;

const KEY_REQUIRED_MESSAGE = 'API key Gemini belum diisi.';
const INVALID_KEY_MESSAGE = 'API key Gemini tidak valid.';
const RATE_LIMIT_MESSAGE = 'Kuota AI habis sebentar. Coba lagi.';
const BUSY_MESSAGE = 'AI sedang sibuk, coba lagi sebentar.';
const EMPTY_MESSAGE = 'AI tidak mengirim teks jawaban.';
const TIMEOUT_MESSAGE = `Permintaan AI melebihi ${TIMEOUT_MS / 1000} detik.`;

const MAX_CATALOG_MATCHES = 6;
const MIN_TITLE_LENGTH = 2;
const LYRICS_WINDOW_LIMIT = 40;
const LINE_CLIP = 160;
const RECOMMEND_FORMAT = '- Band — Title';

/* ------------------------------------------------------------------ *
 * askAI
 * ------------------------------------------------------------------ */

/**
 * @param {{
 *   messages?: Array<{role:string,content:string}>,
 *   context?: object,
 *   apiKey?: string,
 *   signal?: AbortSignal,
 * }} [opts]
 * @returns {Promise<{ text: string, model: string }>}
 */
export async function askAI({ messages, context, apiKey, signal } = {}) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key) throw errorWithCode(KEY_REQUIRED_MESSAGE, 'AI_KEY_REQUIRED');

  const body = {
    systemInstruction: { parts: [{ text: buildSystemPrompt(context) }] },
    contents: normalizeHistory(messages).map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    })),
    generationConfig: { temperature: TEMPERATURE, maxOutputTokens: MAX_TOKENS },
  };

  const payload = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };

  let lastError;
  for (const model of MODEL_CHAIN) {
    try {
      const { data } = await requestJson(`${endpointFor(model)}?key=${encodeURIComponent(key)}`, payload, signal);
      const text = extractText(data);
      if (!text) throw new Error(EMPTY_MESSAGE);
      return { text, model };
    } catch (err) {
      // Batal oleh pemanggil: jangan lanjut ke model cadangan.
      if (isAbortError(err)) throw err;
      lastError = err;
      // Hanya 404 "model tidak ditemukan" yang boleh pindah model.
      if (!isModelNotFound(err)) throw err;
    }
  }
  throw lastError;
}

/** 404 karena model pensiun/dihapus (bukan 404 lain). */
function isModelNotFound(err) {
  if (!err || err.status !== 404) return false;
  return /model|not[_ ]?found/i.test(String(err.detail || ''));
}

/** Ambil teks jawaban dari respons generateContent. */
function extractText(data) {
  const parts = data?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';
  return parts
    .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
    .join('')
    .trim();
}

/**
 * fetch + parse JSON, dengan batas waktu 30 detik dan mengikuti signal
 * pemanggil. Semua kegagalan diterjemahkan ke error berkode (lihat
 * `mappedHttpError`). AbortError dari pemanggil diteruskan apa adanya.
 */
async function requestJson(url, init, signal) {
  return readResponse(await fetchWithTimeout(url, init, signal));
}

async function fetchWithTimeout(url, init, signal) {
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort(signal.reason);
  if (signal) {
    if (signal.aborted) throw makeAbortError(signal.reason);
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  // Jaring pengaman: kalau fetch mengabaikan signal, abort pemanggil tetap
  // menolak permintaan ini.
  let rejectAbort;
  const aborted = new Promise((_, reject) => {
    rejectAbort = reject;
  });
  aborted.catch(() => {});
  const onAbortReject = () => rejectAbort(makeAbortError(signal?.reason));
  if (signal) signal.addEventListener('abort', onAbortReject, { once: true });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('timeout'));
  }, TIMEOUT_MS);

  try {
    return await Promise.race([fetch(url, { ...init, signal: controller.signal }), aborted]);
  } catch (err) {
    // Batal oleh pemanggil: teruskan AbortError apa adanya.
    if (signal?.aborted) throw isAbortError(err) ? err : makeAbortError(signal.reason, err);
    if (timedOut) throw mappedError('AI_FAILED', TIMEOUT_MESSAGE, { cause: err });
    if (isAbortError(err)) throw err;
    throw mappedError('AI_FAILED', BUSY_MESSAGE, { cause: err });
  } finally {
    clearTimeout(timer);
    if (signal) {
      signal.removeEventListener('abort', onExternalAbort);
      signal.removeEventListener('abort', onAbortReject);
    }
  }
}

async function readResponse(res) {
  if (!res.ok) {
    const detail = await readErrorDetail(res);
    throw mappedHttpError(res.status, detail);
  }

  try {
    return { data: await res.json() };
  } catch (err) {
    throw mappedError('AI_FAILED', BUSY_MESSAGE, { cause: err });
  }
}

/**
 * Terjemahkan status HTTP Gemini jadi error berkode:
 * 400/403 + pesan soal API key -> AI_INVALID_KEY, 429 -> AI_RATE_LIMIT,
 * sisanya -> AI_FAILED. Badan respons asli disimpan di `err.detail`.
 */
function mappedHttpError(status, detail) {
  if ((status === 400 || status === 403) && looksLikeKeyProblem(detail)) {
    return mappedError('AI_INVALID_KEY', INVALID_KEY_MESSAGE, { status, detail });
  }
  if (status === 429) {
    return mappedError('AI_RATE_LIMIT', RATE_LIMIT_MESSAGE, { status, detail });
  }
  return mappedError('AI_FAILED', BUSY_MESSAGE, { status, detail });
}

function looksLikeKeyProblem(detail) {
  return /api[\s_-]*key|api_key_invalid|invalid credential|invalid authentication/i.test(String(detail || ''));
}

function mappedError(code, message, { status, detail, cause } = {}) {
  const err = errorWithCode(message, code);
  if (status !== undefined) err.status = status;
  if (detail) err.detail = detail;
  if (cause !== undefined) err.cause = cause;
  return err;
}

function errorWithCode(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * Ambil ringkasan error dari badan respons gagal (kalau ada) untuk debugging:
 * `message`, alasan dari `error.details[].reason`, dan `error.status`.
 */
async function readErrorDetail(res) {
  try {
    const text = await res.text();
    if (!text) return '';
    try {
      const data = JSON.parse(text);
      const apiError = data?.error && typeof data.error === 'object' ? data.error : null;
      const message = apiError?.message || data?.message || (typeof data?.error === 'string' ? data.error : '');
      const reasons = Array.isArray(apiError?.details)
        ? apiError.details.map((d) => (d && typeof d.reason === 'string' ? d.reason : '')).filter(Boolean).join(' ')
        : '';
      const summary = [message, reasons, apiError?.status]
        .filter((part) => typeof part === 'string' && part)
        .join(' | ');
      return clip(summary || text, DETAIL_LIMIT);
    } catch {
      return clip(text, DETAIL_LIMIT);
    }
  } catch {
    return '';
  }
}

function normalizeHistory(messages) {
  if (!Array.isArray(messages)) return [];
  return messages
    .filter((m) => m && typeof m.content === 'string' && (m.role === 'user' || m.role === 'assistant'))
    .map((m) => ({ role: m.role, content: m.content.trim() }))
    .filter((m) => m.content.length > 0)
    .slice(-HISTORY_LIMIT);
}

function isAbortError(err) {
  return Boolean(err) && err.name === 'AbortError';
}

/** Bikin AbortError; kalau `reason`/`cause` sudah AbortError, pakai apa adanya. */
function makeAbortError(reason, cause) {
  if (isAbortError(reason)) return reason;
  if (isAbortError(cause)) return cause;
  const err = new Error(
    reason instanceof Error && reason.message ? reason.message : 'Permintaan AI dibatalkan.',
  );
  err.name = 'AbortError';
  if (reason !== undefined) err.cause = reason;
  return err;
}

/* ------------------------------------------------------------------ *
 * System prompt
 * ------------------------------------------------------------------ */

const SYSTEM_RULES = [
  'Kamu adalah asisten musik berbahasa Indonesia untuk KALAHANIFY, aplikasi lirik dan dengar bareng untuk band-band Indonesia.',
  'Aturan jawaban:',
  '1. Jawab ringkas (maksimal 120 kata), ramah, dan santai.',
  '2. Jangan pakai tabel markdown. Boleh pakai daftar sederhana dengan awalan "- ".',
  '3. Rekomendasikan HANYA lagu yang ada di katalog pada KONTEKS, dan tulis rekomendasi dengan format: ' + RECOMMEND_FORMAT,
  '4. Kalau lirik tersedia di KONTEKS, pakai itu untuk menjelaskan makna atau terjemahan. Jangan pernah mengarang lirik.',
  '5. Kalau pengguna minta memutar atau menambah lagu, sebutkan judul yang benar-benar ada di katalog.',
  '6. Kalau pertanyaan di luar topik musik, arahkan kembali dengan sopan ke musik dan katalog.',
].join('\n');

function buildSystemPrompt(context) {
  const c = context && typeof context === 'object' ? context : {};
  const lines = [`Peran pengguna: ${formatRole(c.role)}`];

  const track = c.track && typeof c.track === 'object' ? c.track : null;
  if (track && (track.band || track.title)) {
    const album = typeof track.album === 'string' && track.album.trim() ? ` (album: ${clip(track.album.trim(), 80)})` : '';
    lines.push(`Lagu yang sedang diputar: ${formatTrack(track)}${album}`);
  } else {
    lines.push('Lagu yang sedang diputar: tidak ada');
  }

  const activeLine = typeof c.activeLine === 'string' ? c.activeLine.trim() : '';
  lines.push(`Baris lirik aktif: ${activeLine ? `"${clip(activeLine, LINE_CLIP)}"` : 'tidak ada'}`);

  const lyrics = asStringArray(c.lyrics).slice(0, LYRICS_WINDOW_LIMIT).map((l) => clip(l, LINE_CLIP));
  lines.push(
    lyrics.length
      ? `Potongan lirik di sekitar baris aktif (${lyrics.length} baris):\n${lyrics.map((l) => `| ${l}`).join('\n')}`
      : 'Potongan lirik: tidak tersedia',
  );

  lines.push(`Chord tersedia untuk lagu aktif: ${c.hasChords ? 'ya' : 'tidak'}`);

  const queue = asStringArray(c.queueNext).slice(0, 10);
  lines.push(`Antrean berikutnya: ${queue.length ? queue.join(' | ') : 'kosong'}`);

  const catalog = normalizeCatalog(c.catalog);
  if (catalog.length) {
    lines.push(`Katalog lagu yang boleh direkomendasikan (${catalog.length} lagu, format "BAND: judul"):\n${formatCatalogBlock(catalog)}`);
  } else {
    lines.push('Katalog lagu: tidak tersedia, jadi jangan menyebut judul lagu tertentu.');
  }

  return `${SYSTEM_RULES}\n\nKONTEKS:\n${lines.join('\n')}`;
}

function formatRole(role) {
  if (role === 'host') return 'host (memutar audio untuk semua orang)';
  if (role === 'guest') return 'guest (melihat lirik dan bisa menambah lagu ke antrean)';
  return 'belum diketahui';
}

function formatTrack(track) {
  const band = track && typeof track.band === 'string' ? track.band.trim() : '';
  const title = track && typeof track.title === 'string' ? track.title.trim() : '';
  if (band && title) return `${band} — ${title}`;
  return band || title || 'tidak diketahui';
}

function normalizeCatalog(catalog) {
  if (!Array.isArray(catalog)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of catalog) {
    if (!entry) continue;
    const band = typeof entry.band === 'string' ? entry.band.trim() : '';
    const title = typeof entry.title === 'string' ? entry.title.trim() : '';
    if (!band || !title) continue;
    const key = `${normalizeText(band)}||${normalizeText(title)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ band, title });
  }
  return out;
}

/** Format katalog jadi blok ringkas: "BAND: judul; judul" per band. */
function formatCatalogBlock(catalog) {
  const byBand = new Map();
  for (const { band, title } of catalog) {
    if (!byBand.has(band)) byBand.set(band, []);
    byBand.get(band).push(title);
  }
  return [...byBand].map(([band, titles]) => `${band}: ${titles.join('; ')}`).join('\n');
}

function asStringArray(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim());
}

function clip(text, max) {
  const s = String(text);
  return s.length <= max ? s : `${s.slice(0, max - 1)}...`;
}

/* ------------------------------------------------------------------ *
 * findCatalogTracks
 * ------------------------------------------------------------------ */

/**
 * Cari lagu katalog yang disebut di dalam sebuah teks (mis. jawaban AI).
 * Cocok lewat judul lagu dan/atau nama band, toleran huruf besar/kecil, aksen,
 * dan tanda baca. Judul yang cocok lebih panjang diprioritaskan, dan judul
 * pendek yang cuma muncul sebagai bagian dari kata lain tidak dihitung.
 *
 * @param {string} text
 * @param {Array<{band:string,title:string}>} catalog
 * @returns {Array<{band:string,title:string}>} maksimal 6 entri unik; entri
 *   adalah objek asli dari `catalog` (jadi mis. bisa dicari ulang dengan
 *   referensi/`indexOf`, atau tetap punya kolom tambahan seperti album).
 */
export function findCatalogTracks(text, catalog) {
  const haystack = normalizeText(text);
  if (!haystack || !Array.isArray(catalog)) return [];

  const padded = ` ${haystack} `;
  const titleMatches = [];
  const bandMatches = [];
  const seen = new Set();

  catalog.forEach((entry, index) => {
    if (!entry) return;
    const band = typeof entry.band === 'string' ? entry.band.trim() : '';
    const title = typeof entry.title === 'string' ? entry.title.trim() : '';
    if (!band && !title) return;

    const normBand = normalizeText(band);
    const normTitle = normalizeText(title);

    // Katalog memuat beberapa entri yang sama setelah dinormalisasi
    // (mis. "Hollow" vs "hollow", atau "(Stay Here) For a While" vs
    // "(stay here) for a while"); cukup ambil penulisan pertama di katalog.
    const key = `${normBand}||${normTitle}`;
    if (seen.has(key)) return;

    const bandHit = normBand ? padded.includes(` ${normBand} `) : false;

    if (normTitle.length >= MIN_TITLE_LENGTH) {
      const at = padded.indexOf(` ${normTitle} `);
      if (at !== -1) {
        seen.add(key);
        titleMatches.push({
          entry,
          start: at,
          end: at + normTitle.length + 1,
          length: normTitle.length,
          words: normTitle.split(' ').length,
          bandHit,
          index,
        });
        return;
      }
    }

    if (bandHit) {
      seen.add(key);
      bandMatches.push({ entry, index });
    }
  });

  titleMatches.sort(
    (a, b) =>
      b.length - a.length ||
      b.words - a.words ||
      Number(b.bandHit) - Number(a.bandHit) ||
      a.index - b.index,
  );

  // Buang judul pendek yang cuma tersarang di dalam judul lain yang lebih
  // panjang yang juga disebut di teks yang sama.
  const kept = [];
  for (const match of titleMatches) {
    const swallowed = kept.some(
      (k) => k.start <= match.start && match.end <= k.end && k.length > match.length,
    );
    if (!swallowed) kept.push(match);
  }

  const results = kept.slice(0, MAX_CATALOG_MATCHES).map((m) => m.entry);

  // Kalau tidak ada satu pun judul lagu yang disebut, sebutan nama band saja
  // tetap dianggap cocok (tapi tidak pernah menutupi hasil judul yang eksplisit).
  if (results.length === 0) {
    bandMatches.sort((a, b) => a.index - b.index);
    for (const match of bandMatches) {
      if (results.length >= MAX_CATALOG_MATCHES) break;
      results.push(match.entry);
    }
  }

  return results;
}

function normalizeText(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}
