# KALAHANIFY 🎤

Satu device keluarin suara, device lain ikut lirik & nimbrung antrean. Tanpa login, tanpa backend.

Band: **Colorcode**, **Eleventwelfth**, **Beijing Connection**, **Enjoy Drink**.

## Fitur

- **Home**: klik logo KALAHANIFY → daftar band (foto square) + panel kode sesi "Add friend to listen" di paling atas.
- **Sidebar per band**: foto band square + nama. Klik band → dropdown album; klik album → halaman band (foto besar + album) dengan dropdown lagu. Sidebar bisa ditutup/dibuka (tombol ☰, tersimpan di localStorage).
- **Dinamis**: backdrop blur foto band aktif + gradient bergerak, judul tab mengikuti lagu (`▶ Judul · Band`).
- **Lirik gaya Spotify**: baris aktif glow + animasi gelombang per kata, auto-scroll center, fade atas/bawah, background aurora.
- **Video on/off**: tombol *Tampilkan/Sembunyikan video* (YouTube). Saat tampil, video & lirik berdampingan (flex). Saat disembunyikan, lirik center penuh dan lebih besar.
- **Transport sticky di bawah**: judul lagu + nama band di atas bar, shuffle, prev/next, play/pause, **−5s/+5s**, seek bar, volume, antrean, follow lirik.
- **Antrean**: panel kanan yang mendorong lirik menyempit (bukan overlay). Membuka antrean otomatis menutup video. Device utama bisa lompat/hapus lagu, semua device bisa menambah (`+` di lagu atau klik lagu dari pendengar). Kalau antrean habis saat skip/track selesai, device utama otomatis memutar lagu acak dari katalog.
- **Chord**: tombol Chord di transport aktif kalau track punya chord sheet; kalau tidak ada, tombolnya berwarna merah (disabled). Panel chord ikut menyorot baris lirik yang sedang aktif, chip menampilkan chord terakhir yang berlaku. Data dari Ultimate Guitar (`data/chords.json`).
- **AI**: tombol AI membuka asisten chat dengan konteks lagu aktif + lirik + katalog. Butuh API key Gemini **gratis** (tombol setup di panel; key disimpan hanya di localStorage browser). Prompt cepat: arti lagu, rekomendasi sesi, terjemahan lirik, lagu yang ada chord-nya. Track yang disebut AI jadi chip aksi: host bisa langsung memutar, pendengar hanya menambah ke antrean.
- **Offset lirik**: tombol `− offset +` di header buat menggeser timing per lagu (tersimpan di localStorage). Berguna kalau LRCLIB beda versi dengan video.
- **Autoplay & shuffle** di panel antrean/transport.
- **Sesi lintas-device** lewat MQTT publik. Device utama mengatur play/skip/seek; pendengar hanya bisa menambah lagu ke antrean. Saat join, lirik device utama langsung tampil dan mengikuti.
- **Satu tab audio**: buka tab KALAHANIFY lain → audio tab sebelumnya otomatis pause (BroadcastChannel), jadi tidak ada lagu dobel.
- Pencarian lagu, ukuran huruf (`A+`/`A−`), toggle timestamp (`T`).
- Keyboard: `/` cari, `Space` play/pause, `←/→` lagu, `Esc` keluar.

## Cara menjalankan

```bash
cd D:/KULIAH/lyrics-app
python -m http.server 8123
# buka http://localhost:8123
```

## Aturan sesi

1. Device yang mengeluarkan suara: **Sesi → Jadi device utama**. Bagikan kode/link.
2. Device lain buka link (`?room=KODE`) → mode pendengar: lirik + sorot baris mengikuti, transport dikunci, tapi tetap bisa menambah lagu.
3. Hanya device utama yang bisa play/pause/skip/seek/shuffle. Pendengar yang klik lagu akan mengirimkannya ke antrean device utama.
4. **Akhiri sesi** mengembalikan semua device ke mode normal.

Sinkronisasi memakai `wss://broker.emqx.io:8084/mqtt` (gratis, tanpa akun). Kode sesi = topik; jangan dipakai untuk hal sensitif. Device utama broadcast posisi tiap ~1,5 detik.

Batasan: embed Bandcamp tidak punya API waktu, jadi track Bandcamp di device utama memakai tombol **Ikuti dari awal**. Embed YouTube dikendalikan IFrame API sehingga sorot baris presisi (offset bisa disetel manual).

## Deploy gratis

Tanpa build; upload folder ini apa adanya (termasuk `assets/` dan `data/`).

- **Netlify Drop** — `app.netlify.com/drop`, drag folder `lyrics-app`.
- **Cloudflare Pages** — *Direct upload*, upload folder yang sama.
- **GitHub Pages** — push repo → Settings → Pages → deploy dari branch root.
- **Vercel** — import repo di vercel.com/new → framework *Other* → build command kosong → output directory `.` → Deploy (`vercel.json` sudah disetel).

Sesi tetap jalan tanpa server sendiri. AI memakai Google Gemini; buat API key gratis di https://aistudio.google.com/app/apikey lalu tempel di panel AI (disimpan di localStorage). Lirik yang sedang tampil dikirim ke layanan AI saat kamu bertanya.

## Sumber data

- **Metadata**: riset rilis resmi (Bandcamp, Spotify/Apple Music, MusicBrainz, Deezer, Discogs) — `data/research/*.json`.
- **Lirik**: [LRCLIB](https://lrclib.net) on-demand, cache localStorage.
- **Chord**: Ultimate Guitar (halaman publik) via `tools/resolve-chords.mjs`; hanya 5 dari 114 track punya chord sheet, sisanya tombol Chord merah/disabled.
- **Audio**: embed resmi YouTube (111 dari 114 track unik) + Bandcamp (3 track). Pemetaan `data/media.json`; tidak ada file audio di repo.
- **Foto band**: artwork artist Spotify (disimpan di `assets/bands/`).
- **Chord**: 5/114 track (COLORCODE Sway/Merra, eleventwelfth bookstore, Enjoy Drink Rachel ×2) — coverage lengkap dari yang tersedia publik.
- **Icon**: `assets/icon.png`.

### Cakupan audio

| Band | Track | Ada audio |
|---|---|---|
| COLORCODE | 24 | 24 |
| eleventwelfth | 82 | 82 |
| Beijing Connection | 18 | 18 |
| Enjoy Drink | 21 | 21 |
| **Total** | **145** | **145** |

## Struktur

```
lyrics-app/
├── index.html
├── styles.css
├── app.js              # band UI, lirik sinkron, player, antrean, sesi MQTT
├── ai.js               # adaptor AI (Google Gemini) + pencocokan lagu katalog
├── assets/
│   ├── icon.png, favicon.png
│   └── bands/*.jpg
├── data/
│   ├── catalog.json
│   ├── media.json
│   ├── chords.json
│   └── research/
└── tools/
    ├── build-catalog.mjs
    ├── lrclib-extras.mjs
    ├── resolve-youtube.mjs
    ├── resolve-bandcamp.mjs
    └── resolve-chords.mjs
```

## Regenerate data

```bash
node tools/lrclib-extras.mjs
node tools/build-catalog.mjs
node tools/resolve-youtube.mjs   # cache: tools/.youtube-cache.json
node tools/resolve-bandcamp.mjs
node tools/resolve-chords.mjs   # Ultimate Guitar -> data/chords.json (cache tools/.ug-cache.json)
```
