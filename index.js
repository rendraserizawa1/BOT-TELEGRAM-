'use strict';

// ════════════════════════════════════════════════════════════════
//   🤖 BOT TELEGRAM TOKO PERABOT v4.0 - FULL REFACTORED
//   Fitur: Cari, AI Chat, Voice, Scan Foto, SO Multi-User, BA, Laporan
// ════════════════════════════════════════════════════════════════

// override:true => .env SELALU menang atas env Windows yang mungkin basi
// (pernah kejadian: GITHUB_TOKEN lama di env User menimpa token baru di .env)
require('dotenv').config({ override: true });
const _fsGuard = require('fs');
const _pathGuard = require('path');

// ════════════════════════════════════════════════════════════════
//   GUARD SINGLE-INSTANCE (sinkron, sebelum I/O berat)
//   Dua lapis:
//   1) lock file sinkron  -> proses kedua berhenti SEKETIKA, sebelum load
//      Excel/GitHub/iPos (host ini RAM-nya kecil; duplikasi I/O startup
//      membuat pagefile thrash).
//   2) cek port dashboard -> sumber kebenaran terakhir (lihat bawah).
//   Tujuan: tidak pernah ada dua poller getUpdates dengan token sama (409).
// ════════════════════════════════════════════════════════════════
const _lockMod = require('./bot-instance-lock');
const _INSTANCE_PORT = _lockMod.PORT_DEFAULT;

// ── PENJAGA JUMLAH REPLIKA ────────────────────────────────────────────
// Kunci single-instance di bawah memakai `wmic` + `netstat -ano` (khusus
// Windows). Di Linux keduanya gagal -> lock selalu boleh diambil. Karena itu
// di container dipakai kunci FILE eksklusif di dalam volume (open 'wx' =
// O_CREAT|O_EXCL, atomik di POSIX). Dua replika = dua poller getUpdates
// dengan token sama = Telegram 409 Conflict = pesan & tombol pengguna hilang.
// Lihat boot/replika-guard.js.
let _kunciReplika = null;
try {
  const _rg = require('./boot/replika-guard');
  const _repl = _rg.pastikanSatuReplika();
  if (!_repl.ok) {
    console.error('🛑 ' + _repl.alasan);
    process.exit(3);
  }
  _kunciReplika = _repl.fileKunci || null;
  if (_kunciReplika) {
    // Lepas kunci saat keluar normal, supaya redeploy berikutnya tidak
    // menemukan kunci basi (walau kunci basi tetap bisa diambil alih).
    process.on('exit', () => { try { _rg.lepasKunciReplika({ fileKunci: _kunciReplika }); } catch (_) {} });
  }
} catch (e) {
  // Modul gagal dimuat: jangan matikan bot karena ini.
  console.error('[REPLIKA] pemeriksaan gagal dimuat: ' + e.message);
}

// ════════════════════════════════════════════════════════════════
//   BUG NYATA (2026-11-14): BOT DIAM TOTAL GARA-GARA LOCK BASI
//   Lock menyimpan PID mentah dan dipakai process.kill(pid,0) untuk
//   menebak hidup/mati. Di Windows PID cepat didaur ulang: setelah bot
//   mati, PID 8928 dipakai ulang oleh SecurityHealthService.exe milik
//   user lain -> EPERM -> dianggap HIDUP -> SETIAP instance baru
//   langsung process.exit(2). Wrapper berhenti dan watchdog me-restart
//   sia-sia tiap ~3 menit: nol poller getUpdates, port 3001 tidak
//   pernah listen, bot tidak membalas chat sama sekali.
//   Perbaikan ada di bot-instance-lock.js (verifikasi identitas proses,
//   bukan PID mentah) dan diuji oleh boot/test-instance-lock.js.
// ════════════════════════════════════════════════════════════════
if (!_lockMod.acquire({
  port: _INSTANCE_PORT,
  log: (m) => { try { console.error(m); } catch (e) {} }
})) process.exit(2);
process.on('exit', () => _lockMod.release());
for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) {
  try { process.on(sig, () => { _lockMod.release(); process.exit(0); }); } catch (e) {}
}

// Lapis kedua TIDAK memakai probe port: percobaan bind port oleh probe
// berbalapan dengan express.listen pada tick yang sama dan memicu
// EADDRINUSE palsu (pernah membuat bot gagal start). Kunci kepemilikan
// port ditangani langsung oleh handler EADDRINUSE pada server express,
// dan poller dijaga oleh flag webServerListening.

const TelegramBot = require('node-telegram-bot-api');
const axios = require('axios');
const FormData = require('form-data');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const botDb = require('./bot-db');
const xlsx = require('xlsx');
const ExcelJS = require('exceljs');
const express = require('express');
const session = require('express-session');
const iposBridge = require('./ipos-bridge');
const excelParse = require('./excel-parse');
// Instans NK (Nasional Kitchen / INPRES) — null kalau IPOS_NK_URL kosong di .env
const iposNk = iposBridge.nk;
// Instans KEFA (Perabot Mamaku Kefamenanu) — null kalau IPOS_KEFA_URL kosong di .env
const iposKefa = iposBridge.kefa;

// PENERIMA DORONGAN iPos.
// Arah "tarik" (Railway menghubungi iPos di PC) sudah dicoba lewat Cloudflare
// tunnel dan Tailscale, keduanya gagal karena PC tidak bisa dijangkau dari luar
// (CGNAT). Arah "dorong" terbukti: PC -> Railway 780 KB dalam 0,81 detik.
//
// Modul gudang adalah INSTANS TUNGGAL yang dipakai bersama oleh HTTP (tulis)
// dan ipos-bridge (baca). Kalau masing-masing punya instans sendiri, data
// masuk tetapi bot tetap melihat kosong.
//
// Bila PUSH_TOKEN kosong, endpoint MENOLAK SEMUA (503) dan bridge tetap
// menarik dari iPos — perilaku lokal tidak berubah.
const pushGudang = require('./boot/push-gudang');

// ════════════════════════════════════════════════════════════════
//   1. KONFIGURASI
// ════════════════════════════════════════════════════════════════

// Folder kerja bisa diarahkan ke volume (Railway: /data). Bila env tidak
// diisi, nilainya PERSIS sama seperti sebelumnya (di samping index.js),
// sehingga menjalankan kode ini di PC tidak mengubah perilaku apa pun.
const STORAGE_DIR = process.env.STORAGE_DIR || path.join(__dirname, 'storage');
const LOGS_DIR = process.env.LOGS_DIR || path.join(__dirname, 'logs');
const HARGA_DIR = process.env.HARGA_DIR || path.join(__dirname, 'harga_toko');

const CONFIG = {
  appName: 'Bot Telegram Toko Perabot v4.0',
  botToken: process.env.BOT_TOKEN,
  adminId: parseInt(process.env.ADMIN_ID || '0'),
  
  geminiKey: process.env.GEMINI_KEY || '',
  geminiKey2: process.env.GEMINI_KEY2 || '',
  geminiKey3: process.env.GEMINI_KEY3 || '',
  groqKey: process.env.GROQ_API_KEY || '',
  openrouterKey: process.env.OPENROUTER_API_KEY || '',
  
  dashboardUser: process.env.DASHBOARD_USER || 'admin',
  dashboardPass: process.env.DASHBOARD_PASS || 'admin123',
  sessionSecret: process.env.SESSION_SECRET || 'bot-telegram-secret-key',
  botUsername: process.env.BOT_USERNAME || 'Aivirtual_Robot',
  
    paths: {
    storage: STORAGE_DIR,
    members: path.join(STORAGE_DIR, 'members.json'),
    kontak: path.join(STORAGE_DIR, 'kontak.json'),
    sesi: path.join(STORAGE_DIR, 'sesi.json'),
    disapa: path.join(STORAGE_DIR, 'disapa.json'),
    pending: path.join(STORAGE_DIR, 'pending.json'),
    stockopname: path.join(STORAGE_DIR, 'stockopname.json'),
    beritaacara: path.join(STORAGE_DIR, 'berita_acara.json'),
    soShared: path.join(STORAGE_DIR, 'so_shared.json'),
    roleLaporan: path.join(STORAGE_DIR, 'role_laporan.json'),
    excelFolder: HARGA_DIR,
    excelPerToko: {
      nk: path.join(HARGA_DIR, 'nk.xlsx'),
      tdm: path.join(HARGA_DIR, 'tdm.xlsx'),
      oesapa: path.join(HARGA_DIR, 'oesapa.xlsx'),
      kefa: path.join(HARGA_DIR, 'kefa.xlsx'),
      cp: path.join(HARGA_DIR, 'cp.xlsx'),
    },
    logs: path.join(LOGS_DIR, 'error.log'),
    // BACKUP-DATA-TERAKHIR: snapshot laporan + harga per toko (dipakai saat
    // API/DB toko mati — tampil dengan stempel waktu, TIDAK menimpa data fresh).
    backupLaporan: path.join(STORAGE_DIR, 'backup_laporan.json'),
    backupHarga: path.join(STORAGE_DIR, 'backup_harga.json'),
  },
  
  maxMember: parseInt(process.env.MAX_MEMBER || '50'),
  maxHasilCari: 20,
  sesiTimeoutMenit: 30,
  webPort: process.env.PORT || 3000,
  notaTokoFolder: {
    // Tujuan UTAMA simpan nota: share jaringan ADMIN_DIMAS.
    // Bila share tidak terjangkau (mis. bot berjalan di container Railway),
    // nota disimpan ke storage/nota-gagal dan admin diberi tahu — lihat
    // boot/nota-simpan.js. Tidak ada nota yang hilang tanpa jejak.
    //
    // BUG PRA-ADA (ditemukan 2026-11-14): path ELT lama menunjuk
    // `\\100.125.99.99\TOKO NASIONAL KITCHEN\...` padahal share itu TIDAK ADA
    // di server (share yang ada: E, Intel, Users). Akibatnya setiap simpan
    // nota NK selalu gagal. Folder sebenarnya ada DI DALAM share E.
    // Dibuktikan: `net view \\100.125.99.99` -> E/Intel/Users;
    // Test-Path '\\100.125.99.99\E\TOKO NASIONAL KITCHEN\Nota Toko Nasional Kitchen' -> True.
    ELT: { base: '\\\\100.125.99.99\\E\\TOKO NASIONAL KITCHEN\\Nota Toko Nasional Kitchen', formatBulan: 'Nota bulan {bulan} {tahun}' },
    KEF: { base: '\\\\100.125.99.99\\E\\Nota Toko Perabot Mamaku Kefamenanu', formatBulan: '{BULAN} {tahun}' },
  },
};

if (!CONFIG.botToken) {
  console.error('\n❌ ERROR: BOT_TOKEN tidak ada!\n');
  process.exit(1);
}

if (!CONFIG.geminiKey) {
  console.warn('⚠️ WARNING: GEMINI_KEY belum diisi, AI scan tidak optimal');
}

// Buat folder yang dibutuhkan
[CONFIG.paths.storage, path.dirname(CONFIG.paths.logs), CONFIG.paths.excelFolder].forEach(dir => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

// ── PEMERIKSAAN VOLUME ────────────────────────────────────────────────
// Di Railway, kalau volume /data lupa dipasang, bot tetap jalan dan menulis
// ke disk container. Semua data hilang saat redeploy tanpa error apa pun.
// Modul ini membuat kondisi itu KELIHATAN. Tidak mematikan bot (chat tetap
// dilayani) tetapi dicatat ke log, /health, dan notifikasi admin.
let volumeOk = true;
let volumeAlasan = 'mode lokal';
try {
  const { periksaVolume } = require('./boot/volume-check');
  const v = periksaVolume(botDb.DATA_DIR);
  volumeOk = v.ok;
  volumeAlasan = v.alasan;
  if (!v.ok) {
    console.error('[VOLUME] ' + v.alasan);
  }
} catch (e) {
  volumeAlasan = 'pemeriksaan volume gagal dimuat: ' + e.message;
}

// Penanda port benar-benar dikuasai proses ini. Dipakai sebagai kunci
// single-instance: proses kedua TIDAK boleh ikut polling Telegram.
// Sengaja dideklarasikan sangat awal agar tidak ada risiko TDZ.
let webServerListening = false;

// ── ANTREAN NOTA ──────────────────────────────────────────────────────
// Nota yang gagal masuk folder share disimpan di storage/nota-gagal beserta
// catatan .json berisi folder tujuan. Sapuan berkala di bawah memindahkannya
// begitu share terjangkau lagi. Tanpa sapuan ini, pesan "akan disalin
// otomatis" ke pengguna hanyalah janji kosong.
let notaTertunda = 0;
let notaTertundaTerakhir = null;
let _sapuNotaTimer = null;

function hitungNotaTertunda() {
  try {
    const dir = path.join(CONFIG.paths.storage, 'nota-gagal');
    if (!fs.existsSync(dir)) { notaTertunda = 0; return 0; }
    notaTertunda = fs.readdirSync(dir).filter((f) => !f.endsWith('.json') && !f.startsWith('.')).length;
  } catch (_) {
    notaTertunda = 0;
  }
  return notaTertunda;
}

async function sapuNotaSekarang() {
  try {
    const notaMod = require('./boot/nota-simpan');
    const dir = path.join(CONFIG.paths.storage, 'nota-gagal');
    if (!fs.existsSync(dir)) { notaTertunda = 0; return; }
    const hasil = notaMod.sapuAntrean({ folderAntrean: dir });
    notaTertundaTerakhir = new Date().toISOString();
    notaTertunda = hasil.tersisa;
    if (hasil.dipindah > 0) {
      log.info('NOTA', `Antrean: ${hasil.dipindah} nota dipindahkan ke folder share`);
    }
    if (hasil.tersisa > 0 && hasil.alasanShare) {
      log.warn('NOTA', `Antrean: ${hasil.tersisa} nota masih tertunda (${hasil.alasanShare})`);
    }
  } catch (e) {
    log.warn('NOTA', 'Sapuan antrean gagal: ' + (e && e.message ? e.message : String(e)));
  }
}

function mulaiSapuanNota() {
  if (_sapuNotaTimer) return;
  hitungNotaTertunda();
  // Sekali saat start, lalu tiap 10 menit.
  setTimeout(() => { sapuNotaSekarang().catch(() => {}); }, 60000).unref?.();
  _sapuNotaTimer = setInterval(() => { sapuNotaSekarang().catch(() => {}); }, 10 * 60 * 1000);
  if (_sapuNotaTimer.unref) _sapuNotaTimer.unref();
}

// ════════════════════════════════════════════════════════════════
//   2. EMOJI & DATA TOKO
// ════════════════════════════════════════════════════════════════

const EMOJI_NUM = ['0️⃣','1️⃣','2️⃣','3️⃣','4️⃣','5️⃣','6️⃣','7️⃣','8️⃣','9️⃣','🔟'];
function emojiNum(n) { return (n >= 0 && n <= 10) ? EMOJI_NUM[n] : String(n); }

const TOKO_LIST = [
  { kode: 'nk',     nama: 'Nasional Kitchen',          icon: '🏬', alias: ['nk','nasional','kitchen'] },
  { kode: 'tdm',    nama: 'Perabot Mama TDM',          icon: '🏪', alias: ['tdm','mama tdm'] },
  { kode: 'oesapa', nama: 'Perabot Mama Oesapa',       icon: '🏬', alias: ['oesapa','mama oesapa'] },
  { kode: 'kefa',   nama: 'Perabot Mamaku Kefamenanu', icon: '🏪', alias: ['kefa','mamaku','kefamenanu'] },
  { kode: 'cp',     nama: 'Central Perabot',           icon: '🏢', alias: ['cp','central','alak'] },
];

const TOKO_COLS = {
  nk:     { ecer: 'Ecer NK',     ambil: 'Ambil NK',     stok: 'Stok NK'     },
  tdm:    { ecer: 'Ecer TDM',    ambil: 'Ambil TDM',    stok: 'Stok TDM'    },
  oesapa: { ecer: 'Ecer Oesapa', ambil: 'Ambil Oesapa', stok: 'Stok Oesapa' },
  kefa:   { ecer: 'Ecer Kefa',   ambil: 'Ambil Kefa',   stok: 'Stok Kefa'   },
  cp:     { ecer: 'Ecer CP',     ambil: 'Ambil CP',     stok: 'Stok CP'     },
};

const NAMA_TOKO = {};
TOKO_LIST.forEach(t => { NAMA_TOKO[t.kode] = t.nama; });

const KASIR_CP_DEFAULT = {
  k1: 'Yuni-Salsa',
  k2: 'Nanda-Umi-Marselina',
  k3: 'Febri-Jien-Tika',
  k4: 'Delfi-Tirsa',
};

const SCAN_STEPS = {
  nk: [
    { step:1, label:'Kassa 1', fields:['k1'], scanField:'total_transaksi' },
    { step:2, label:'Kassa 2', fields:['k2'], scanField:'total_transaksi' },
    { step:3, label:'Total + Tunai + Debit + Credit', fields:['total','tunai','debit','kredit'], scanField:'multi' },
    { step:4, label:'Ecer', fields:['ecer'], scanField:'ecer_only' },
    { step:5, label:'Grosir', fields:['grosir'], scanField:'grosir_only' },
  ],
  tdm: [
    { step:1, label:'Kassa 1', fields:['k1'], scanField:'total_transaksi' },
    { step:2, label:'Kassa 2', fields:['k2'], scanField:'total_transaksi' },
    { step:3, label:'Total + Tunai + Debit + Credit', fields:['total','tunai','debit','kredit'], scanField:'multi' },
  ],
  oesapa: [
    { step:1, label:'Kassa 1', fields:['k1'], scanField:'total_transaksi' },
    { step:2, label:'Kassa 2', fields:['k2'], scanField:'total_transaksi' },
    { step:3, label:'Total + Tunai + Debit + Credit', fields:['total','tunai','debit','kredit'], scanField:'multi' },
  ],
  kefa: [
    { step:1, label:'Kassa 1', fields:['k1'], scanField:'total_transaksi' },
    { step:2, label:'Kassa 2', fields:['k2'], scanField:'total_transaksi' },
    { step:3, label:'Total + Tunai + Debit + Credit', fields:['total','tunai','debit','kredit'], scanField:'multi' },
  ],
  cp: [
    { step:1, label:'Kassa 1 (Yuni-Salsa)', fields:['k1'], scanField:'total_transaksi' },
    { step:2, label:'Kassa 2 (Nanda-Umi-Marselina)', fields:['k2'], scanField:'total_transaksi' },
    { step:3, label:'Kassa 3 (Febri-Jien-Tika)', fields:['k3'], scanField:'total_transaksi' },
    { step:4, label:'Kassa 4 (Delfi-Tirsa)', fields:['k4'], scanField:'total_transaksi' },
    { step:5, label:'Total + Tunai + Debit + Credit', fields:['total','tunai','debit','kredit'], scanField:'multi' },
    { step:6, label:'Ecer', fields:['ecer'], scanField:'ecer_only' },
    { step:7, label:'Grosir', fields:['grosir'], scanField:'grosir_only' },
    { step:8, label:'Kasir Promo', fields:['promo','promotunai','promodebit','promokredit'], scanField:'multi_promo' },
    { step:9, label:'Parkir Komputer', fields:['parkirkomputer'], scanField:'parkir_komputer' },
    { step:10, label:'Parkir Luar', fields:['parkirluar'], scanField:'parkir_luar' },
  ],
};

const SCAN_PROMPTS = {
  total_transaksi: 'Baca gambar laporan penjualan. Cari baris TOTAL paling bawah tabel. Ambil angka dari kolom Total Transaksi. Jawab HANYA dengan angka saja tanpa Rp tanpa titik tanpa koma tanpa teks lain. Contoh jawaban benar: 15741500',
  
  multi: 'Baca gambar laporan penjualan. Cari baris TOTAL paling bawah. Ambil 4 angka: total, tunai, debit, kredit. Jawab format persis:\ntotal: 40899000\ntunai: 26326500\ndebit: 14254500\nkredit: 318000\nKalau kosong tulis 0.',
  
  multi_promo: 'Baca gambar laporan Kasir Promo. Cari baris TOTAL. Ambil 4 angka: promo, promotunai, promodebit, promokredit. Jawab format:\npromo: 1675000\npromotunai: 1675000\npromodebit: 0\npromokredit: 0',
  
  ecer_only: 'Baca gambar laporan penjualan ECER. Cari baris TOTAL paling bawah. Ambil angka. Jawab HANYA angka.',
  
  grosir_only: 'Baca gambar laporan penjualan GROSIR. Cari baris TOTAL paling bawah. Ambil angka. Jawab HANYA angka.',
  
  parkir_komputer: 'Baca gambar laporan PARKIR DI KOMPUTER. Ambil total nominal. Jawab HANYA angka.',
  
  parkir_luar: 'Baca gambar laporan PARKIR STOR LUAR. Ambil total nominal. Jawab HANYA angka.',
  
  barang_baru_only: `Baca gambar daftar BARANG BARU dengan SANGAT TELITI.
⚠️ PENTING: Ambil SEMUA nama barang TANPA TERPOTONG! Jangan cuma 5 item!
Kalau ada 50 barang, tulis SEMUA 50 barang.

Jawab dengan format:
- Nama Barang 1
- Nama Barang 2
... dan seterusnya sampai HABIS

ATURAN:
1. WAJIB tulis SEMUA barang yang terlihat
2. Title Case, kode HURUF BESAR
3. Setiap item awali dengan "- "
4. JANGAN tulis "dan lain-lain"
5. Jika kosong, jawab: (kosong)

Sekarang baca SEMUA barang di foto:`,
  
  barang_naik_only: `Baca gambar daftar BARANG NAIK HARGA dengan SANGAT TELITI.
⚠️ PENTING: Ambil SEMUA nama barang TANPA TERPOTONG!
Kalau ada 50 barang, tulis SEMUA 50 barang.

Format:
- Nama Barang 1
- Nama Barang 2
... dan seterusnya sampai HABIS

ATURAN:
1. WAJIB tulis SEMUA
2. Title Case, kode HURUF BESAR
3. Awali "- "
4. JANGAN tulis "dan lain-lain"
5. Jika kosong: (kosong)

Sekarang baca SEMUA:`,
  
  barang_turun_only: `Baca gambar daftar BARANG TURUN HARGA dengan SANGAT TELITI.
⚠️ PENTING: Ambil SEMUA nama barang TANPA TERPOTONG!

Format:
- Nama Barang 1
... sampai HABIS

ATURAN:
1. WAJIB tulis SEMUA
2. Title Case, kode HURUF BESAR
3. Awali "- "
4. JANGAN "dan lain-lain"
5. Jika kosong: (kosong)

Sekarang baca SEMUA:`,
  
  ba_tabel: `Baca gambar tabel iPos. Ambil SEMUA baris data dengan kolom: Kode, Keterangan, Jumlah, Satuan.
Jawab JSON array:
[{"kode":"NN13223","nama":"NAMA BARANG","qty":"1","satuan":"PCS"}]
ATURAN: HURUF BESAR, qty tanpa koma, hanya JSON.`,
};

const KATA_RESET = ['batal','mulai','start','keluar','exit','stop','reset','/start','/menu','/batal'];
const GARIS_TEBAL = '━━━━━━━━━━━━━━━━━━';
const GARIS_TIPIS = '──────────────────';

// Masa berlaku satu sesi Stock Opname.
//
// Dulu SO direset SETIAP KALI TANGGAL BERGANTI (getSOShared membandingkan
// shared.tanggal dengan tanggal hari ini). Akibatnya besoknya semua rak, entri,
// dan daftar petugas hilang, sehingga SO tidak mungkin dikerjakan lebih dari
// satu hari. Sekarang satu sesi berlaku 7x24 jam sejak mulai/reset, dan hanya
// direset kalau benar-benar sudah lewat batas (atau admin menekan Reset).
const SEMINGGU_MS = 7 * 24 * 60 * 60 * 1000;


// ════════════════════════════════════════════════════════════════
//   3. LOGGER
// ════════════════════════════════════════════════════════════════

function timestamp() {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Makassar', // ← WITA
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
  const parts = formatter.formatToParts(new Date());
  const obj = {};
  parts.forEach(p => { obj[p.type] = p.value; });
  return `${obj.year}-${obj.month}-${obj.day} ${obj.hour}:${obj.minute}:${obj.second}`;
}

const log = {
  info: (ctx, msg) => {
    console.log(`[${timestamp()}] [INFO ] [${ctx}] ${msg}`);
    try { botDb.recordEvent('INFO', ctx, msg); } catch(e) {}
  },
  warn: (ctx, msg) => {
    console.warn(`[${timestamp()}] [WARN ] [${ctx}] ${msg}`);
    try { botDb.recordEvent('WARN', ctx, msg); } catch(e) {}
  },
  error: (ctx, msg, err) => {
    const full = `[${timestamp()}] [ERROR] [${ctx}] ${msg}`;
    console.error(full, err || '');
    try { fs.appendFileSync(CONFIG.paths.logs, full + (err ? ' | ' + String(err) : '') + '\n'); } catch(e) {}
    try { botDb.recordEvent('ERROR', ctx, msg, err ? { error: String(err) } : null); } catch(e) {}
  },
};

// ════════════════════════════════════════════════════════════════
//   4. STORAGE HELPERS
// ════════════════════════════════════════════════════════════════

function loadJSON(filePath, def) {
  try {
    if (fs.existsSync(filePath)) return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch(e) {
    log.error('STORAGE', 'Load fail: ' + filePath, e.message);
    // Coba salinan .bak terakhir sebelum menyerah.
    try {
      const bak = filePath + '.bak';
      if (fs.existsSync(bak)) {
        const data = JSON.parse(fs.readFileSync(bak, 'utf8'));
        log.warn('STORAGE', 'Memakai backup .bak: ' + bak);
        return data;
      }
    } catch(e2) { log.error('STORAGE', 'Backup .bak juga gagal: ' + filePath, e2.message); }
  }
  return def;
}

const _lastJsonBakAt = new Map();
function saveJSON(filePath, data) {
  const tmp = filePath + '.tmp-' + process.pid;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    // backup_harga.json berisi snapshot 3 toko (~5 MB pretty-print). File ini
    // ditulis ringkas (3 MB), tanpa salinan .bak, dan tidak perlu indentasi:
    // tujuannya restore cepat, bukan dibaca manusia. Ini mengurangi freeze
    // disk/AV yang membuat health check Telegram timeout.
    const besar = filePath.endsWith('backup_harga.json');
    if (!besar) {
      // Simpan .bak maksimal tiap 10 menit; menyalin file besar tiap save
      // membuat event loop macet dan bot terlambat menjawab Telegram.
      const lastBak = _lastJsonBakAt.get(filePath) || 0;
      if (fs.existsSync(filePath) && Date.now() - lastBak > 10 * 60 * 1000) {
        try { fs.copyFileSync(filePath, filePath + '.bak'); _lastJsonBakAt.set(filePath, Date.now()); } catch(e) {}
      }
    }
    fs.writeFileSync(tmp, besar ? JSON.stringify(data) : JSON.stringify(data, null, 2));
    try {
      fs.renameSync(tmp, filePath);
    } catch(e) {
      // Windows kadang menolak rename menimpa file yang sedang dibuka.
      fs.copyFileSync(tmp, filePath);
      try { fs.unlinkSync(tmp); } catch(e2) {}
    }
    return true;
  } catch(e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch(e2) {}
    log.error('STORAGE', 'Save fail', e.message);
    return false;
  }
}

let MEMBERS = loadJSON(CONFIG.paths.members, []);
let KONTAK = loadJSON(CONFIG.paths.kontak, {});
let SESI = loadJSON(CONFIG.paths.sesi, {});
let SUDAH_DISAPA = loadJSON(CONFIG.paths.disapa, {});
let PENDING = loadJSON(CONFIG.paths.pending, {});
let STOCKOPNAME = loadJSON(CONFIG.paths.stockopname, {});
let BERITA_ACARA = loadJSON(CONFIG.paths.beritaacara, {});
let SO_SHARED = loadJSON(CONFIG.paths.soShared, {});
let ROLE_LAPORAN = loadJSON(CONFIG.paths.roleLaporan, []);

// Pulihkan sesi dari database bila file JSON tertinggal/terhapus.
try {
  const repaired = botDb.repairSessions();
  if (repaired > 0) log.info('DB', `Metadata sesi lama diperbaiki: ${repaired}`);
  const rows = botDb.loadSessions();
  let restored = 0;
  for (const row of rows) {
    let state;
    try { state = JSON.parse(row.state); } catch(e) { continue; }
    if (!state || typeof state !== 'object') continue;
    const current = SESI[row.user_id];
    const dbTime = Number(row.updated_at || row.last_seen_at || 0);
    if (!current || dbTime > Number(current._lastActive || 0)) {
      SESI[row.user_id] = state;
      restored++;
    }
  }
  if (restored > 0) {
    saveJSON(CONFIG.paths.sesi, SESI);
    log.info('DB', `Sesi dipulihkan dari database: ${restored}`);
  }
} catch(e) { log.warn('DB', 'Gagal memulihkan sesi: ' + e.message); }

// ════════════════════════════════════════════════════════════════
//   4b. BACKUP DATA TERAKHIR (saat API/DB toko mati)
//   ────────────────────────────────────────────────────────────────
//   Setiap respon laporan/harga SUKSES disimpan per toko ke file lokal.
//   Saat API gagal, backup ditampilkan dengan stempel waktu pengambilan
//   ("data jam HH:MM, DD MMM YYYY — backup terakhir").
//   Backup TIDAK PERNAH menimpa data fresh: hanya dibaca saat fetch gagal,
//   dan hanya ditimpa oleh respon sukses berikutnya.
// ════════════════════════════════════════════════════════════════
const BACKUP_MAKS_UMUR_JAM = 72; // backup > 3 hari dianggap basi, jangan tampil
function muatBackupLaporan() { return loadJSON(CONFIG.paths.backupLaporan, {}); }
function simpanBackupLaporan(toko, jenis, kunci, data) {
  try {
    const semua = loadJSON(CONFIG.paths.backupLaporan, {});
    if (!semua[toko]) semua[toko] = {};
    if (!semua[toko][jenis]) semua[toko][jenis] = {};
    semua[toko][jenis][kunci] = { diambil: Date.now(), data };
    // batasi 40 entri per jenis per toko (hemat disk)
    const daftar = Object.keys(semua[toko][jenis]);
    if (daftar.length > 40) {
      daftar.sort((a, b) => (semua[toko][jenis][a].diambil || 0) - (semua[toko][jenis][b].diambil || 0));
      for (const buang of daftar.slice(0, daftar.length - 40)) delete semua[toko][jenis][buang];
    }
    saveJSON(CONFIG.paths.backupLaporan, semua);
  } catch (e) { /* backup gagal disimpan — jangan ganggu alur utama */ }
}
function ambilBackupLaporan(toko, jenis, kunci) {
  try {
    const semua = loadJSON(CONFIG.paths.backupLaporan, {});
    const entri = (((semua || {})[toko] || {})[jenis] || {})[kunci];
    if (!entri || !entri.data) return null;
    const umurJam = (Date.now() - (entri.diambil || 0)) / 3600000;
    if (umurJam > BACKUP_MAKS_UMUR_JAM) return null;
    return entri;
  } catch (e) { return null; }
}
function muatBackupHarga() { return loadJSON(CONFIG.paths.backupHarga, {}); }
// Snapshot harga 4 MB tidak perlu ditulis tiap 30 detik. Throttle per toko
// supaya event loop tidak macet dan polling Telegram tetap responsif.
const _hargaSaveAt = {};
const HARGA_SAVE_INTERVAL_MS = 15 * 60 * 1000;
function simpanBackupHarga(toko, daftarHarga) {
  try {
    const sekarang = Date.now();
    if (_hargaSaveAt[toko] && sekarang - _hargaSaveAt[toko] < HARGA_SAVE_INTERVAL_MS) return;
    _hargaSaveAt[toko] = sekarang;
    const semua = loadJSON(CONFIG.paths.backupHarga, {});
    semua[toko] = { diambil: sekarang, jumlah: Array.isArray(daftarHarga) ? daftarHarga.length : 0, data: daftarHarga };
    saveJSON(CONFIG.paths.backupHarga, semua);
  } catch (e) { /* abaikan */ }
}
function ambilBackupHarga(toko) {
  try {
    const semua = loadJSON(CONFIG.paths.backupHarga, {});
    const entri = semua[toko];
    if (!entri || !entri.data) return null;
    const umurJam = (Date.now() - (entri.diambil || 0)) / 3600000;
    if (umurJam > BACKUP_MAKS_UMUR_JAM) return null;
    return entri;
  } catch (e) { return null; }
}
// Stempel "data terakhir diambil" — format lokal WITA.
function labelWaktuBackup(ts) {
  try {
    const d = new Date(Number(ts) || Date.now());
    const tgl = d.toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' });
    const jam = d.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' }).replace('.', ':');
    const umurMnt = Math.round((Date.now() - d.getTime()) / 60000);
    const umur = umurMnt < 60 ? `${umurMnt} mnt lalu` : `${Math.floor(umurMnt / 60)} jam ${umurMnt % 60} mnt lalu`;
    return { tgl, jam, umur };
  } catch (e) { return { tgl: '-', jam: '-', umur: '-' }; }
}
// Header peringatan backup — dipakai semua laporan saat API mati.
function headerBackup(diambil, namaToko) {
  const w = labelWaktuBackup(diambil);
  return `⚠️ *API ${namaToko} MATI — DATA BACKUP TERAKHIR*\n📦 Data jam ${w.jam}, ${w.tgl} (${w.umur})\n_Inilah data terakhir sebelum mati — bukan data realtime._\n${GARIS_TEBAL}\n`;
}

/**
 * Header peringatan saat laporan BERHASIL diambil tetapi angkanya BEKU.
 *
 * KENAPA INI PERLU, DAN KENAPA TIDAK CUKUP DENGAN /health
 * -------------------------------------------------------
 * Kasus nyata: proxy CP tidak bisa mencapai DB-nya (ENETUNREACH
 * 192.168.77.250:5444), sehingga `update` laporan berhenti bertambah. Agen
 * tetap mengirim ulang laporan yang sama tiap menit, jadi dari sisi /health
 * KIRIMANNYA tampak segar — padahal ANGKA di dalamnya sudah 80 menit tidak
 * berubah. Pengguna melihat laporan penjualan kasir seolah hari ini, padahal
 * penjualan setelah titik itu tidak ada di dalamnya.
 *
 * Tanpa header ini, bot berbohong dengan tampang paling meyakinkan: angka
 * rapi, tanpa satu pun tanda bahwa ada penjualan yang hilang. Lebih baik
 * melaporkan kebasiannya terus terang.
 *
 * @param {number} umurDetik  umur `update` laporan (detik)
 * @param {string} sebab      pesan galat sumber bila ada
 * @returns {string} '' bila masih segar
 */
function headerLaporanBasi(umurDetik, sebab) {
  const u = Number(umurDetik);
  if (!Number.isFinite(u) || u < 600) return '';
  const menit = Math.round(u / 60);
  const lama = menit < 60
    ? `${menit} menit`
    : `${Math.floor(menit / 60)} jam ${menit % 60} menit`;
  const pesanSebab = sebab ? `\n_Sebab: ${escapeMd(String(sebab).slice(0, 120))}_` : '';
  return `🚨 *LAPORAN BEKU — ANGKA DI BAWAH BUKAN TERBARU*\n`
    + `Sumber iPos tidak memperbarui data penjualan selama *${lama}*.\n`
    + `_Penjualan setelah titik itu TIDAK termasuk di laporan ini._`
    + pesanSebab + `\n${GARIS_TEBAL}\n\n`;
}

/** Umur `update` laporan dalam detik; NaN bila tidak diketahui. */
function umurLaporanDetik(r) {
  const u = Number(r && r.update);
  if (!Number.isFinite(u) || u <= 0) return NaN;
  return (Date.now() - (u > 1e12 ? u : u * 1000)) / 1000;
}

/**
 * Peringatan kebekuan — HANYA untuk laporan yang mencakup HARI INI.
 *
 * KENAPA HARUS DIBATASI
 * ---------------------
 * Laporan tanggal LAMPAU (mis. 14/11/2026) memang punya `update` tua: sumber
 * terakhir memperbaruinya saat laporan itu diambil. Itu WAJAR dan datanya
 * lengkap — tidak ada penjualan baru yang bisa muncul di tanggal yang sudah
 * lewat. Kalau peringatan dipasang tanpa syarat, setiap kali pengguna membuka
 * laporan tanggal lampau ia akan disambut "LAPORAN BEKU", dan peringatan yang
 * selalu menyala sama saja dengan tidak ada peringatan: pengguna belajar
 * mengabaikannya, lalu melewatkan yang sungguhan.
 *
 * Jadi yang diperingatkan hanya laporan yang rentangnya menyentuh hari ini —
 * satu-satunya rentang yang angkanya masih bisa bertambah.
 */
function peringatanBasiLaporan(r, dari, sampai) {
  const hariIni = ymdLokal(0);
  const akhir = String((r && r.sampai) || sampai || dari || '').slice(0, 10);
  if (akhir && akhir < hariIni) return '';
  return headerLaporanBasi(umurLaporanDetik(r), r.updateSebab || r.errSumber);
}

log.info('INIT', `Members: ${MEMBERS.length}, Kontak: ${Object.keys(KONTAK).length}`);

const crypto = require('crypto');

// Key dari environment variable
const ENCRYPT_KEY = crypto.scryptSync(
  process.env.ENCRYPT_PASSWORD || 'default-please-change-me-in-env',
  'salt-perabot-bot',
  32
);

function encrypt(text) {
  try {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-256-cbc', ENCRYPT_KEY, iv);
    let encrypted = cipher.update(text, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    return iv.toString('hex') + ':' + encrypted;
  } catch(e) { log.warn('CRYPTO', 'Encrypt gagal, data disimpan plaintext: ' + e.message); return text; }
}

function decrypt(text) {
  try {
    if (!text.includes(':')) return text; // Not encrypted
    const parts = text.split(':');
    const iv = Buffer.from(parts[0], 'hex');
    const encrypted = parts[1];
    const decipher = crypto.createDecipheriv('aes-256-cbc', ENCRYPT_KEY, iv);
    let decrypted = decipher.update(encrypted, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
  } catch(e) { log.warn('CRYPTO', 'Decrypt gagal, pakai nilai asli: ' + e.message); return text; }
}
// ════════════════════════════════════════════════════════════════
//   4B. GITHUB STORAGE - Data Permanent (FIXED - Reliable Sync)
// ════════════════════════════════════════════════════════════════

const GITHUB_CONFIG = {
  token: process.env.GITHUB_TOKEN || '',
  owner: process.env.GITHUB_USERNAME || '',
  repo: process.env.GITHUB_REPO || '',
  branch: process.env.GITHUB_BRANCH || 'data-storage',
  folder: 'data-storage',
};

// Safety check
if (GITHUB_CONFIG.branch === 'main' || GITHUB_CONFIG.branch === 'master') {
  console.error('🚨 CRITICAL: GITHUB_BRANCH tidak boleh "main" atau "master"! Set ke "data-storage"');
  GITHUB_CONFIG.token = '';
}

const GITHUB_SYNC_FILES = [
  'members', 'kontak', 'pending', 'roleLaporan',
  'stockopname', 'beritaacara', 'soShared',
];

const isGitHubEnabled = !!(GITHUB_CONFIG.token && GITHUB_CONFIG.owner && GITHUB_CONFIG.repo);

let githubClient = null;
if (isGitHubEnabled) {
  try {
    const { Octokit } = require('@octokit/rest');
    githubClient = new Octokit({ auth: GITHUB_CONFIG.token, request: { timeout: Number(process.env.GITHUB_TIMEOUT_MS || 12000) } });
    console.log('═'.repeat(60));
    console.log(`✅ [GITHUB] Storage aktif`);
    console.log(`   📁 Repo: ${GITHUB_CONFIG.owner}/${GITHUB_CONFIG.repo}`);
    console.log(`   🌿 Branch: ${GITHUB_CONFIG.branch}`);
    console.log(`   📂 Folder: ${GITHUB_CONFIG.folder}/`);
    console.log('═'.repeat(60));
  } catch(e) {
    console.error('❌ [GITHUB] Gagal init:', e.message);
  }
} else {
  console.warn('⚠️ [GITHUB] Storage NONAKTIF - Data hanya di memory!');
  console.warn('   Set GITHUB_TOKEN, GITHUB_USERNAME, GITHUB_REPO di environment lokal/deployment');
}

const githubFileSHA = {};
const lastCommitTime = {};
const MIN_COMMIT_INTERVAL = 60 * 1000; // 1 menit (dulu 2 menit, dipercepat)

// ═══ LOAD dari GitHub ═══
async function loadFromGitHub(fileName) {
  if (!isGitHubEnabled) return null;
  
  try {
    const filePath = `${GITHUB_CONFIG.folder}/${fileName}.json`;
    const response = await githubClient.repos.getContent({
      owner: GITHUB_CONFIG.owner,
      repo: GITHUB_CONFIG.repo,
      path: filePath,
      ref: GITHUB_CONFIG.branch,
    });
    
    if (response.data && response.data.content) {
      githubFileSHA[fileName] = response.data.sha;
      const content = Buffer.from(response.data.content, 'base64').toString('utf8');
      const parsed = JSON.parse(content);
      const size = Array.isArray(parsed) ? parsed.length : Object.keys(parsed).length;
      console.log(`✅ [GITHUB] Loaded ${fileName}.json (${size} items)`);
      return parsed;
    }
    return null;
  } catch(err) {
    if (err.status === 404) {
      console.log(`ℹ️ [GITHUB] ${fileName}.json belum ada (akan dibuat)`);
    } else {
      console.warn(`⚠️ [GITHUB] Load ${fileName}: ${err.message}`);
    }
    return null;
  }
}

// ═══ SAVE ke GitHub (dengan retry) ═══
async function saveToGitHub(fileName, data, retryCount = 0) {
  if (!isGitHubEnabled) return false;
  
  try {
    const filePath = `${GITHUB_CONFIG.folder}/${fileName}.json`;
    const content = JSON.stringify(data, null, 2);
    const contentBase64 = Buffer.from(content).toString('base64');
    
    // Ambil SHA terbaru kalau belum ada
    if (!githubFileSHA[fileName]) {
      try {
        const existing = await githubClient.repos.getContent({
          owner: GITHUB_CONFIG.owner,
          repo: GITHUB_CONFIG.repo,
          path: filePath,
          ref: GITHUB_CONFIG.branch,
        });
        if (existing.data.sha) githubFileSHA[fileName] = existing.data.sha;
      } catch(e) {} // File belum ada, akan dibuat baru
    }
    
    const params = {
      owner: GITHUB_CONFIG.owner,
      repo: GITHUB_CONFIG.repo,
      path: filePath,
      message: `data: update ${fileName} [${new Date().toISOString()}]`,
      content: contentBase64,
      branch: GITHUB_CONFIG.branch,
    };
    
    if (githubFileSHA[fileName]) params.sha = githubFileSHA[fileName];
    
    const response = await githubClient.repos.createOrUpdateFileContents(params);
    
    if (response.data && response.data.content && response.data.content.sha) {
      githubFileSHA[fileName] = response.data.content.sha;
    }
    
    lastCommitTime[fileName] = Date.now();
    const size = Array.isArray(data) ? data.length : Object.keys(data).length;
    console.log(`✅ [GITHUB] Saved ${fileName}.json (${size} items)`);
    return true;
  } catch(err) {
    // Retry kalau conflict (SHA lama)
    if (err.status === 409 && retryCount < 3) {
      console.warn(`⚠️ [GITHUB] ${fileName}: Conflict, retry ${retryCount + 1}...`);
      delete githubFileSHA[fileName]; // Reset SHA, ambil terbaru
      await new Promise(r => setTimeout(r, 1000));
      return saveToGitHub(fileName, data, retryCount + 1);
    }
    
    console.error(`❌ [GITHUB] Save ${fileName} FAIL: ${err.message}`);
    return false;
  }
}

// ═══ LOAD SEMUA saat startup (PENTING!) ═══
// GUARD-DATA-LOKAL: salinan GitHub yang BASI tidak boleh menimpa data lokal
// yang lebih lengkap (mis. SO masih berjalan, role baru ditambah). Kalau
// lokal lebih kaya → pertahankan lokal + kirim ulang ke GitHub.
function refDataLokal(nama) {
  switch (nama) {
    case 'members': return MEMBERS;
    case 'kontak': return KONTAK;
    case 'pending': return PENDING;
    case 'roleLaporan': return ROLE_LAPORAN;
    case 'stockopname': return STOCKOPNAME;
    case 'beritaacara': return BERITA_ACARA;
    case 'soShared': return SO_SHARED;
    default: return null;
  }
}
function hitungIsiData(nama, data) {
  if (!data || typeof data !== 'object') return 0;
  if (nama === 'soShared') {
    return Object.values(data).reduce((a, s) => {
      const racks = Object.keys((s && s.racks) || {});
      const items = racks.reduce((b, r) => b + Object.keys(((s.racks[r] || {}).items) || {}).length, 0);
      return a + racks.length + items;
    }, 0);
  }
  if (nama === 'stockopname') {
    return Object.values(data).reduce((a, arr) => a + (Array.isArray(arr) ? arr.length : 0), 0);
  }
  if (Array.isArray(data)) return data.length;
  return Object.keys(data).length;
}

async function loadAllFromGitHubSync() {
  if (!isGitHubEnabled) {
    console.warn('⚠️ [GITHUB] Skip startup sync: GitHub tidak aktif');
    return;
  }
  
  console.log('🔄 [GITHUB] Loading data dari GitHub branch: ' + GITHUB_CONFIG.branch);
  
  let loadedCount = 0;
  
  for (const fileName of GITHUB_SYNC_FILES) {
    try {
      const data = await loadFromGitHub(fileName);
      if (data !== null) {
        // GUARD-DATA-LOKAL: lokal lebih lengkap → jangan timpa; kirim ulang.
        const lokal = refDataLokal(fileName);
        const isiLokal = hitungIsiData(fileName, lokal);
        const isiGithub = hitungIsiData(fileName, data);
        if (lokal && isiLokal > isiGithub) {
          console.warn(`⚠️ [GITHUB] ${fileName}: lokal lebih lengkap (${isiLokal} > ${isiGithub}) — salinan GitHub basi TIDAK dipakai, lokal dikirim ulang`);
          saveToGitHubDebounced(fileName, lokal);
          await new Promise(r => setTimeout(r, 300));
          continue;
        }
        // Update memory & lokal file
        switch(fileName) {
          case 'members':
            if (Array.isArray(data)) {
              MEMBERS.length = 0;
              MEMBERS.push(...data);
              _origSaveJSON(CONFIG.paths.members, MEMBERS);
              loadedCount++;
            }
            break;
          case 'kontak':
            Object.keys(KONTAK).forEach(k => delete KONTAK[k]);
            Object.assign(KONTAK, data);
            _origSaveJSON(CONFIG.paths.kontak, KONTAK);
            loadedCount++;
            break;
          case 'pending':
            Object.keys(PENDING).forEach(k => delete PENDING[k]);
            Object.assign(PENDING, data);
            _origSaveJSON(CONFIG.paths.pending, PENDING);
            loadedCount++;
            break;
          case 'roleLaporan':
            if (Array.isArray(data)) {
              ROLE_LAPORAN.length = 0;
              ROLE_LAPORAN.push(...data);
              _origSaveJSON(CONFIG.paths.roleLaporan, ROLE_LAPORAN);
              loadedCount++;
            }
            break;
          case 'stockopname':
            Object.keys(STOCKOPNAME).forEach(k => delete STOCKOPNAME[k]);
            Object.assign(STOCKOPNAME, data);
            _origSaveJSON(CONFIG.paths.stockopname, STOCKOPNAME);
            loadedCount++;
            break;
          case 'beritaacara':
            Object.keys(BERITA_ACARA).forEach(k => delete BERITA_ACARA[k]);
            Object.assign(BERITA_ACARA, data);
            _origSaveJSON(CONFIG.paths.beritaacara, BERITA_ACARA);
            loadedCount++;
            break;
          case 'soShared':
            Object.keys(SO_SHARED).forEach(k => delete SO_SHARED[k]);
            Object.assign(SO_SHARED, data);
            _origSaveJSON(CONFIG.paths.soShared, SO_SHARED);
            loadedCount++;
            break;
        }
      }
      // Jeda 300ms antar request biar tidak rate-limit
      await new Promise(r => setTimeout(r, 300));
    } catch(err) {
      console.error(`❌ [GITHUB] Error load ${fileName}: ${err.message}`);
    }
  }
  
  console.log('═'.repeat(60));
  console.log(`✅ [GITHUB] Startup sync complete: ${loadedCount}/${GITHUB_SYNC_FILES.length} files loaded`);
  console.log(`   👥 Members: ${MEMBERS.length}`);
  console.log(`   📒 Kontak: ${Object.keys(KONTAK).length}`);
  console.log(`   🔔 Pending: ${Object.keys(PENDING).length}`);
  console.log(`   📊 Staff: ${ROLE_LAPORAN.length}`);
  console.log('═'.repeat(60));
}

// ═══ SAVE FILE BINARY/EXCEL TO GITHUB ═══
async function saveExcelToGitHub(tokoKode, fileBuffer, retryCount = 0) {
  if (!isGitHubEnabled) {
    console.warn('⚠️ [GITHUB] Skip save excel: GitHub tidak aktif');
    return false;
  }
  
  const fileName = `${tokoKode}.xlsx`;
  const filePath = `harga_toko/${fileName}`;
  const contentBase64 = fileBuffer.toString('base64');
  
  try {
    let fileSha = githubFileSHA[filePath];
    if (!fileSha) {
      try {
        const existing = await githubClient.repos.getContent({
          owner: GITHUB_CONFIG.owner,
          repo: GITHUB_CONFIG.repo,
          path: filePath,
          ref: GITHUB_CONFIG.branch,
        });
        if (existing.data.sha) {
          fileSha = existing.data.sha;
          githubFileSHA[filePath] = fileSha;
        }
      } catch(e) {}
    }
    
    const params = {
      owner: GITHUB_CONFIG.owner,
      repo: GITHUB_CONFIG.repo,
      path: filePath,
      message: `excel: update harga toko ${tokoKode.toUpperCase()} via Telegram Bot [${new Date().toISOString()}]`,
      content: contentBase64,
      branch: GITHUB_CONFIG.branch,
    };
    
    if (fileSha) params.sha = fileSha;
    
    const response = await githubClient.repos.createOrUpdateFileContents(params);
    if (response.data && response.data.content && response.data.content.sha) {
      githubFileSHA[filePath] = response.data.content.sha;
    }
    
    // Refresh lastUpdated untuk toko ini (langsung, tanpa tunggu restart)
    try {
      const now = new Date();
      const tgl = `${String(now.getDate()).padStart(2,'0')}/${String(now.getMonth()+1).padStart(2,'0')}/${now.getFullYear()}`;
      DATA_BARANG.forEach(item => {
        if (item.tokoList && item.tokoList.includes(tokoKode)) {
          item.lastUpdated = tgl;
        }
      });
    } catch(e) {}
    
    console.log(`✅ [GITHUB] Saved ${filePath} to GitHub repo!`);
    return true;
  } catch(err) {
    if (err.status === 409 && retryCount < 3) {
      console.warn(`⚠️ [GITHUB] ${filePath}: Conflict, retry ${retryCount + 1}...`);
      delete githubFileSHA[filePath];
      await new Promise(r => setTimeout(r, 1000));
      return saveExcelToGitHub(tokoKode, fileBuffer, retryCount + 1);
    }
    console.error(`❌ [GITHUB] Save ${filePath} FAIL: ${err.message}`);
    return false;
  }
}

// ═══ DEBOUNCED SAVE (biar tidak spam commit) ═══
// ════════════ SYNC XLSX: GITHUB → LOKAL (lokal & GitHub selalu sama) ════════════
// GitHub = sumber kebenaran. Beda → tarik ke lokal + reload Excel + reset DB index.
// Terjadi: saat startup + tiap SYNC_XLSX_INTERVAL_MENIT menit.
// Upload via bot: simpan lokal → push GitHub (saveExcelToGitHub) → GitHub jadi acuan.
const SYNC_XLSX_INTERVAL_MENIT = 60;

let syncExcelFromGitHubPromise = null;
async function syncExcelFromGitHub(verbose = false) {
  if (!isGitHubEnabled) return { updated: [] };
  if (syncExcelFromGitHubPromise) return syncExcelFromGitHubPromise;
  const syncPromise = (async () => {
    const updated = [];
    for (const tokoKode of Object.keys(CONFIG.paths.excelPerToko)) {
    const filePath = `harga_toko/${tokoKode}.xlsx`;
    const localPath = CONFIG.paths.excelPerToko[tokoKode];
    try {
      // Metadata (sha) via Contents API — aman untuk file >1MB (content bisa kosong)
      const meta = await githubClient.repos.getContent({
        owner: GITHUB_CONFIG.owner,
        repo: GITHUB_CONFIG.repo,
        path: filePath,
        ref: GITHUB_CONFIG.branch,
      });
      const remoteSha = meta.data.sha;
      // Isi file via raw.githubusercontent (Contents API kosongkan content untuk >1MB)
      const rawUrl = `https://raw.githubusercontent.com/${GITHUB_CONFIG.owner}/${GITHUB_CONFIG.repo}/${GITHUB_CONFIG.branch}/${filePath}`;
      const rawRes = await axios.get(rawUrl, {
        headers: { Authorization: `token ${GITHUB_CONFIG.token}` },
        responseType: 'arraybuffer',
        timeout: Number(process.env.GITHUB_TIMEOUT_MS || 12000),
        maxContentLength: Infinity,
      });
      const remoteBuf = Buffer.from(rawRes.data);
      let same = false;
      if (fs.existsSync(localPath)) {
        same = fs.readFileSync(localPath).equals(remoteBuf);
      }
      // Refresh cache SHA agar saveExcelToGitHub tidak kena 409 conflict
      githubFileSHA[filePath] = remoteSha;
      if (!same) {
        fs.writeFileSync(localPath, remoteBuf);
        updated.push(tokoKode);
        console.log(`[GITHUB] ${filePath} DIPERBARUI dari GitHub (${remoteBuf.length} bytes)`);
      } else if (verbose) {
        console.log(`[GITHUB] ${filePath} sudah sinkron`);
      }
      await new Promise(r => setTimeout(r, 300));
    } catch (err) {
      if (err.status === 404) {
        if (verbose) console.log(`[GITHUB] ${filePath} belum ada di GitHub (lokal jadi acuan)`);
      } else {
        console.warn(`[GITHUB] Sync ${filePath} gagal: ${err.message}`);
      }
    }
  }
  if (updated.length) {
    // Reload in worker threads; sync xlsx.readFile here previously blocked
    // polling for seconds after a GitHub refresh.
    await loadExcelAsync({ syncIpos: false });
    try { syncLastUpdatedFromGitHub(); } catch (e) {}
    console.log(`[GITHUB] Excel ${updated.join(', ')} di-reload dari GitHub`);
  }
  return { updated };
  })();
  syncExcelFromGitHubPromise = syncPromise;
  try { return await syncPromise; }
  finally { if (syncExcelFromGitHubPromise === syncPromise) syncExcelFromGitHubPromise = null; }
}

const githubSaveTimers = {};
const DEBOUNCE_DELAY = 30000; // 30 detik (lebih cepat dari 60)

function saveToGitHubDebounced(fileName, data) {
  if (!isGitHubEnabled) {
    console.log(`⚠️ [GITHUB] Skip save ${fileName}: GitHub tidak aktif`);
    return;
  }
  
  console.log(`⏳ [GITHUB] Queue save ${fileName} (debounce ${DEBOUNCE_DELAY/1000}s)`);
  
  if (githubSaveTimers[fileName]) {
    clearTimeout(githubSaveTimers[fileName]);
  }
  
  githubSaveTimers[fileName] = setTimeout(() => {
    saveToGitHub(fileName, data).catch(e => console.error(`❌ [GITHUB] ${e.message}`));
    delete githubSaveTimers[fileName];
  }, DEBOUNCE_DELAY);
}

// Save reference SEBELUM override
const _origSaveJSON = saveJSON;

// Nama file lokal → nama kunci sync GitHub. WAJIB cocok, kalau tidak:
// file lokal TIDAK pernah terkirim ke GitHub, lalu saat restart salinan
// GitHub yang basi MENIMPA data lokal (data SO/role/brita acara hilang).
const SYNC_NAME_ALIAS = {
  so_shared: 'soShared',
  role_laporan: 'roleLaporan',
  berita_acara: 'beritaacara',
};

// ═══ OVERRIDE saveJSON supaya auto-sync ke GitHub ═══
saveJSON = function(filePath, data) {
  // Save ke lokal dulu (cepat)
  const result = _origSaveJSON(filePath, data);
  
  // Detect nama file (alias agar so_shared → soShared, dst.)
  const baseName = path.basename(filePath, '.json');
  const fileName = SYNC_NAME_ALIAS[baseName] || baseName;
  
  // Sync ke GitHub kalau termasuk file yang perlu di-sync
  if (GITHUB_SYNC_FILES.includes(fileName)) {
    console.log(`💾 [SAVE] ${fileName}.json → memory + local + GitHub queue`);
    saveToGitHubDebounced(fileName, data);
  }
  
  return result;
};

// ═══ FORCE FLUSH sebelum shutdown ═══
async function flushGitHubSaves() {
  console.log('🔄 [GITHUB] Flushing pending saves...');
  const pending = Object.keys(githubSaveTimers);
  
  for (const fileName of pending) {
    clearTimeout(githubSaveTimers[fileName]);
    delete githubSaveTimers[fileName];
    
    // Get current data
    let data = null;
    switch(fileName) {
      case 'members': data = MEMBERS; break;
      case 'kontak': data = KONTAK; break;
      case 'pending': data = PENDING; break;
      case 'roleLaporan': data = ROLE_LAPORAN; break;
      case 'stockopname': data = STOCKOPNAME; break;
      case 'beritaacara': data = BERITA_ACARA; break;
      case 'soShared': data = SO_SHARED; break;
    }
    
    if (data) {
      try {
        await saveToGitHub(fileName, data);
        console.log(`✅ [FLUSH] ${fileName}.json`);
      } catch(e) {
        console.error(`❌ [FLUSH] ${fileName}: ${e.message}`);
      }
    }
  }
}

// ═══ AUTO-LOAD SAAT STARTUP ═══
// PENTING: Load dari GitHub SEBELUM bot terima command!
if (isGitHubEnabled) {
  console.log('🚀 [GITHUB] Auto-load enabled. Loading in 2 seconds...');
  
  // Delay 2 detik biar bot ready dulu, tapi sebelum users mulai chat
  setTimeout(() => {
    loadAllFromGitHubSync().catch(e => console.error('❌ [GITHUB] Startup fail:', e.message));
  }, 2000);
}

// Flush pending saves saat shutdown: DITANGANI gracefulShutdown() (satu jalur, hindari race dobel-exit)
// ════════════════════════════════════════════════════════════════
//   5. ROLE & MEMBER HELPERS
// ════════════════════════════════════════════════════════════════

function isAdmin(userId) {
  return parseInt(userId) === CONFIG.adminId;
}

function isMember(userId) {
  const id = String(userId);
  return isAdmin(userId) || MEMBERS.includes(id);
}

function bisaAksesLaporan(userId) {
  const id = String(userId);
  return isAdmin(userId) || ROLE_LAPORAN.includes(id);
}

function getNama(userId) {
  return KONTAK[String(userId)] || null;
}

function getUserRole(userId) {
  if (isAdmin(userId)) return '👑 Admin';
  if (bisaAksesLaporan(userId)) return '📊 Staff Laporan';
  if (isMember(userId)) return '✅ Member';
  return '👤 Guest';
}

function tambahMember(id) {
  id = String(id).replace(/[^0-9]/g, '');
  if (!id) return { ok: false, alasan: 'ID tidak valid' };
  if (isAdmin(id)) return { ok: false, alasan: 'Itu admin' };
  if (MEMBERS.includes(id)) return { ok: false, alasan: 'Sudah terdaftar' };
  if (MEMBERS.length >= CONFIG.maxMember) return { ok: false, alasan: 'Slot penuh' };
  MEMBERS.push(id);
  saveJSON(CONFIG.paths.members, MEMBERS);
  return { ok: true };
}

function hapusMember(id) {
  id = String(id).replace(/[^0-9]/g, '');
  const idx = MEMBERS.indexOf(id);
  if (idx === -1) return { ok: false, alasan: 'Tidak ditemukan' };
  MEMBERS.splice(idx, 1);
  saveJSON(CONFIG.paths.members, MEMBERS);
  return { ok: true };
}

function setNama(id, nama) {
  id = String(id).replace(/[^0-9]/g, '');
  if (!id || !nama) return { ok: false, alasan: 'ID & nama wajib' };
  KONTAK[id] = nama.trim();
  saveJSON(CONFIG.paths.kontak, KONTAK);
  return { ok: true };
}

function tambahRoleLaporan(id) {
  id = String(id).replace(/[^0-9]/g, '');
  if (!id) return { ok: false, alasan: 'ID tidak valid' };
  if (ROLE_LAPORAN.includes(id)) return { ok: false, alasan: 'Sudah ada' };
  ROLE_LAPORAN.push(id);
  saveJSON(CONFIG.paths.roleLaporan, ROLE_LAPORAN);
  return { ok: true };
}

function hapusRoleLaporan(id) {
  id = String(id).replace(/[^0-9]/g, '');
  const idx = ROLE_LAPORAN.indexOf(id);
  if (idx === -1) return { ok: false, alasan: 'Tidak ditemukan' };
  ROLE_LAPORAN.splice(idx, 1);
  saveJSON(CONFIG.paths.roleLaporan, ROLE_LAPORAN);
  return { ok: true };
}

// ════════════════════════════════════════════════════════════════
//   6. SESSION MANAGEMENT
// ════════════════════════════════════════════════════════════════

const TIMEOUT_MS = CONFIG.sesiTimeoutMenit * 60 * 1000;
let sesiSaveTimer = null;

function getSesi(userId) {
  const id = String(userId);
  if (!SESI[id]) SESI[id] = {};
  SESI[id]._lastActive = Date.now();
  return SESI[id];
}

function resetSesi(userId) {
  const id = String(userId);
  const prev = SESI[id] || {};
  const chatId = prev._chatId;
  delete SESI[id];
  SESI[id] = {
    _lastActive: Date.now(),
    _chatId: chatId,
    _lastMessage: prev._lastMessage,
    _lastIntent: prev._lastIntent,
  };
  scheduleSaveSesi();
  try {
    botDb.saveSession(id, chatId, SESI[id], {
      last_message: SESI[id]._lastMessage,
      last_intent: SESI[id]._lastIntent,
      last_seen_at: SESI[id]._lastActive,
    });
  } catch(e) {}
}

function updateSesi(userId, data) {
  const id = String(userId);
  if (!SESI[id]) SESI[id] = {};
  Object.assign(SESI[id], data, { _lastActive: Date.now() });
  scheduleSaveSesi();
  try {
    botDb.saveSession(id, SESI[id]._chatId, SESI[id], {
      last_message: SESI[id]._lastMessage,
      last_intent: SESI[id]._lastIntent,
      last_seen_at: SESI[id]._lastActive,
    });
  } catch(e) {}
}

function scheduleSaveSesi() {
  clearTimeout(sesiSaveTimer);
  sesiSaveTimer = setTimeout(() => {
    saveJSON(CONFIG.paths.sesi, SESI);
  }, 2000);
}

setInterval(() => {
  const now = Date.now();
  let buang = 0;
  Object.keys(SESI).forEach(id => {
    if (now - (SESI[id]._lastActive || 0) > TIMEOUT_MS) { delete SESI[id]; buang++; }
  });
  if (buang > 0) saveJSON(CONFIG.paths.sesi, SESI);
}, 5 * 60 * 1000);

// ════════════════════════════════════════════════════════════════
//   7. UTILITY FUNCTIONS
// ════════════════════════════════════════════════════════════════

function tunggu(ms) { return new Promise(r => setTimeout(r, ms)); }

// Rename ke getWitaDate, atau biarkan getJakartaDate aja
function getJakartaDate(kemarin) {
  const now = new Date();
  
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Makassar', // ← WITA
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
  
  const parts = formatter.formatToParts(now);
  const obj = {};
  parts.forEach(p => { obj[p.type] = p.value; });
  
  const hour = obj.hour === '24' ? '00' : obj.hour;
  
  // PENTING: pakai +08:00 untuk WITA, bukan +07:00
  const witaTime = new Date(
    `${obj.year}-${obj.month}-${obj.day}T${hour}:${obj.minute}:${obj.second}+08:00`
  );
  
  if (kemarin) witaTime.setDate(witaTime.getDate() - 1);
  return witaTime;
}

function getWaktu() {
  // Ambil jam WITA langsung (bukan dari getJakartaDate yang mungkin masih WIB)
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Makassar',
    hour: '2-digit',
    hour12: false,
  });
  const j = parseInt(formatter.format(new Date()));
  
  // Range waktu sesuai NTT:
  // 00:00 - 10:00 = Pagi
  // 10:01 - 14:59 = Siang
  // 15:00 - 17:59 = Sore
  // 18:00 - 23:59 = Malam
  if (j >= 0 && j <= 10) return 'Pagi';
  if (j >= 11 && j <= 14) return 'Siang';
  if (j >= 15 && j <= 17) return 'Sore';
  return 'Malam';
}

function getWaktuKapital() {
  const w = getWaktu();
  return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
}

function getJamSekarang() {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Makassar', // ← WITA (Kupang, Makassar, Bali)
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  return formatter.format(new Date());
}

// Timestamp dianggap sah hanya bila masuk akal (>= 1 Januari 2000).
// Data lama/uji bisa memuat timestamp placeholder (mis. 1, 2, 3) yang akan
// ditampilkan sebagai 01/01/1970 dan MENUTUPI jamInput yang sebenarnya benar.
// Untuk kasus itu, jamInput lebih dipercaya.
const MS_MINIMAL_SAH = 946684800000; // 2000-01-01T00:00:00Z

function msMasukAkal(ms) {
  const t = Number(ms);
  return Number.isFinite(t) && t >= MS_MINIMAL_SAH;
}

// Format tanggal (DD/MM/YYYY) dan jam (HH:MM) dari sebuah timestamp memakai zona
// waktu WITA — zona yang dipakai seluruh bot. Server Railway berjalan di UTC,
// jadi TIDAK boleh memakai getDate()/getHours() langsung: entri jam 00:30 WITA
// akan tampil sebagai 16:30 hari sebelumnya.
function formatTanggalDariMs(ms) {
  if (!msMasukAkal(ms)) return '';
  const t = Number(ms);
  const bagian = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Makassar',
    day: '2-digit', month: '2-digit', year: 'numeric',
  }).formatToParts(new Date(t));
  const o = {};
  bagian.forEach(p => { o[p.type] = p.value; });
  return `${o.day}/${o.month}/${o.year}`;
}

function formatJamDariMs(ms) {
  if (!msMasukAkal(ms)) return '';
  const t = Number(ms);
  const jam = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Makassar',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date(t));
  return jam === '24:00' ? '00:00' : jam;
}

// Tanggal satu entri SO.
//
// Sesi SO kini berjalan seminggu, jadi "10:25" saja tidak cukup — dua entri dari
// hari berbeda bisa tampak berjam sama. Urutan sumber:
//   1. entri.tanggal  -> ditulis saat input (paling jelas)
//   2. entri.timestamp -> data lama, diturunkan ke WITA
function tanggalEntri(entri) {
  if (!entri) return '';
  const tgl = String(entri.tanggal == null ? '' : entri.tanggal).trim();
  if (tgl) return tgl;
  return formatTanggalDariMs(entri.timestamp);
}

// Jam:menit satu entri SO.
//
// Sumber utama = timestamp, karena jamInput hanya "HH:MM" dan bisa berakhiran
// "(updated)"/"(edited)" dari model penggabungan lama. jamInput hanya dipakai
// sebagai cadangan bila timestamp tidak ada, dan sufiks kotornya dibersihkan.
function jamEntri(entri) {
  if (!entri) return '';
  const dariMs = formatJamDariMs(entri.timestamp);
  if (dariMs) return dariMs;
  return String(entri.jamInput == null ? '' : entri.jamInput)
    .replace(/\s*\((updated|edited)\)\s*$/i, '')
    .trim();
}


function getTanggal(kemarin) {
  const d = getJakartaDate(kemarin);
  return d.toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' });
}

function getTanggalSlash(kemarin) {
  const d = getJakartaDate(kemarin);
  return `${String(d.getDate()).padStart(2,'0')}/${String(d.getMonth()+1).padStart(2,'0')}/${d.getFullYear()}`;
}

function getTanggalIndonesia() {
  const hari = ['Minggu','Senin','Selasa','Rabu','Kamis','Jumat','Sabtu'];
  const bulan = ['Januari','Februari','Maret','April','Mei','Juni','Juli','Agustus','September','Oktober','November','Desember'];
  const d = getJakartaDate();
  return `${hari[d.getDay()]}, ${String(d.getDate()).padStart(2,'0')} ${bulan[d.getMonth()]} ${d.getFullYear()}`;
}

function formatRp(n) {
  const v = Number(n);
  return Number.isFinite(v) && v !== 0 ? 'Rp. ' + v.toLocaleString('id-ID') : '0';
}

const fRp = formatRp;

function escapeMd(text) {
  if (!text) return '';
  return String(text).replace(/[_*\[\]()~`>#+\-=|{}.!\\]/g, '\\$&');
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

// ════════════════════════════════════════════════════════════════
//   7B. LAPORAN PENJUALAN PER KASIR (iPos, toko CP)
// ════════════════════════════════════════════════════════════════

// Tanggal LOKAL mesin (WITA/UTC+8) — sama dengan timezone DB iPos.
// Jangan pakai getJakartaDate (UTC+7) utk fitur ini: bisa beda 1 jam.
function ymdLokal(offsetHari = 0) {
  const d = new Date(Date.now() + offsetHari * 86400000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function labelTanggalYMD(ymd) {
  const [y, m, d] = String(ymd).split('-').map(Number);
  const hari = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
  const bulan = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
  const t = new Date(y, m - 1, d);
  return `${hari[t.getDay()]}, ${d} ${bulan[m - 1]} ${y}`;
}

const fmtJml = (n) => Math.round(Number(n) || 0).toLocaleString('id-ID');

// validasi tanggal nyata → 'YYYY-MM-DD' | null
function cekTanggal(thn, bln, tgl) {
  const d = new Date(thn, bln - 1, tgl);
  if (d.getFullYear() !== thn || d.getMonth() !== bln - 1 || d.getDate() !== tgl) return null;
  const ymd = `${thn}-${String(bln).padStart(2, '0')}-${String(tgl).padStart(2, '0')}`;
  if (ymd < '2020-01-01') return null;
  return ymd;
}

// Parse tanggal bebas dari chat → 'YYYY-MM-DD' | null
function parseTanggalLaporan(low) {
  if (!low) return null;
  const now = new Date();
  if (/hari\s?ini|hariini|sekarang|today/.test(low)) return ymdLokal(0);
  if (/kemarin|kemaren|yesterday/.test(low)) return ymdLokal(-1);
  let m = low.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/); // 2026-09-25
  if (m) return cekTanggal(+m[1], +m[2], +m[3]);
  m = low.match(/\b(\d{1,2})[\/\-.](\d{1,2})(?:[\/\-.](\d{2,4}))?\b/); // 25/09, 25-9-26, 25.09.2026
  if (m) {
    const thn = m[3] ? (+m[3] < 100 ? 2000 + +m[3] : +m[3]) : now.getFullYear();
    return cekTanggal(thn, +m[2], +m[1]);
  }
  const bulanMap = { januari: 1, februari: 2, maret: 3, april: 4, mei: 5, juni: 6, juli: 7, agustus: 8, agust: 8, agu: 8, ags: 8, agt: 8, september: 9, sept: 9, sep: 9, oktober: 10, okt: 10, november: 11, nov: 11, desember: 12, des: 12 };
  m = low.match(/\b(\d{1,2})\s+(januari|februari|maret|april|mei|juni|juli|agustus|agust|agu|ags|agt|september|sept|sep|oktober|okt|november|nov|desember|des)\b(?:\s+(\d{2,4}))?/); // 25 september [2026]
  if (m) {
    const thn = m[3] ? (+m[3] < 100 ? 2000 + +m[3] : +m[3]) : now.getFullYear();
    return cekTanggal(thn, bulanMap[m[2]], +m[1]);
  }
  m = low.match(/\bt(?:gl|anggal)\s*\.?\s*(\d{1,2})\b/); // tgl 25
  if (m) return cekTanggal(now.getFullYear(), now.getMonth() + 1, +m[1]);
  m = low.match(/(?:penjualan|jual|kasir|laporan|omzet)\s+(\d{1,2})\b/); // "laporan penjualan 24"
  if (m) return cekTanggal(now.getFullYear(), now.getMonth() + 1, +m[1]);
  return null;
}

// Parse RENTANG tanggal dari satu pesan → { awal, akhir } | null
// Bentuk: "1-20 september 2026", "1 s/d 20 sep 26", "01/09/2026 s/d 20/09/2026", "1/9 - 20/9"
// (masing-masing tanggal diurai ulang via parseTanggalLaporan agar aturan bulan/tahun sama)
function parseRentangTanggal(text) {
  const low = String(text || '').toLowerCase().trim();
  if (!low) return null;
  const namaBulan = '(januari|februari|maret|april|mei|juni|juli|agustus|agust|agu|ags|agt|september|sept|sep|oktober|okt|november|nov|desember|des)';
  // bentuk 1: <tgl1> <pemisah> <tgl2> <bulan> [tahun] — "1-20 september 2026"
  let m = low.match(new RegExp(`\\b(\\d{1,2})\\s*(?:-|–|s\\/d|sd|sampai|hingga)\\s*(\\d{1,2})\\s+${namaBulan}\\b(?:\\s+(\\d{2,4}))?`));
  if (m) {
    const awal = parseTanggalLaporan(`${m[1]} ${m[3]} ${m[4] || ''}`.trim());
    const akhir = parseTanggalLaporan(`${m[2]} ${m[3]} ${m[4] || ''}`.trim());
    if (awal && akhir) return awal <= akhir ? { awal, akhir } : { awal: akhir, akhir: awal };
  }
  // bentuk 2: <tgl1> <pemisah> <tgl2> (dd/mm[/yyyy]) — "01/09/2026 s/d 20/09/2026", "1/9 - 20/9"
  m = low.match(/\b(\d{1,2}[\/\-.]\d{1,2}(?:[\/\-.]\d{2,4})?)\s*(?:-|–|s\/d|sd|sampai|hingga)\s*(\d{1,2}[\/\-.]\d{1,2}(?:[\/\-.]\d{2,4})?)\b/);
  if (m) {
    const awal = parseTanggalLaporan(m[1]);
    const akhir = parseTanggalLaporan(m[2]);
    if (awal && akhir) return awal <= akhir ? { awal, akhir } : { awal: akhir, akhir: awal };
  }
  return null;
}

// Deteksi chat bebas minta laporan penjualan KASIR CP → 'YYYY-MM-DD' | null
// (null = bukan urusan fitur ini, biarkan alur lama/menu berjalan)
function deteksiLaporanKasir(text) {
  const low = String(text || '').toLowerCase().trim();
  // jangan rebut fitur lain
  if (/marketplace|\bmp\b|berita acara|stock opname|stok opname|homebase/.test(low)) return null;
  // laporan per merek (HOMMY & KIREI) punya alur sendiri
  if (/\b(hom{1,2}y|homi|kirei|kirey)\b/.test(low)) return null;
  // toko selain CP tetap pakai alur lama (Excel/scan nota); nk & kefa kini via iPos API sendiri
  if (/\b(nk|tdm|oesapa|kefa|nasional|mamaku|kefamenanu)\b/.test(low)) return null;
  const adaLap = /(laporan|rekap|\blap\b|omzet)/.test(low);
  const adaJual = /(penjualan|\bjual\b|setoran)/.test(low);
  const adaKasir = /\bkasir\b/.test(low);
  if (!adaLap && !adaJual && !adaKasir) return null;
  const tgl = parseTanggalLaporan(low);
  if (adaKasir && (adaLap || adaJual || tgl)) return tgl || ymdLokal(0);
  if ((adaLap || adaJual) && tgl) return tgl;
  if (/^kasir$/.test(low)) return ymdLokal(0);
  return null;
}

// Deteksi chat bebas minta laporan penjualan HOMMY & KIREI (per merek) → true | false
// true = buka alur laporan merek (jalankan SEBELUM deteksiLaporanKasir)
function deteksiLaporanMerek(text) {
  const low = String(text || '').toLowerCase().trim().replace(/[.!?,]+$/, '');
  const adaHomy = /\b(hom{1,2}y|homi)\b/.test(low);
  const adaKirei = /\b(kirei|kirey)\b/.test(low);
  if (!adaHomy && !adaKirei) return false;
  // jangan rebut fitur lain
  if (/marketplace|\bmp\b|berita acara|stock opname|stok opname|homebase/.test(low)) return false;
  if (/\b(nk|tdm|oesapa|kefa|nasional)\b/.test(low)) return false;
  const adaLap = /(laporan|\blap\b|rekap|penjualan|omzet|\bjual\b|setoran)/.test(low);
  if (adaLap) return true;
  // tanpa kata "laporan": hanya trigger kalau pesan memang cuma menyebut HOMMY & KIREI
  // (jangan rebut "cari homy", "harga homy murah" dsb.)
  if (!(adaHomy && adaKirei)) return false;
  const sisa = low
    .replace(/\b(hom{1,2}y|homi|kirei|kirey|dan|and)\b/g, ' ')
    .replace(/[&\s]+/g, '');
  return sisa.length === 0;
}

// Deteksi chat bebas minta laporan MARKETPLACE → true | false
// (mis. "laporan marketplace kemarin", "marketplace 25 september 2026",
//  "omzet mp minggu ini"). Jalankan SETELAH deteksiLaporanMerek.
function deteksiLaporanMarketplace(text) {
  const low = String(text || '').toLowerCase().trim().replace(/[.!?,]+$/, '');
  const adaMp = /(marketplace|\bmp\b)/.test(low);
  if (!adaMp) return false;
  // jangan rebut fitur lain
  if (/berita acara|stock opname|stok opname|homebase/.test(low)) return false;
  if (/\b(hom{1,2}y|homi|kirei|kirey|nk|tdm|oesapa|kefa|nasional)\b/.test(low)) return false;
  const adaLap = /(laporan|\blap\b|rekap|penjualan|omzet|\bjual\b|setoran)/.test(low);
  if (adaLap) return true;
  // tanpa kata "laporan": hanya trigger kalau pesan cuma "marketplace"/"mp"
  // + tanggal (mis. "mp kemarin") — bukan kalimat lain.
  const sisa = low.replace(/marketplace|\bmp\b/g, ' ').replace(/[^a-z]/g, '');
  return /^(lap|kemarin|ini|sekarang)?$/.test(sisa);
}

// ── Laporan TOKO NK (Nasional Kitchen) via iPos API sendiri ───────────────
// NK sekarang punya ipos-api INPRES2025 (jalan di mesin NK, dibaca bot lewat
// jaringan privat) — sama persis dengan CP. Semua detektor NK WAJIB menyebut toko
// ("nk"/"nasional") supaya tidak merebut laporan CP; detektor CP memang sudah
// mengabaikan pesan yang menyebut nk/tdm/oesapa/kefa/nasional. Cek NK
// SELALU sebelum CP. (tdm/oesapa tetap pakai alur lama Excel/scan nota;
// kefa kini via iPos API sendiri seperti NK.)
function deteksiTokoNk(text) {
  const low = String(text || '').toLowerCase().trim();
  return /\b(nk|nasional(\s+kitchen)?)\b/.test(low);
}

// ── Laporan TOKO KEFA (Perabot Mamaku Kefamenanu) via iPos API sendiri ──────
// Pola persis NK. Detektor KEFA WAJIB menyebut toko ("kefa"/"mamaku"/
// "kefamenanu") supaya tidak merebut laporan CP; cek KEFA SELALU sebelum CP.
function deteksiTokoKefa(text) {
  const low = String(text || '').toLowerCase().trim();
  return /\b(kefa|mamaku(\s+kefamenanu)?|kefamenanu)\b/.test(low);
}

// Deteksi chat bebas minta laporan penjualan KASIR NK → 'YYYY-MM-DD' | null
function deteksiLaporanKasirNk(text) {
  const low = String(text || '').toLowerCase().trim();
  if (!deteksiTokoNk(low)) return null;  // jangan rebut fitur lain
  if (/marketplace|\bmp\b|berita acara|stock opname|stok opname|homebase/.test(low)) return null;
  // laporan per merek (HOMMY & KIREI) punya alur sendiri
  if (/\b(hom{1,2}y|homi|kirei|kirey)\b/.test(low)) return null;
  const adaLap = /(laporan|rekap|\blap\b|omzet)/.test(low);
  const adaJual = /(penjualan|\bjual\b|setoran)/.test(low);
  const adaKasir = /\bkasir\b/.test(low);
  if (!adaLap && !adaJual && !adaKasir) return null;
  const tgl = parseTanggalLaporan(low);
  if (adaKasir && (adaLap || adaJual || tgl)) return tgl || ymdLokal(0);
  if ((adaLap || adaJual) && tgl) return tgl;
  return null;
}

// Deteksi chat bebas minta laporan penjualan KASIR KEFA → 'YYYY-MM-DD' | null
function deteksiLaporanKasirKefa(text) {
  const low = String(text || '').toLowerCase().trim();
  if (!deteksiTokoKefa(low)) return null;
  if (/marketplace|\bmp\b|berita acara|stock opname|stok opname|homebase/.test(low)) return null;
  const adaLap = /(laporan|rekap|\blap\b|omzet)/.test(low);
  const adaJual = /(penjualan|\bjual\b|setoran)/.test(low);
  const adaKasir = /\bkasir\b/.test(low);
  if (!adaLap && !adaJual && !adaKasir) return null;
  const tgl = parseTanggalLaporan(low);
  if (adaKasir && (adaLap || adaJual || tgl)) return tgl || ymdLokal(0);
  if ((adaLap || adaJual) && tgl) return tgl;
  return null;
}

  // Deteksi chat bebas minta laporan HOMMY & KIREI NK → true | false
function deteksiLaporanMerekNk(text) {
  const low = String(text || '').toLowerCase().trim().replace(/[.!?,]+$/, '');
  if (!deteksiTokoNk(low)) return false;
  const adaHomy = /\b(hom{1,2}y|homi)\b/.test(low);
  const adaKirei = /\b(kirei|kirey)\b/.test(low);
  if (!adaHomy && !adaKirei) return false;
  // jangan rebut fitur lain
  if (/marketplace|\bmp\b|berita acara|stock opname|stok opname|homebase/.test(low)) return false;
  const adaLap = /(laporan|\blap\b|rekap|penjualan|omzet|\bjual\b|setoran)/.test(low);
  if (adaLap) return true;
  // tanpa kata "laporan": hanya trigger kalau pesan memang cuma menyebut toko + merek
  if (!(adaHomy && adaKirei)) return false;
  const sisa = low
    .replace(/\b(hom{1,2}y|homi|kirei|kirey|dan|and|nk|nasional|kitchen)\b/g, ' ')
    .replace(/[&\s]+/g, '');
  return sisa.length === 0;
}

// Deteksi chat bebas minta laporan MARKETPLACE NK → true | false
function deteksiLaporanMarketplaceNk(text) {
  const low = String(text || '').toLowerCase().trim().replace(/[.!?,]+$/, '');
  if (!deteksiTokoNk(low)) return false;
  const adaMp = /(marketplace|\bmp\b)/.test(low);
  if (!adaMp) return false;
  // jangan rebut fitur lain
  if (/berita acara|stock opname|stok opname|homebase/.test(low)) return false;
  if (/\b(hom{1,2}y|homi|kirei|kirey)\b/.test(low)) return false;
  const adaLap = /(laporan|\blap\b|rekap|penjualan|omzet|\bjual\b|setoran)/.test(low);
  if (adaLap) return true;
  // tanpa kata "laporan": hanya trigger kalau pesan cuma toko + "marketplace"/"mp"
  const sisa = low.replace(/marketplace|\bmp\b/g, ' ')
    .replace(/\b(nk|nasional|kitchen)\b/g, ' ').replace(/[^a-z]/g, '');
  return /^(lap|kemarin|ini|sekarang)?$/.test(sisa);
}

// Deteksi chat bebas minta laporan HOMMY & KIREI KEFA → true | false
function deteksiLaporanMerekKefa(text) {
  const low = String(text || '').toLowerCase().trim().replace(/[.!?,]+$/, '');
  if (!deteksiTokoKefa(low)) return false;
  const adaHomy = /\b(hom{1,2}y|homi)\b/.test(low);
  const adaKirei = /\b(kirei|kirey)\b/.test(low);
  if (!adaHomy && !adaKirei) return false;
  if (/marketplace|\bmp\b|berita acara|stock opname|stok opname|homebase/.test(low)) return false;
  const adaLap = /(laporan|\blap\b|rekap|penjualan|omzet|\bjual\b|setoran)/.test(low);
  if (adaLap) return true;
  if (!(adaHomy && adaKirei)) return false;
  const sisa = low
    .replace(/\b(hom{1,2}y|homi|kirei|kirey|dan|and|kefa|mamaku|kefamenanu)\b/g, ' ')
    .replace(/[&\s]+/g, '');
  return sisa.length === 0;
}

// Deteksi chat bebas minta laporan MARKETPLACE KEFA → true | false
function deteksiLaporanMarketplaceKefa(text) {
  const low = String(text || '').toLowerCase().trim().replace(/[.!?,]+$/, '');
  if (!deteksiTokoKefa(low)) return false;
  const adaMp = /(marketplace|\bmp\b)/.test(low);
  if (!adaMp) return false;
  if (/berita acara|stock opname|stok opname|homebase/.test(low)) return false;
  if (/\b(hom{1,2}y|homi|kirei|kirey)\b/.test(low)) return false;
  const adaLap = /(laporan|\blap\b|rekap|penjualan|omzet|\bjual\b|setoran)/.test(low);
  if (adaLap) return true;
  const sisa = low.replace(/marketplace|\bmp\b/g, ' ')
    .replace(/\b(kefa|mamaku|kefamenanu)\b/g, ' ').replace(/[^a-z]/g, '');
  return /^(lap|kemarin|ini|sekarang)?$/.test(sisa);
}

// Label toko untuk laporan cabang iPos (dipakai merek + marketplace)
const LABEL_CABANG = { nk: '🏬 Nasional Kitchen (NK)', kefa: '🏪 Perabot Mamaku Kefamenanu (KEFA)' };
const LABEL_HK_TOKO = (t) => LABEL_CABANG[t] || '🏢 Central Perabot (CP)';
const jembatanToko = (t) => (t === 'nk' ? iposNk : t === 'kefa' ? iposKefa : iposBridge);
// Pesan saat API cabang belum punya endpoint laporan (KEFA 404): ubah HTTP 404
const pesanLaporanGagal = (e, toko) => {
  const msg = String((e && e.message) || e);
  if (/HTTP 404/.test(msg) && (toko === 'nk' || toko === 'kefa')) {
    return `⚠️ Fitur ini belum tersedia di API iPos ${toko === 'nk' ? 'Nasional Kitchen' : 'KEFA'} (endpoint belum ada di server ${toko === 'nk' ? 'NK' : 'KEFA'}).`;
  }
  // Laporan tanggal lampau diambil dari PC, bukan dari server Railway. Pesannya
  // harus membedakan "sedang diambil" dari "tidak ada penjualan" — kalau tidak,
  // pengguna mengira tokonya tidak menjual apa pun padahal datanya sedang jalan.
  if (e && e.kode === 'MENUNGGU_DORONG') {
    const tgl = (ymd) => { const [y, m, d] = String(ymd || '').split('-'); return d ? `${d}/${m}/${y}` : String(ymd || '-'); };
    const rentang = e.dari === e.sampai ? tgl(e.dari) : `${tgl(e.dari)} s/d ${tgl(e.sampai)}`;
    return `⏳ Laporan ${escapeMd(rentang)} sedang diambil dari iPos di komputer toko.\nData ini BUKAN kosong — mohon tunggu sebentar lalu buka lagi.`;
  }
  return `⚠️ iPos API tidak merespons: ${escapeMd(msg)}`;
};

function kbLaporanKasir(ymd, toko = 'cp') {
  const pref = toko === 'nk' ? 'jualkasirnk:' : toko === 'kefa' ? 'jualkasirkefa:' : 'jualkasir:';
  return {
    inline_keyboard: [
      [
        { text: '📅 Hari Ini', callback_data: `${pref}${ymdLokal(0)}` },
        { text: '📅 Kemarin', callback_data: `${pref}${ymdLokal(-1)}` },
      ],
      [{ text: '🔙 Menu Utama', callback_data: 'menu:main' }],
    ],
  };
}

// ── Laporan Parkir (isian manual) ─────────────────────────────────────────
// Format isian: "<parkir di komputer> <parkir stor luar>" — contoh `0 778000`.
// Boleh berawalan "parkir", boleh pakai label (komputer/luar), titik = ribuan,
// koma = pemisah. `parkir batal` = generate tanpa bagian parkir.
// return { komputer, luar } | { skip:true } | null (bukan isian parkir)
function parseParkirInput(text) {
  let t = String(text || '').trim().toLowerCase();
  if (!t) return null;
  if (/^parkir\s+(batal|skip|lewati)$/.test(t) || /^(batal|skip|lewati)$/.test(t)) return { skip: true };
  t = t.replace(/^parkir\b\s*/, '');
  t = t.replace(/\b(komputer|di|stor|luar|dan|rp|rupiah)\b/g, ' ');
  t = t.replace(/[,;:+]+/g, ' ');
  if (!/^[\d\s.]+$/.test(t.trim())) return null; // sisa harus angka saja
  const nums = (t.replace(/\./g, '').match(/\d+/g) || []).map(Number);
  if (nums.length !== 2 || nums.some((n) => !Number.isFinite(n) || n < 0)) return null;
  return { komputer: nums[0], luar: nums[1] };
}

// Apakah teks ini MENCOBA mengisi parkir? (untuk minta format ulang, jangan
// dibiarkan jatuh ke alur lain) — hanya jika diawali "parkir" atau murni angka
function cobaIsianParkir(text) {
  const t = String(text || '').trim();
  return /^parkir\b/i.test(t) || /^[\d\s.,;:+\-]+$/.test(t);
}

// ── Tombol isian parkir ───────────────────────────────────────────────────
// Tanpa tombol ini petugas harus MENGKETIK `parkir batal` / `parkir 0 0` di
// keyboard. Di lapangan itu sering salah format (spasi, titik, huruf besar) dan
// laporan tertahan karena bot menunggu isian yang benar. Tombol membuat pilihan
// yang paling sering dipakai cukup sekali tekan.
//
// `ymd` & `toko` dibawa di callback_data karena isian parkir menunggu di sesi,
// dan tombol ini bisa ditekan lama setelah pesan itu dikirim (mis. besoknya
// membuka ulang laporan). Tanpa keduanya, laporan bisa ter-generate untuk
// tanggal yang salah.
//
// Tombol "Hari Ini"/"Kemarin" TETAP disertakan: saat menunggu isian parkir,
// petugas sering baru sadar tanggalnya keliru, dan dulu tombol itu satu-satunya
// jalan memperbaikinya tanpa mengetik ulang perintah.
function kbIsianParkir(ymd, toko = 'cp') {
  const pref = toko === 'nk' ? 'jualkasirnk:' : toko === 'kefa' ? 'jualkasirkefa:' : 'jualkasir:';
  return {
    inline_keyboard: [
      [
        { text: '🚫 Tanpa Parkir', callback_data: `parkir:skip:${toko}:${ymd}` },
        { text: '0️⃣ Parkir 0 0', callback_data: `parkir:nol:${toko}:${ymd}` },
      ],
      [
        { text: '📅 Hari Ini', callback_data: `${pref}${ymdLokal(0)}` },
        { text: '📅 Kemarin', callback_data: `${pref}${ymdLokal(-1)}` },
      ],
      [{ text: '🔙 Menu Utama', callback_data: 'menu:main' }],
    ],
  };
}

async function tampilkanLaporanKasir(chatId, userId, ymd, parkir, toko = 'cp') {
  if (!bisaAksesLaporan(userId)) {
    return kirim(chatId, '🚫 Akses ditolak. Khusus staff laporan.');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(ymd || ''))) {
    return kirim(chatId, '⚠️ Format tanggal tidak dikenali. Contoh: `laporan penjualan 24/09/2026`', { parse_mode: 'Markdown' });
  }
  const tglLabel = labelTanggalYMD(ymd);
  if (ymd > ymdLokal(0)) {
    return kirim(chatId, `⚠️ Tanggal *${escapeMd(tglLabel)}* masih di masa depan.`, { parse_mode: 'Markdown', reply_markup: kbLaporanKasir(ymd, toko) });
  }
  const isNk = toko === 'nk';
  const isKefa = toko === 'kefa';
  const isIposCabang = isNk || isKefa; // toko cabang iPos sendiri (NK/KEFA)
  if (isNk && !iposNk) {
    return kirim(chatId, '⚠️ API iPos Nasional Kitchen belum dikonfigurasi.\nIsi `IPOS_NK_URL` + `IPOS_NK_KEY` di `.env` lalu restart bot.', { parse_mode: 'Markdown' });
  }
  if (isKefa && !iposKefa) {
    return kirim(chatId, '⚠️ API iPos KEFA belum dikonfigurasi.\nIsi `IPOS_KEFA_URL` + `IPOS_KEFA_KEY` di `.env` lalu restart bot.', { parse_mode: 'Markdown' });
  }
  const bridge = isNk ? iposNk : isKefa ? iposKefa : iposBridge;
  try { await bot.sendChatAction(chatId, 'typing'); } catch (e) {}

  // NK/KEFA: laporan kasir = KASSA1+KASSA2 saja. Sesi non-kasir bukan penjualan
  // kasir — minta API filter per kelompok (kasir_only=1) supaya total,
  // tunai/debit/kredit & ecer/grosir pun murni kasir, konsisten dgn iPos.
  // SEMUA toko: laporan kasir hanya boleh memuat sesi kasir. Sesi non-kasir
  // (admin/gudang yang membuat nota) tidak dihitung iPos di laporan kasir —
  // lihat catatan panjang di bawah. CP ikut dijaga karena belum pernah kena
  // HANYA KARENA KEBETULAN; filter ini terbukti tidak mengubah apa pun di
  // CP (33 hari dibandingkan: 0 berbeda, konter PROMO tetap utuh).
  let r;
  let dariBackup = null;
  // GERBANG-BACKUP-30DTK: cek STATUS_TOKO (hasil penjaga 30-detik) dulu.
  // Offline = LANGSUNG file backup lokal + header stempel (tanpa fetch
  // yang pasti gagal & lambat). Online = fetch API realtime seperti biasa.
  const jagaKasir = (typeof STATUS_TOKO !== 'undefined' && STATUS_TOKO[toko]) ? STATUS_TOKO[toko] : null;
  if (jagaKasir && jagaKasir.online === false && ymd === ymdLokal(0)) {
    const b = ambilBackupLaporan(toko, 'kasir', ymd);
    if (b) { dariBackup = b; r = b.data; }
  }
  if (!r) try {
    r = await bridge.ambilLaporanKasir(ymd, ymd, { hanyaKasir: true, fresh: ymd === ymdLokal(0) });
    // BACKUP-DATA-TERAKHIR: simpan setiap sukses (hanya timpa oleh data fresh).
    if (r && r.siap) simpanBackupLaporan(toko, 'kasir', ymd, r);
  } catch (e) {
    // API/DB mati → tampilkan backup terakhir + stempel waktu (jangan error kosong).
    const b = ambilBackupLaporan(toko, 'kasir', ymd);
    if (b) { dariBackup = b; r = b.data; }
    else return kirim(chatId, `⚠️ iPos API tidak merespons: ${escapeMd(e.message || String(e))}\n\n📦 _Belum ada data backup tersimpan untuk tanggal ini._`, { parse_mode: 'Markdown' });
  }
  if (!r || !r.siap) {
    return kirim(chatId,
      '⏳ *Data penjualan iPos masih dimuat* di server (± 2-5 menit setelah API baru di-restart).\nCoba lagi sebentar ya kak.',
      { parse_mode: 'Markdown', reply_markup: kbLaporanKasir(ymd, toko) });
  }

  const kasir = r.kasir || [];
  const total = r.total || {};
  const promo = r.promo || {}; // total konter PROMO — TERPISAH dari total CP
  const jangkauan = r.jangkauan || {};

  const isPromo = (k) => String(k.toko || '').includes('PROMO');
  const kasirCp = kasir.filter((k) => !isPromo(k));
  const kasirPromo = kasir.filter(isPromo);

  // urutan tetap sesuai kassa iPos: CP = Astrid → Salsa → Marselina-Ririn →
  // Tirsa-Tika; NK/KEFA = KASSA1 → KASSA2
  // (nama lain menyusul di belakang, diurut omzet terbesar)
  const URUTAN_KASIR = isIposCabang ? ['KASSA1', 'KASSA2'] : ['ASTRID-WINDI', 'SALSA', 'MARSELINA-RIRIN', 'TIRSA-TIKA'];
  const rankKasir = (k) => {
    const i = URUTAN_KASIR.indexOf(String(k.user || k.nama || '').toUpperCase());
    return i === -1 ? URUTAN_KASIR.length : i;
  };
  kasirCp.sort((a, b) => rankKasir(a) - rankKasir(b) || (b.omzet || 0) - (a.omzet || 0));

  // ── SESI NON-KASIR (SEMUA TOKO) ───────────────────────────────────────────
  // iPos mencatat SEMUA sesi di /api/jual, termasuk sesi admin/gudang yang
  // membuat nota. iPos sendiri TIDAK menghitung sesi itu di laporan penjualan
  // kasir. BUKTI NYATA (NK 2 Des 2026): sesi DIMAS kelompok `ADMIN_psediaan`
  // 2 nota Rp 666.000 membuat bot menampilkan Rp 55.896.000 sementara iPos
  // Rp 55.230.000 — dan Kassa1+Kassa2 (55.230.000) tidak lagi sama dengan
  // Total yang ditampilkan. Itu jenis kesalahan paling berbahaya: angkanya
  // terlihat wajar padahal salah.
  //
  // BUKAN KASUS NK SAJA: pemindaian 1 Nov - 3 Des 2026 menemukan sesi
  // non-kasir NK di 4 hari berbeda. CP & KEFA kebetulan bersih (33 hari),
  // tetapi itu hanya karena belum ada admin yang membuat nota di sana.
  // Karena itu penjagaan ini berlaku untuk KETIGA toko, bukan hanya cabang.
  //
  // Sumbernya sudah diperbaiki (agen meminta `kasir_only=1` di semua toko),
  // jadi daftar ini normalnya KOSONG. Kalau ternyata masih ada — mis. agen
  // versi lama masih jalan — angka TIDAK disembunyikan: semua sesi
  // ditampilkan apa adanya supaya daftar tetap bisa dijumlahkan ke Total,
  // lalu diberi peringatan + angka kasir bersihnya.
  const kelompokSesi = (k) => String(k.kelompok || '').toUpperCase();
  const sesiNonKasir = kasirCp.filter((k) => {
    // Kelompok kosong = info kasir tidak terbaca; jangan dituduh non-kasir.
    const g = kelompokSesi(k);
    return g && !g.startsWith('KASIR');
  });
  const omzetNonKasir = sesiNonKasir.reduce((s, k) => s + (Number(k.omzet) || 0), 0);
  // Angka yang SEHARUSNYA dilihat pengguna di iPos: total tanpa sesi non-kasir.
  // Kalau sumber sudah terfilter, omzetNonKasir = 0 dan ini sama dengan Total.
  const omzetKasirSaja = (Number(total.omzet) || 0) - omzetNonKasir;

  // NK/KEFA: kassa resminya Kassa 1 & Kassa 2. Sesi kasir LAIN tetap tidak
  // ditampilkan (mis. kasir bantu), TETAPI:
  //   - sesi non-kasir WAJIB tampil  -> Total bisa dijumlahkan dari daftarnya
  //   - kalau KASSA1/KASSA2 sendiri tidak ada, JANGAN tampilkan 2 sesi lain
  //     yang kebetulan berurutan; tampilkan apa adanya supaya tidak ada yang
  //     tersembunyi. (slice buta bisa menyembunyikan sesi beromzet besar
  //     hanya karena namanya bukan KASSA1/KASSA2.)
  // CP: seluruh kasir ditampilkan (tidak ada kassa resmi tetap).
  const kassaResmi = kasirCp.filter((k) => URUTAN_KASIR.includes(String(k.user || k.nama || '').toUpperCase()));
  const dasarTampil = isIposCabang && kassaResmi.length ? kassaResmi.slice(0, 2) : kasirCp;
  const kasirTampil = dasarTampil.concat(sesiNonKasir.filter((k) => !dasarTampil.includes(k)));

  const LABEL_TOKO = isKefa ? '🏪 Perabot Mamaku Kefamenanu (KEFA)' : isNk ? '🏬 Nasional Kitchen (NK)' : '🏢 Central Perabot (CP)';
  const LABEL_TOTAL = isKefa ? 'TOTAL KEFA' : isNk ? 'TOTAL NK' : 'TOTAL CP';
  if (!kasir.length && r.promoSiap !== false) {
    // JEBAKAN TERBURUK: daftar kasir kosong BUKAN berarti "tidak ada penjualan".
    // Bila sumbernya beku, bot dulu menjawab "😴 Tidak ada penjualan pada
    // tanggal ini." — kalimat yang salah dan berbahaya, karena penjualan bisa
    // saja ada tetapi tidak terbaca. Kebekuan harus disebut LEBIH DULU,
    // sebelum kesimpulan "tidak ada penjualan" diambil.
    const basiKosong = peringatanBasiLaporan(r, ymd, ymd);
    if (basiKosong) {
      let msgBasi = basiKosong
        + `🧾 *LAPORAN PENJUALAN KASIR*\n${LABEL_TOKO}\n📅 ${escapeMd(tglLabel)}\n${GARIS_TEBAL}\n\n`
        + `❓ *BUKAN "tidak ada penjualan"* — datanya tidak bisa dibaca, jadi jumlahnya tidak diketahui.`;
      if (jangkauan.dari) msgBasi += `\n\n📦 Data iPos tersedia: ${jangkauan.dari} s/d ${jangkauan.sampai}`;
      msgBasi += `\n\n💡 Coba lagi setelah sumber iPos tersambung kembali.`;
      return kirim(chatId, msgBasi, { parse_mode: 'Markdown', reply_markup: kbLaporanKasir(ymd, toko) });
    }
    let msg = `🧾 *LAPORAN PENJUALAN KASIR*\n${LABEL_TOKO}\n📅 ${escapeMd(tglLabel)}\n${GARIS_TEBAL}\n\n😴 Tidak ada penjualan pada tanggal ini.`;
    if (jangkauan.dari) msg += `\n\n📦 Data iPos tersedia: ${jangkauan.dari} s/d ${jangkauan.sampai}`;
    msg += `\n\n💡 Ketik: \`laporan ${isKefa ? 'kefa ' : isNk ? 'nk ' : ''}penjualan 24/09\``;
    return kirim(chatId, msg, { parse_mode: 'Markdown', reply_markup: kbLaporanKasir(ymd, toko) });
  }

  // ★ Laporan Parkir: minta isian manual dulu — baru laporan digenerate 1x lengkap
  if (!parkir) {
    updateSesi(userId, { pendingParkir: { ymd, toko } });
    return kirim(chatId,
      `🅿️ *LAPORAN PARKIR — ISI MANUAL*\n📅 ${escapeMd(tglLabel)}\n\n` +
      `Laporan penjualan sudah siap. Sebelum digenerate, isi 2 angka parkir:\n\n` +
      `*Pilih tombol di bawah* — atau ketik:\n` +
      `\`parkir [di komputer] [stor luar]\`\nContoh: \`parkir 0 778000\`\n\n` +
      `• Tidak ada parkir → tekan *0️⃣ Parkir 0 0*\n` +
      `• Tanpa bagian parkir → tekan *🚫 Tanpa Parkir*`,
      { parse_mode: 'Markdown', reply_markup: kbIsianParkir(ymd, toko) });
  }

  const lines = [];
  if (dariBackup) lines.push(headerBackup(dariBackup.diambil, isKefa ? 'KEFA' : isNk ? 'NK' : 'CP'));
  // Peringatan kebekuan: `update` = kapan SUMBER terakhir memperbarui angka.
  // Agen yang mengirim ulang laporan beku tetap terlihat "segar" dari sisi
  // kiriman, jadi kebekuan HARUS diperiksa dari isi laporan itu sendiri.
  // Hanya untuk rentang yang menyentuh hari ini — laporan tanggal lampau
  // memang tua dan lengkap, memperingatkannya hanya melatih pengguna
  // mengabaikan peringatan.
  const basiKasir = peringatanBasiLaporan(r, ymd, ymd);
  if (basiKasir) lines.push(basiKasir);
  lines.push('🧾 *LAPORAN PENJUALAN KASIR*');
  lines.push(LABEL_TOKO);
  lines.push(`📅 ${escapeMd(tglLabel)}`);
  lines.push(GARIS_TEBAL);
  lines.push('');
  const tulisKasir = (k, i) => {
    const namaTampil = String(k.user || k.nama || '-').toUpperCase();
    const login = (k.userid && String(k.userid).toUpperCase() !== namaTampil) ? ` \\(${escapeMd(k.userid)}\\)` : '';
    lines.push(`${emojiNum(i + 1)} 👤 *${escapeMd(namaTampil)}*${login}`);
    lines.push(`   🏷️ Kelompok: ${escapeMd(k.kelompok || '-')}${k.mesin ? ` | 🖥️ ${escapeMd(k.mesin)}` : ''}`);
    lines.push(`   🧾 ${k.nota} nota | 📦 ${fmtJml(k.item)} item`);
    lines.push(`   💰 *${formatRp(k.omzet)}*`);
    if (k.jam) lines.push(`   ⏰ ${escapeMd(k.jam)}`);
    lines.push('');
  };
  if (kasirTampil.length) {
    kasirTampil.forEach(tulisKasir);
  } else {
    lines.push(`😴 Tidak ada penjualan kasir ${isKefa ? 'KEFA' : isNk ? 'NK' : 'CP'}.`);
    lines.push('');
  }
  if (sesiNonKasir.length) {
    // Jangan diam. Pengguna harus tahu kenapa Total bisa berbeda dari iPos.
    lines.push(`⚠️ *${sesiNonKasir.length} sesi NON-KASIR ikut terhitung* (${formatRp(omzetNonKasir)})`);
    lines.push(`   ${sesiNonKasir.map((k) => `${escapeMd(String(k.user || '-'))} (${escapeMd(String(k.kelompok || '-'))})`).join(', ')}`);
    lines.push('   Sesi ini tidak dihitung iPos di laporan kasir.');
    lines.push('');
  }
  lines.push(GARIS_TEBAL);
  lines.push(`📊 *${LABEL_TOTAL}: ${total.nota} nota | ${fmtJml(total.item)} item*`);
  lines.push(`💰 *${formatRp(total.omzet)}*`);
  if (sesiNonKasir.length) {
    // Angka pembanding supaya Total di atas tidak pernah bertentangan dengan
    // daftar kasir. Tanpa baris ini pengguna melihat Total 55.896.000
    // sementara Kassa1+Kassa2 hanya 55.230.000 dan tidak tahu mana yang benar.
    lines.push(`✅ *Penjualan kasir tanpa non-kasir: ${formatRp(omzetKasirSaja)}* ← angka iPos`);
  }
  const fmtBayar = (n) => 'Rp. ' + (parseFloat(n) || 0).toLocaleString('id-ID');
  lines.push(`💵 Tunai: ${fmtBayar(total.tunai)}`);
  lines.push(`💳 Debit: ${fmtBayar(total.debit)}`);
  lines.push(`💳 Kredit: ${fmtBayar(total.kredit)}`);
  // subtotal per MODUL iPos: KSR = KASIR, JL = KASIR-GROSIR (di cetakan iPos = baris "Ecer"/"Grosir")
  for (const [label, tp] of [['KASIR', 'KSR'], ['KASIR-GROSIR', 'JL']]) {
    const g = (r.perTipe || {})[tp] || { nota: 0, omzet: 0 };
    lines.push(`🏷️ ${label}: ${g.nota} nota | ${fmtBayar(g.omzet)}`);
  }
  lines.push(`👥 ${kasirTampil.length - sesiNonKasir.length} kasir berjualan`);
  // Konter PROMO (DB iPos terpisah) — hanya CP; NK/KEFA tidak punya konter promo
  if (!isIposCabang) {
    if (r.promoSiap === false) {
      lines.push('');
      lines.push('⚠️ Data konter PROMO masih dimuat — coba lagi sebentar.');
    } else if (kasirPromo.length) {
      lines.push('');
      lines.push(GARIS_TEBAL);
      lines.push('🎁 *KONTER PROMO*');
      lines.push('');
      kasirPromo.forEach(tulisKasir);
      lines.push(`📊 *TOTAL PROMO: ${promo.nota} nota | ${fmtJml(promo.item)} item*`);
      lines.push(`💰 *${formatRp(promo.omzet)}*`);
      lines.push(`💵 Tunai: ${fmtBayar(promo.tunai)}`);
      lines.push(`💳 Debit: ${fmtBayar(promo.debit)}`);
      lines.push(`💳 Kredit: ${fmtBayar(promo.kredit)}`);
    } else {
      lines.push('');
      lines.push('🎁 Konter PROMO: tidak ada penjualan.');
    }
  }
  // Laporan Parkir — angka isian manual (parkir di komputer / parkir stor luar)
  if (parkir && !parkir.skip) {
    lines.push('');
    lines.push(GARIS_TEBAL);
    lines.push('🅿️ *LAPORAN PARKIR*');
    lines.push(`Periode ${escapeMd(tglLabel)}`);
    lines.push('');
    lines.push(`Parkir di Komputer : ${fmtBayar(parkir.komputer)}`);
    lines.push(`Parkir Stor Luar : ${fmtBayar(parkir.luar)}`);
    lines.push(`${GARIS_TEBAL}`);
    lines.push(`Total Parkir  ${fmtBayar(parkir.komputer + parkir.luar)}`);
  }
  // Kalimat umur data lewat modul tersendiri agar aturannya bisa diuji dan
  // tidak lagi menyesatkan saat SUMBER data yang mati (bukan transaksi baru).
  const umurLaporan = (() => {
    try { return require('./boot/umur-laporan').kalimatUmurLaporan; } catch (e) { return null; }
  })();
  const kalimatUmur = umurLaporan
    ? umurLaporan(r.update)
    : (() => {
      const u = r.update ? Math.round((Date.now() - r.update) / 60000) : null;
      if (u === null) return '';
      return `\n🕐 Update data: ${u <= 0 ? 'baru saja' : u + ' mnt lalu'}`;
    })();
  if (kalimatUmur) lines.push(kalimatUmur);
  lines.push(`💡 Ketik: \`laporan ${isKefa ? 'kefa ' : isNk ? 'nk ' : ''}penjualan 24/09\` atau /${isKefa ? 'jualkefa' : isNk ? 'kasirnk' : 'kasir'} kemarin`);
  await kirim(chatId, lines.join('\n'), { parse_mode: 'Markdown', reply_markup: kbLaporanKasir(ymd, toko) });

  // ═══ VERSI 2 (khusus NK/KEFA): format ringkas sesuai contoh user (plain text) ═══
  if (isIposCabang) {
    const rp = (n) => 'Rp. ' + (parseFloat(n) || 0).toLocaleString('id-ID');
    const v2 = [];
    v2.push('Laporan Penjualan');
    v2.push(isKefa ? 'Toko Perabot Mamaku Kefamenanu' : 'Toko Nasional Kitchen');
    v2.push(`Periode ${tglLabel}`);
    v2.push('');
    kasirTampil.forEach((k, i) => {
      const label = String(k.user || k.nama || '').toUpperCase().replace(/^KASSA\s*/, 'Kassa ');
      v2.push(`${label.startsWith('Kassa ') ? label : 'Kassa ' + (i + 1)} ${rp(k.omzet)}`);
    });
    if (sesiNonKasir.length) {
      // Sama seperti format Markdown: sebutkan, jangan sembunyikan.
      v2.push('');
      v2.push(`! ${sesiNonKasir.length} sesi NON-KASIR ikut terhitung (${rp(omzetNonKasir)})`);
      v2.push(`  ${sesiNonKasir.map((k) => `${String(k.user || '-')} (${String(k.kelompok || '-')})`).join(', ')}`);
      v2.push('  Sesi ini tidak dihitung iPos di laporan kasir.');
    }
    v2.push('');
    v2.push('Total Penjualan Keseluruhan');
    v2.push(rp(total.omzet));
    if (sesiNonKasir.length) {
      // Angka pembanding: Total di atas masih memuat sesi non-kasir, jadi
      // tanpa baris ini pengguna tidak punya angka yang cocok dengan iPos.
      v2.push('Penjualan kasir tanpa non-kasir');
      v2.push(rp(omzetKasirSaja));
    }
    v2.push('─'.repeat(45));
    v2.push('');
    v2.push(`Tunai  ${rp(total.tunai)}`);
    v2.push(`Debit  ${rp(total.debit)}`);
    v2.push(`Credit ${rp(total.kredit)}`);
    v2.push('─'.repeat(45));
    const per = r.perTipe || {};
    v2.push(`Ecer : ${rp((per.KSR || {}).omzet)}`);
    v2.push(`Grosir : ${rp((per.JL || {}).omzet)}`);
    await kirim(chatId, v2.join('\n'));
  }
  return;
}

// ── Laporan penjualan HOMMY & KIREI (per merek, rentang tanggal) ──────────
// Sumber: endpoint iPos /api/jual-merek (tbl_ikdt per item, tbl_item.merek).
// Alur: pilih tanggal AWAL → tanggal AKHIR → laporan (atau 1 pesan rentang).
function kbLaporanMerek(toko = 'cp') {
  const pref = toko === 'nk' ? 'hknk:' : toko === 'kefa' ? 'hkkefa:' : 'hk:';
  return {
    inline_keyboard: [
      [
        { text: '📅 Bulan Ini', callback_data: `${pref}ini` },
        { text: '📅 Bulan Lalu', callback_data: `${pref}lalu` },
      ],
      [
        { text: '🔁 Ganti Tanggal', callback_data: `${pref}mulai` },
        { text: '🔙 Menu Utama', callback_data: 'menu:main' },
      ],
    ],
  };
}

const PROMPT_HK_AWAL = (extra = '', toko = 'cp') =>
  `🛋️ *LAPORAN PENJUALAN HOMMY & KIREI*\n${LABEL_CABANG[toko] || '🏢 Central Perabot (CP)'}\n${GARIS_TEBAL}\n\n` +
  `📅 Ketik *TANGGAL AWAL* laporan.\n` +
  `Contoh: \`1/9\`, \`01/09/2026\`, \`1 september 2026\`, \`kemarin\`\n\n` +
  `Bisa juga sekaligus: \`laporan homy ${toko === 'cp' ? '' : toko + ' '}1-20 september 2026\`\n\n` +
  `• \`batal\` untuk keluar${extra ? `\n\n${extra}` : ''}`;

const PROMPT_HK_AKHIR = (dari, extra = '') =>
  `✅ Tanggal awal: *${escapeMd(labelTanggalYMD(dari))}*\n\n` +
  `📅 Sekarang ketik *TANGGAL AKHIR* (contoh: \`20/9/2026\`, \`20 september 2026\`, atau \`20\` untuk tanggal 20 di bulan yang sama).\n\n` +
  `• \`batal\` untuk keluar${extra ? `\n\n${extra}` : ''}`;

// Mulai alur laporan merek — teks opsional bisa langsung memuat rentang tanggal.
async function mulaiLaporanMerek(chatId, userId, teks = '', toko = 'cp') {
  if (!bisaAksesLaporan(userId)) return kirim(chatId, '🚫 Akses ditolak. Khusus staff laporan.');
  if ((toko === 'nk' || toko === 'kefa') && !jembatanToko(toko)) {
    return kirim(chatId, `⚠️ API iPos ${toko === 'nk' ? 'Nasional Kitchen' : 'KEFA'} belum dikonfigurasi.\nIsi \`IPOS_${toko === 'nk' ? 'NK' : 'KEFA'}_URL\` + \`IPOS_${toko === 'nk' ? 'NK' : 'KEFA'}_KEY\` di \`.env\` lalu restart bot.`, { parse_mode: 'Markdown' });
  }
  const t = String(teks || '').trim();
  const r = parseRentangTanggal(t);
  if (r) return tampilkanLaporanMerek(chatId, userId, r.awal, r.akhir, toko);
  if (t) {
    const satu = parseTanggalLaporan(t.toLowerCase());
    if (satu) {
      if (satu > ymdLokal(0)) {
        return kirim(chatId, PROMPT_HK_AWAL('⚠️ Tanggal itu masih di masa depan. Ketik tanggal awal lain.', toko), { parse_mode: 'Markdown', reply_markup: kbLaporanMerek(toko) });
      }
      updateSesi(userId, { pendingHK: { step: 'akhir', dari: satu, toko }, pendingParkir: null });
      return kirim(chatId, PROMPT_HK_AKHIR(satu), { parse_mode: 'Markdown', reply_markup: kbLaporanMerek(toko) });
    }
  }
  updateSesi(userId, { pendingHK: { step: 'awal', toko }, pendingParkir: null });
  return kirim(chatId, PROMPT_HK_AWAL('', toko), { parse_mode: 'Markdown', reply_markup: kbLaporanMerek(toko) });
}

// Render laporan penjualan HOMMY & KIREI untuk rentang tanggal (iPos).
async function tampilkanLaporanMerek(chatId, userId, dari, sampai, toko = 'cp') {
  if (!bisaAksesLaporan(userId)) return kirim(chatId, '🚫 Akses ditolak. Khusus staff laporan.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dari || '')) || !/^\d{4}-\d{2}-\d{2}$/.test(String(sampai || ''))) {
    return kirim(chatId, '⚠️ Format tanggal tidak dikenali.', { reply_markup: kbLaporanMerek(toko) });
  }
  const isIposCabang = toko === 'nk' || toko === 'kefa';
  const isNk = toko === 'nk';
  if (isIposCabang && !jembatanToko(toko)) {
    return kirim(chatId, `⚠️ API iPos ${toko === 'nk' ? 'Nasional Kitchen' : 'KEFA'} belum dikonfigurasi.\nIsi \`IPOS_${toko === 'nk' ? 'NK' : 'KEFA'}_URL\` + \`IPOS_${toko === 'nk' ? 'NK' : 'KEFA'}_KEY\` di \`.env\` lalu restart bot.`, { parse_mode: 'Markdown' });
  }
  const bridge = jembatanToko(toko);
  const LABEL_TOKO_HK = LABEL_HK_TOKO(toko);
  const hariIni = ymdLokal(0);
  if (dari > hariIni) {
    return kirim(chatId, `⚠️ Tanggal awal *${escapeMd(labelTanggalYMD(dari))}* masih di masa depan.\nKetik tanggal lain ya kak.`, { parse_mode: 'Markdown', reply_markup: kbLaporanMerek(toko) });
  }
  if (sampai > hariIni) sampai = hariIni; // data belum ada untuk tanggal setelah hari ini
  if (sampai < dari) {
    return kirim(chatId, `⚠️ Tanggal akhir tidak boleh sebelum tanggal awal.\nKetik ulang tanggal akhir ya kak.`, { parse_mode: 'Markdown', reply_markup: kbLaporanMerek(toko) });
  }
  const namaBulan = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
  const tglPendek = (ymd) => { const [y, m, d] = String(ymd).split('-').map(Number); return `${d} ${namaBulan[m - 1]} ${y}`; };
  const periode = dari === sampai ? tglPendek(dari) : `${tglPendek(dari)} s/d ${tglPendek(sampai)}`;
  const tunggu = await kirim(chatId, `⏳ *Menghitung laporan HOMMY & KIREI...*\n📅 ${escapeMd(periode)}`, { parse_mode: 'Markdown' });
  let r;
  let dariBackupHk = null;
  const kunciHk = `${dari}_${sampai}`;
  // GERBANG-BACKUP-30DTK: offline = langsung file lokal (periode hari ini saja).
  const jagaHk = (typeof STATUS_TOKO !== 'undefined' && STATUS_TOKO[toko]) ? STATUS_TOKO[toko] : null;
  if (jagaHk && jagaHk.online === false && dari === ymdLokal(0) && sampai === ymdLokal(0)) {
    const b0 = ambilBackupLaporan(toko, 'merek', kunciHk);
    if (b0) { dariBackupHk = b0; r = b0.data; }
  }
  if (!r) try {
    r = await bridge.ambilLaporanMerek(dari, sampai);
    if (r && r.siap) simpanBackupLaporan(toko, 'merek', kunciHk, r);
  } catch (e) {
    const b = ambilBackupLaporan(toko, 'merek', kunciHk);
    if (b) { dariBackupHk = b; r = b.data; }
    else {
      const pesan = `${pesanLaporanGagal(e, toko)}\nCoba lagi sebentar ya kak.`;
      if (tunggu && tunggu.message_id) {
        try { return await bot.editMessageText(pesan, { chat_id: chatId, message_id: tunggu.message_id, parse_mode: 'Markdown', reply_markup: kbLaporanMerek(toko) }); } catch (e2) {}
      }
      return kirim(chatId, pesan, { parse_mode: 'Markdown', reply_markup: kbLaporanMerek(toko) });
    }
  }
  if (!r || !r.siap) {
    const pesan = '⏳ *Data penjualan iPos masih dimuat* di server (± 2-5 menit setelah API di-restart).\nCoba lagi sebentar ya kak.';
    if (tunggu && tunggu.message_id) {
      try { return await bot.editMessageText(pesan, { chat_id: chatId, message_id: tunggu.message_id, parse_mode: 'Markdown', reply_markup: kbLaporanMerek(toko) }); } catch (e) {}
    }
    return kirim(chatId, pesan, { parse_mode: 'Markdown', reply_markup: kbLaporanMerek(toko) });
  }
  const data = Array.isArray(r.data) ? r.data : [];
  const ambil = (m) => data.find((x) => String(x.merek || '').toUpperCase() === m) || { merek: m, nota: 0, item: 0, omzet: 0 };
  const total = r.total || { nota: 0, item: 0, omzet: 0 };
  const rp = (n) => 'Rp. ' + Math.round(Number(n) || 0).toLocaleString('id-ID');
  const tglNota = (ymd) => { const [y, m, d] = String(ymd || '').split('-'); return d ? `${d}/${m}/${y}` : String(ymd || '-'); };
  const emoMerek = (m) => (m === 'HOMMY' ? '🛋️' : m === 'KIREI' ? '🪑' : '🏷️');
  const lines = [];
  if (dariBackupHk) lines.push(headerBackup(dariBackupHk.diambil, toko === 'nk' ? 'NK' : toko === 'kefa' ? 'KEFA' : 'CP'));
  const basiHk = peringatanBasiLaporan(r, dari, sampai);
  if (basiHk) lines.push(basiHk);
  lines.push('🛋️ *LAPORAN PENJUALAN HOMMY & KIREI*');
  lines.push(LABEL_TOKO_HK);
  lines.push(`📅 ${escapeMd(periode)}`);
  lines.push(GARIS_TEBAL);
  lines.push('');
  if (!Number(total.omzet) && !Number(total.item)) {
    lines.push('😴 Tidak ada penjualan HOMMY/KIREI pada rentang ini.');
    if (r.jangkauan && r.jangkauan.dari) lines.push(`\n📦 Data iPos tersedia: ${r.jangkauan.dari} s/d ${r.jangkauan.sampai}`);
  } else {
    const tulisMerek = (label, emoji, x) => {
      lines.push(`${emoji} *${label}*`);
      lines.push(`   🧾 ${fmtJml(x.nota)} nota | 📦 ${fmtJml(x.item)} item`);
      lines.push(`   💰 *${rp(x.omzet)}*`);
      lines.push('');
    };
    tulisMerek('HOMMY', '🛋️', ambil('HOMMY'));
    tulisMerek('KIREI', '🪑', ambil('KIREI'));
    lines.push(GARIS_TEBAL);
    lines.push('📊 *TOTAL HOMMY + KIREI*');
    lines.push(`🧾 ${fmtJml(total.nota)} nota | 📦 ${fmtJml(total.item)} item`);
    lines.push(`💰 *${rp(total.omzet)}*`);
    // ── Toko pelanggan grosir (Nasional Kitchen / Oesapa / TDM / Mamaku Kefa) ──
    // Dipisah dari total CP: total per toko + rincian tiap nota per merek,
    // lalu TOTAL TOKO PELANGGAN (bagian dari TOTAL HOMMY + KIREI di atas).
    const pel = Array.isArray(r.pelanggan) ? r.pelanggan : [];
    const tPel = r.totalPelanggan || null;
    if (pel.length) {
      lines.push('');
      lines.push(GARIS_TEBAL);
      lines.push('🏪 *PENJUALAN TOKO PELANGGAN*');
      lines.push('_grosir — rincian per nota_');
      lines.push('');
      if (!tPel || (!Number(tPel.omzet) && !Number(tPel.item))) {
        lines.push('😴 Tidak ada penjualan HOMMY/KIREI ke toko pelanggan pada rentang ini.');
      } else {
        for (const t of pel) {
          const nama = escapeMd(String(t.nama || '').toUpperCase());
          if (!t.nota) {
            lines.push(`🏬 *${nama}* — tidak ada penjualan`);
            lines.push('');
            continue;
          }
          lines.push(`🏬 *${nama}*`);
          lines.push(`   🧾 ${fmtJml(t.nota)} nota | 📦 ${fmtJml(t.item)} item`);
          for (const x of (t.perMerek || [])) {
            lines.push(`   ${emoMerek(x.merek)} ${x.merek}: ${rp(x.omzet)}`);
          }
          for (const n of (t.notaList || [])) {
            const bagian = (n.perMerek || []).map((x) => `${emoMerek(x.merek)} ${rp(x.omzet)}`).join(' | ');
            lines.push(`   📄 ${n.notransaksi} · ${tglNota(n.tanggal)}`);
            lines.push(`      ${bagian}`);
          }
          lines.push('');
        }
        lines.push(GARIS_TEBAL);
        lines.push('📊 *TOTAL TOKO PELANGGAN*');
        lines.push(`🧾 ${fmtJml(tPel.nota)} nota | 📦 ${fmtJml(tPel.item)} item`);
        for (const x of (tPel.perMerek || [])) {
          lines.push(`${emoMerek(x.merek)} ${x.merek}: ${rp(x.omzet)}`);
        }
        lines.push(`💰 *${rp(tPel.omzet)}*`);
        lines.push('_sudah termasuk di TOTAL HOMMY + KIREI di atas_');
      }
    }
    if (r.jangkauan && r.jangkauan.dari && (dari < r.jangkauan.dari || sampai > r.jangkauan.sampai)) {
      lines.push(`\n📦 Data iPos tersedia: ${r.jangkauan.dari} s/d ${r.jangkauan.sampai}`);
    }
  }
  // Kalimat umur data lewat modul tersendiri (lihat boot/umur-laporan.js).
  const umurLaporan = (() => {
    try { return require('./boot/umur-laporan').kalimatUmurLaporan; } catch (e) { return null; }
  })();
  const kalimatUmur = umurLaporan
    ? umurLaporan(r.update)
    : (() => {
      const u = r.update ? Math.round((Date.now() - r.update) / 60000) : null;
      if (u === null) return '';
      return `\n🕐 Update data: ${u <= 0 ? 'baru saja' : u + ' mnt lalu'}`;
    })();
  if (kalimatUmur) lines.push(kalimatUmur);
  lines.push(`💡 Ketik: \`laporan homy ${toko === 'cp' ? '' : toko + ' '}1-20 september 2026\``);
  const hasil = lines.join('\n');
  if (tunggu && tunggu.message_id) {
    try {
      return await bot.editMessageText(hasil, { chat_id: chatId, message_id: tunggu.message_id, parse_mode: 'Markdown', reply_markup: kbLaporanMerek(toko) });
    } catch (e) {}
  }
  return kirim(chatId, hasil, { parse_mode: 'Markdown', reply_markup: kbLaporanMerek(toko) });
}

// ── Laporan penjualan MARKETPLACE (otomatis dari iPos) ────────────────────
// Sumber: endpoint iPos /api/jual-marketplace (nota tbl_ikhd dengan
// kodesales='MARKETPLACE'). Output HARUS polos persis format laporan manual
// pemilik (tanpa emoji, tanpa Markdown) — jangan diubah tanpa izin.
// Nomor laporan (mis. 020) = urutan hari-jual marketplace bulan itu,
// dihitung API; channel WA/Shopee/TikTok/Tokopedia selalu "Rp. -" (permintaan).
const MP_GARIS = '-'.repeat(34);
const MP_RP = (n) => (Number(n) ? 'Rp. ' + Math.round(Number(n)).toLocaleString('id-ID') : 'Rp. -');

function kbLaporanMarketplace(toko = 'cp') {
  const pref = toko === 'nk' ? 'mpnk:' : toko === 'kefa' ? 'mpkefa:' : 'mp:';
  return {
    inline_keyboard: [
      [
        { text: '📅 Hari Ini', callback_data: `${pref}ini` },
        { text: '📅 Kemarin', callback_data: `${pref}lalu` },
      ],
      [
        { text: '🗓️ Pilih Tanggal', callback_data: `${pref}tanggal` },
        { text: '🔙 Menu Utama', callback_data: 'menu:main' },
      ],
    ],
  };
}

const PROMPT_MP_TANGGAL = (extra = '', toko = 'cp') =>
  `🛒 *LAPORAN MARKETPLACE*\n${LABEL_CABANG[toko] || '🏢 Central Perabot (CP)'}\n${GARIS_TEBAL}\n\n` +
  `📅 Ketik *TANGGAL* laporan.\n` +
  `Contoh: \`25/9\`, \`25 september 2026\`, \`kemarin\`, atau rentang \`1-25 september 2026\`\n\n` +
  `• \`batal\` untuk keluar${extra ? `\n\n${extra}` : ''}`;

// Mulai alur laporan marketplace — teks opsional bisa langsung memuat tanggal.
async function mulaiLaporanMarketplace(chatId, userId, teks = '', toko = 'cp') {
  if (!bisaAksesLaporan(userId)) return kirim(chatId, '🚫 Akses ditolak. Khusus staff laporan.');
  if ((toko === 'nk' || toko === 'kefa') && !jembatanToko(toko)) {
    return kirim(chatId, `⚠️ API iPos ${toko === 'nk' ? 'Nasional Kitchen' : 'KEFA'} belum dikonfigurasi.\nIsi \`IPOS_${toko === 'nk' ? 'NK' : 'KEFA'}_URL\` + \`IPOS_${toko === 'nk' ? 'NK' : 'KEFA'}_KEY\` di \`.env\` lalu restart bot.`, { parse_mode: 'Markdown' });
  }
  const t = String(teks || '').trim();
  const r = parseRentangTanggal(t);
  if (r) return tampilkanLaporanMarketplace(chatId, userId, r.awal, r.akhir, toko);
  if (t) {
    const satu = parseTanggalLaporan(t.toLowerCase());
    if (satu) {
      if (satu > ymdLokal(0)) {
        return kirim(chatId, PROMPT_MP_TANGGAL('⚠️ Tanggal itu masih di masa depan. Ketik tanggal lain.', toko), { parse_mode: 'Markdown', reply_markup: kbLaporanMarketplace(toko) });
      }
      return tampilkanLaporanMarketplace(chatId, userId, satu, satu, toko);
    }
  }
  updateSesi(userId, { pendingMP: { step: 'tanggal', toko }, pendingHK: null, pendingParkir: null });
  return kirim(chatId, PROMPT_MP_TANGGAL('', toko), { parse_mode: 'Markdown', reply_markup: kbLaporanMarketplace(toko) });
}

// Render laporan marketplace untuk tanggal/rentang — iPos, format manual persis.
async function tampilkanLaporanMarketplace(chatId, userId, dari, sampai, toko = 'cp') {
  if (!bisaAksesLaporan(userId)) return kirim(chatId, '🚫 Akses ditolak. Khusus staff laporan.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dari || '')) || !/^\d{4}-\d{2}-\d{2}$/.test(String(sampai || ''))) {
    return kirim(chatId, '⚠️ Format tanggal tidak dikenali.', { reply_markup: kbLaporanMarketplace(toko) });
  }
  const isNk = toko === 'nk';
  const isKefa = toko === 'kefa';
  if ((isNk || isKefa) && !jembatanToko(toko)) {
    return kirim(chatId, `⚠️ API iPos ${isNk ? 'Nasional Kitchen' : 'KEFA'} belum dikonfigurasi.\nIsi \`IPOS_${isNk ? 'NK' : 'KEFA'}_URL\` + \`IPOS_${isNk ? 'NK' : 'KEFA'}_KEY\` di \`.env\` lalu restart bot.`, { parse_mode: 'Markdown' });
  }
  const bridge = jembatanToko(toko);
  const hariIni = ymdLokal(0);
  if (dari > hariIni) {
    return kirim(chatId, `⚠️ Tanggal *${escapeMd(labelTanggalYMD(dari))}* masih di masa depan.\nKetik tanggal lain ya kak.`, { parse_mode: 'Markdown', reply_markup: kbLaporanMarketplace(toko) });
  }
  if (sampai > hariIni) sampai = hariIni; // data belum ada untuk tanggal setelah hari ini
  if (sampai < dari) {
    return kirim(chatId, `⚠️ Tanggal akhir tidak boleh sebelum tanggal awal.\nKetik ulang tanggal ya kak.`, { reply_markup: kbLaporanMarketplace(toko) });
  }
  const namaBulanMp = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
  const tglPanjang = (ymd) => { const [y, m, d] = String(ymd).split('-').map(Number); return `${d} ${namaBulanMp[m - 1]} ${y}`; };
  const periode = dari === sampai ? tglPanjang(dari) : `${tglPanjang(dari)} s/d ${tglPanjang(sampai)}`;
  const tunggu = await kirim(chatId, `⏳ Mengambil laporan marketplace ${escapeMd(periode)} dari iPos...`);
  let r;
  let dariBackupMp = null;
  const kunciMp = `${dari}_${sampai}`;
  // GERBANG-BACKUP-30DTK: offline = langsung file lokal (periode hari ini saja).
  const jagaMp = (typeof STATUS_TOKO !== 'undefined' && STATUS_TOKO[toko]) ? STATUS_TOKO[toko] : null;
  if (jagaMp && jagaMp.online === false && dari === ymdLokal(0) && sampai === ymdLokal(0)) {
    const b0 = ambilBackupLaporan(toko, 'marketplace', kunciMp);
    if (b0) { dariBackupMp = b0; r = b0.data; }
  }
  if (!r) try {
    r = await bridge.ambilLaporanMarketplace(dari, sampai);
    if (r && r.siap) simpanBackupLaporan(toko, 'marketplace', kunciMp, r);
  } catch (e) {
    const b = ambilBackupLaporan(toko, 'marketplace', kunciMp);
    if (b) { dariBackupMp = b; r = b.data; }
    else {
      const pesan = `${pesanLaporanGagal(e, toko)}\nCoba lagi sebentar ya kak.`;
      if (tunggu && tunggu.message_id) {
        try { return await bot.editMessageText(pesan, { chat_id: chatId, message_id: tunggu.message_id, parse_mode: 'Markdown', reply_markup: kbLaporanMarketplace(toko) }); } catch (editError) {}
      }
      return kirim(chatId, pesan, { parse_mode: 'Markdown', reply_markup: kbLaporanMarketplace(toko) });
    }
  }
  if (!r || !r.siap) {
    const pesan = '⏳ *Data penjualan iPos masih dimuat* di server (± 2-5 menit setelah API di-restart).\nCoba lagi sebentar ya kak.';
    if (tunggu && tunggu.message_id) {
      try { return await bot.editMessageText(pesan, { chat_id: chatId, message_id: tunggu.message_id, parse_mode: 'Markdown', reply_markup: kbLaporanMarketplace(toko) }); } catch (editError) {}
    }
    return kirim(chatId, pesan, { parse_mode: 'Markdown', reply_markup: kbLaporanMarketplace(toko) });
  }
  const tokoMp = Array.isArray(r.toko) ? r.toko : [];
  const omzetTokoMp = (re) => {
    const t = tokoMp.find((x) => re.test(String(x.nama || '')));
    return t ? Number(t.omzet) || 0 : 0;
  };
  const c = r.central || { nota: 0, omzet: 0, tunai: 0, debit: 0, notas: [] };
  const nomor = String(Math.max(0, Number(r.nomor) || 0)).padStart(3, '0');
  const notas = Array.isArray(c.notas) ? c.notas : [];
  const jl = notas.filter((n) => n.tipe === 'JL');
  const ksr = notas.filter((n) => n.tipe !== 'JL');
  // ── TOTAL OMZET YANG BENAR ──────────────────────────────────────────────
  // Bentuk respons iPos BERBEDA antar toko (dibuktikan dari respons mentah):
  //   CP        : omzet ada di `central`, `toko[]` = toko pasangan (omzet 0).
  //   NK / KEFA : `central` SELALU kosong (nota/omzet/tunai = 0), omzet asli
  //               ada di `toko[]`. `r.total` juga 0.
  // Dulu tampilan memakai `c.omzet`/`r.total` untuk semua toko, sehingga NK
  // melaporkan Rp 0 padahal ada penjualan Rp 45.911.500 (30 hari). Sekarang
  // dijumlahkan dari `toko[]` bila `central` kosong.
  const sumTokoMp = tokoMp.reduce((s, x) => s + (Number(x.omzet) || 0), 0);
  const centralOmzet = Number(c.omzet) || 0;
  const totalResmi = Number(r.total) || 0;
  const totalOmzetMp = (isNk || isKefa)
    ? (totalResmi || centralOmzet || sumTokoMp)
    : (totalResmi || centralOmzet);
  // Rincian tunai/debit/nota hanya ada kalau iPos mengirim `central`.
  // Kalau tidak ada, JANGAN tampilkan "Rp 0" (itu menyesatkan) — katakan terus terang.
  const adaRincianMp = (Number(c.nota) || 0) > 0 || notas.length > 0;
  const lines = [];
  if (dariBackupMp) lines.push(headerBackup(dariBackupMp.diambil, toko === 'nk' ? 'NK' : toko === 'kefa' ? 'KEFA' : 'CP'));
  const basiMp = peringatanBasiLaporan(r, dari, sampai);
  if (basiMp) lines.push(basiMp);
  if (isNk || isKefa) {
    // NK/KEFA: tidak ada toko pasangan — cukup baris toko sendiri (format manual sama)
    lines.push(`Total Penjualan Marketplace ${isNk ? 'Nasional Kitchen' : 'Perabot Mamaku Kefamenanu'} Periode ${periode}`);
    lines.push('');
    lines.push(`Toko ${isNk ? 'Nasional Kitchen' : 'Perabot Mamaku Kefamenanu'} ${MP_RP(totalOmzetMp)}`);
  } else {
    lines.push(`Total Penjualan Marketplace Perabot Mama Periode ${periode}`);
    lines.push('');
    lines.push(`Toko Perabot Mama Oesapa ${MP_RP(omzetTokoMp(/OESAPA/i))}`);
    lines.push(`Toko Perabot Mama TDM ${MP_RP(omzetTokoMp(/TDM/i))}`);
    lines.push(`Toko Central Perabot ${MP_RP(c.omzet)}`);
  }
  lines.push(MP_GARIS);
  lines.push(`Penjualan via WA : ${MP_RP(totalOmzetMp)}`);
  lines.push('Penjualan via Shopee: Rp. -');
  lines.push('Penjualan via Tiktok Shop: Rp. -');
  lines.push('Penjualan via Tokopedia : Rp. -');
  lines.push('');
  lines.push(`Total Penjualan : ${MP_RP(totalOmzetMp)}`);
  lines.push(MP_GARIS);
  if (adaRincianMp) {
    lines.push(`Tunai/CASH ${MP_RP(c.tunai)}`);
    lines.push(`Debit/TF ${MP_RP(c.debit)}`);
  } else if (totalOmzetMp > 0) {
    // Omzet ada, tapi iPos tidak mengirim rincian pembayaran untuk toko ini.
    lines.push('Tunai/CASH : (rincian tidak dikirim iPos untuk toko ini)');
    lines.push('Debit/TF   : (rincian tidak dikirim iPos untuk toko ini)');
  } else {
    lines.push(`Tunai/CASH ${MP_RP(0)}`);
    lines.push(`Debit/TF ${MP_RP(0)}`);
  }
  if (jl.length || ksr.length) {
    lines.push('');
    const baris = (n) => `- Nomor Nota ${nomor} (${n.notransaksi})`;
    for (const n of jl) lines.push(baris(n));
    if (jl.length && ksr.length) lines.push(''); // pemisah nota JL (grosir) vs KSR
    for (const n of ksr) lines.push(baris(n));
  }
  // polos tanpa parse_mode & tanpa tombol — persis format laporan manual
  if (tunggu && tunggu.message_id) {
    try { return await bot.editMessageText(lines.join('\n'), { chat_id: chatId, message_id: tunggu.message_id }); } catch (editError) {}
  }
  return kirim(chatId, lines.join('\n'));
}

// ════════════════════════════════════════════════════════════════
//   8. BERITA ACARA & STOCK OPNAME HELPERS
// ════════════════════════════════════════════════════════════════

function simpanStockOpname(tokoKode, data) {
  if (!STOCKOPNAME[tokoKode]) STOCKOPNAME[tokoKode] = [];
  STOCKOPNAME[tokoKode].push({
    timestamp: Date.now(),
    tanggal: getTanggalSlash(false),
    data: data,
  });
  saveJSON(CONFIG.paths.stockopname, STOCKOPNAME);
}

function simpanBeritaAcara(tokoKode, data) {
  if (!BERITA_ACARA[tokoKode]) BERITA_ACARA[tokoKode] = [];
  BERITA_ACARA[tokoKode].push({
    timestamp: Date.now(),
    nomorBA: data.nomorBA,
    tanggal: data.tanggal,
    data: data,
  });
  saveJSON(CONFIG.paths.beritaacara, BERITA_ACARA);
}

function generateNomorBA(tokoKode) {
  const d = getJakartaDate();
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const history = BERITA_ACARA[tokoKode] || [];
  const tanggalHariIni = `${yyyy}-${mm}-${dd}`;
  const baHariIni = history.filter(h => {
    const hDate = new Date(h.timestamp);
    const hStr = `${hDate.getFullYear()}-${String(hDate.getMonth()+1).padStart(2,'0')}-${String(hDate.getDate()).padStart(2,'0')}`;
    return hStr === tanggalHariIni;
  });
  const urutan = baHariIni.length + 1;
  return `BA-${yyyy}${mm}-${dd}${urutan > 1 ? '-' + urutan : ''}`;
}

// ════════════════════════════════════════════════════════════════
//   8B. SHARED STOCK OPNAME HELPERS (Multi-User + Barang Baru + Foto)
// ════════════════════════════════════════════════════════════════

// Data SO kosong untuk satu toko, dengan masa berlaku 7x24 jam sejak `mulai`.
// Mengubah 'DD/MM/YYYY' menjadi milidetik (awal hari, WITA). Mengembalikan NaN
// bila tidak bisa dibaca — dipakai hanya untuk memulihkan tanggal sesi data lama.
function tanggalKeMs(tanggal) {
  const m = String(tanggal == null ? '' : tanggal).trim()
    .match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (!m) return NaN;
  const ms = Date.parse(`${m[3]}-${m[2]}-${m[1]}T00:00:00+08:00`);
  return Number.isFinite(ms) ? ms : NaN;
}

function buatSharedKosong(mulai) {
  const t = Number.isFinite(Number(mulai)) ? Number(mulai) : Date.now();
  return {
    tanggal: formatTanggalDariMs(t),   // tanggal MULAI sesi
    sesiMulai: t,
    sesiBerakhir: t + SEMINGGU_MS,
    sesiAktif: false,
    racks: {},
    usersAktif: {},
    barangBaru: [],
  };
}

function getSOShared(tokoKode) {
  if (!SO_SHARED[tokoKode]) {
    SO_SHARED[tokoKode] = buatSharedKosong(Date.now());
  }

  const shared = SO_SHARED[tokoKode];

  // Data lama (sebelum sesi mingguan) belum punya sesiMulai/sesiBerakhir. Isi
  // otomatis TANPA menghapus data yang sudah ada. Sesi dimulai dari tanggal data
  // lama itu sendiri (bila ada), supaya rentang sesi cocok dengan tanggal entri
  // dan petugas yang sudah tercatat tetap bisa dipilih.
  if (!Number.isFinite(Number(shared.sesiMulai)) || !Number.isFinite(Number(shared.sesiBerakhir))) {
    let mulai = Number(shared.sesiMulai);
    if (!Number.isFinite(mulai)) mulai = tanggalKeMs(shared.tanggal);
    if (!Number.isFinite(mulai)) mulai = Date.now();
    shared.sesiMulai = mulai;
    shared.sesiBerakhir = Number.isFinite(Number(shared.sesiBerakhir))
      ? Number(shared.sesiBerakhir)
      : mulai + SEMINGGU_MS;
    if (!shared.tanggal) shared.tanggal = formatTanggalDariMs(mulai);
    saveJSON(CONFIG.paths.soShared, SO_SHARED);
  }

  // Sesi berakhir HANYA bila benar-benar lewat batas 7x24 jam (atau admin
  // menekan Reset). Pergantian tanggal TIDAK lagi mereset apa pun — itulah inti
  // perbaikannya: SO hari ini bisa dilanjutkan besok dan beberapa hari ke depan.
  if (Date.now() > Number(shared.sesiBerakhir)) {
    backupSOShared(tokoKode);
    SO_SHARED[tokoKode] = buatSharedKosong(Date.now());
    saveJSON(CONFIG.paths.soShared, SO_SHARED);
  }

  // Pastikan barangBaru array ada
  if (!SO_SHARED[tokoKode].barangBaru) SO_SHARED[tokoKode].barangBaru = [];

  return SO_SHARED[tokoKode];
}

function backupSOShared(tokoKode) {
  const shared = SO_SHARED[tokoKode];
  if (!shared || Object.keys(shared.racks || {}).length === 0) return;
  
  if (!STOCKOPNAME[tokoKode]) STOCKOPNAME[tokoKode] = [];
  STOCKOPNAME[tokoKode].push({
    timestamp: Date.now(),
    tanggal: shared.tanggal,
    sharedData: JSON.parse(JSON.stringify(shared)),
  });
  saveJSON(CONFIG.paths.stockopname, STOCKOPNAME);
}

function saveShared() {
  saveJSON(CONFIG.paths.soShared, SO_SHARED);
}

function joinSesiSO(tokoKode, userId, namaPetugas, petugas, rak, jamMulai) {
  const shared = getSOShared(tokoKode);
  shared.sesiAktif = true;
  shared.usersAktif[String(userId)] = {
    nama: namaPetugas,
    petugas: petugas,
    rakAktif: rak,
    jamMulai: jamMulai,
    lastActive: Date.now(),
  };
  if (!shared.racks[rak]) {
    shared.racks[rak] = { items: {}, createdBy: String(userId), createdAt: Date.now() };
  }
  saveShared();
}

function updateUserRakSO(tokoKode, userId, rakBaru) {
  const shared = getSOShared(tokoKode);
  if (shared.usersAktif[String(userId)]) {
    shared.usersAktif[String(userId)].rakAktif = rakBaru;
    shared.usersAktif[String(userId)].lastActive = Date.now();
  }
  if (!shared.racks[rakBaru]) {
    shared.racks[rakBaru] = { items: {}, createdBy: String(userId), createdAt: Date.now() };
  }
  saveShared();
}

function leaveSesiSO(tokoKode, userId) {
  const shared = getSOShared(tokoKode);
  delete shared.usersAktif[String(userId)];
  if (Object.keys(shared.usersAktif).length === 0) {
    shared.sesiAktif = false;
  }
  saveShared();
}

function getAllUsersAktif(tokoKode) {
  const shared = getSOShared(tokoKode);
  return shared.usersAktif || {};
}

function getAllRacks(tokoKode) {
  const shared = getSOShared(tokoKode);
  return shared.racks || {};
}

// Identitas petugas untuk Stock Opname.
// Satu HP toko dipakai bergantian dengan SATU akun Telegram, jadi userId TIDAK
// bisa dipakai membedakan orang: 114 entri di data produksi hanya punya 1 userId
// tetapi memuat 2 nama petugas. Yang membedakan orang adalah namaPetugas.
// Dinormalkan karena data asli memuat "ibu fitri dan intan" DAN "Ibu fitri dan
// intan" - perbandingan persis akan memecah satu orang menjadi dua.
function kunciPetugas(nama) {
  return String(nama == null ? '' : nama)
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

// Samakan ejaan nama petugas ke ejaan yang SUDAH ADA di data.
//
// Kasus nyata: petugas mengetik "dimas" padahal sebelumnya sudah terdaftar
// "Dimas". `kunciPetugas` sudah menganggap keduanya orang yang sama untuk
// pencocokan, tetapi nama yang TERSIMPAN tetap apa adanya, sehingga laporan
// Excel memecah satu orang menjadi dua baris ("Petugas 1: dimas",
// "Petugas 2: Dimas"). Fungsi ini mengembalikan ejaan lama yang sudah ada
// supaya tidak muncul nama kembar.
//
// Bila nama belum pernah ada, dipakai nama yang sudah dirapikan spasinya.
function samakanNamaPetugas(nama, daftar) {
  const rapi = String(nama == null ? '' : nama).trim().replace(/\s+/g, ' ');
  if (!rapi) return '';
  const kunci = kunciPetugas(rapi);
  const cocok = (Array.isArray(daftar) ? daftar : [])
    .filter((p) => p && p.nama && kunciPetugas(p.nama) === kunci);
  if (!cocok.length) return rapi;
  // Pilih ejaan yang paling akhir dipakai; bila seri, yang namanya paling rapi
  // (bukan huruf besar semua) supaya tampilan konsisten.
  cocok.sort((a, b) => {
    const selisih = (Number(b.terakhir) || 0) - (Number(a.terakhir) || 0);
    if (selisih !== 0) return selisih;
    const aKapital = a.nama === a.nama.toUpperCase() ? 1 : 0;
    const bKapital = b.nama === b.nama.toUpperCase() ? 1 : 0;
    return aKapital - bKapital;
  });
  return cocok[0].nama;
}

// Daftar semua petugas yang tercatat di SO toko ini PADA HARI INI SAJA —
// yang sedang online maupun yang sudah offline — untuk tombol pilihan.
//
// Sumbernya:
//   1. usersAktif  -> petugas yang sedang bergabung sekarang (online)
//   2. racks       -> nama pada setiap entri hasil hitung hari ini (offline)
//   3. riwayat STOCKOPNAME -> HANYA sesi yang tanggalnya sama dengan hari ini
//      (mis. sesi yang di-reset lalu dimulai lagi hari ini)
//
// Sesi dari hari-hari sebelumnya SENGAJA TIDAK diambil. Dulu ikut diambil
// sehingga daftar penuh nama lama yang sudah tidak bertugas (Domas, Astrid oka,
// Tri kusworo, dst.) dan menyulitkan pemilihan.
//
// Nama disatukan dengan kunciPetugas supaya "Dimas" dan "dimas" jadi satu.
function getDaftarPetugasSO(tokoKode) {
  // getSOShared bisa mengembalikan undefined untuk toko yang tidak dikenal
  // (mis. data belum dimuat). Jangan sampai melempar — daftar cukup kosong.
  const shared = getSOShared(tokoKode) || {};
  const peta = new Map();
  // Tanggal acuan = tanggal MULAI sesi SO toko ini (sudah dinormalkan getSOShared).
  const tanggalMulaiSesi = (shared && shared.tanggal) || getTanggalSlash(false);

  const catat = (nama, online, rakAktif, waktu) => {
    const rapi = String(nama == null ? '' : nama).trim().replace(/\s+/g, ' ');
    if (!rapi) return;
    const kunci = kunciPetugas(rapi);
    if (!kunci) return;
    const ada = peta.get(kunci);
    if (!ada) {
      peta.set(kunci, { nama: rapi, online: !!online, rakAktif: rakAktif || null, terakhir: Number(waktu) || 0 });
      return;
    }
    if (online && !ada.online) {
      ada.online = true;
      ada.nama = rapi;              // ejaan petugas yang sedang aktif diutamakan
      ada.rakAktif = rakAktif || ada.rakAktif;
    }
    ada.terakhir = Math.max(ada.terakhir, Number(waktu) || 0);
  };

  // 1. Sedang online.
  Object.values(shared.usersAktif || {}).forEach((u) => {
    const daftarNama = (u && Array.isArray(u.petugas) && u.petugas.length) ? u.petugas : [u && u.nama];
    daftarNama.forEach((n) => catat(n, true, u && u.rakAktif, u && u.lastActive));
  });

  // 2. Pernah input (nama pada entri).
  Object.values(shared.racks || {}).forEach((rd) => {
    Object.values((rd && rd.items) || {}).forEach((id) => {
      ((id && id.entries) || []).forEach((e) => catat(e && e.namaPetugas, false, null, e && e.timestamp));
    });
  });

  // 3. Riwayat SO — HANYA dari sesi yang sedang berjalan.
  // Sesi hari-hari SEBELUMNYA (yang sudah selesai/direset) tidak dipakai: daftar
  // jadi penuh nama lama yang sudah tidak bertugas dan menyulitkan pemilihan.
  //
  // Sejak SO berlaku 1 minggu, patokannya bukan lagi "tanggal hari ini" tetapi
  // rentang sesi: sesi yang tanggal mulainya sama dengan tanggal mulai sesi aktif.
  // Dengan begitu petugas hari ke-2/ke-3 tetap muncul sampai sesi berakhir.
  const riwayat = Array.isArray(STOCKOPNAME[tokoKode]) ? STOCKOPNAME[tokoKode] : [];
  riwayat.forEach((sesi) => {
    const sd = sesi && sesi.sharedData;
    if (!sd) return;
    // Tanggal sesi bisa tersimpan di sesi.tanggal atau di sharedData.tanggal.
    const tanggalSesi = sesi.tanggal || sd.tanggal;
    if (String(tanggalSesi || '') !== String(tanggalMulaiSesi)) return;
    Object.values(sd.usersAktif || {}).forEach((u) => {
      const daftarNama = (u && Array.isArray(u.petugas) && u.petugas.length) ? u.petugas : [u && u.nama];
      daftarNama.forEach((n) => catat(n, false, null, sesi.timestamp));
    });
    Object.values(sd.racks || {}).forEach((rd) => {
      Object.values((rd && rd.items) || {}).forEach((id) => {
        ((id && id.entries) || []).forEach((e) => catat(e && e.namaPetugas, false, null, sesi.timestamp));
      });
    });
  });

  const hasil = [...peta.values()];
  // Online dulu (biar cepat dipilih), lalu yang paling akhir dipakai.
  hasil.sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    const selisih = (Number(b.terakhir) || 0) - (Number(a.terakhir) || 0);
    if (selisih !== 0) return selisih;
    return String(a.nama).localeCompare(String(b.nama), 'id');
  });
  return hasil;
}

function tambahInputSO(tokoKode, rak, kodeBarang, userId, namaPetugas, qty, jenis) {
  const shared = getSOShared(tokoKode);
  if (!shared.racks[rak]) {
    shared.racks[rak] = { items: {}, createdBy: String(userId), createdAt: Date.now() };
  }
  if (!shared.racks[rak].items[kodeBarang]) {
    shared.racks[rak].items[kodeBarang] = { entries: [] };
  }
  
  // `rak` DISIMPAN di entri, bukan hanya diambil dari nama key saat membaca.
  // Alasannya: hitungTotalSO() mengelompokkan per rak. Kalau rak hanya berasal dari
  // key, setiap pembaca WAJIB ingat menambahkannya; satu pembaca yang lupa membuat
  // entri dari dua rak berbeda tergabung dan qty salah satu rak HILANG
  // (terbukti: 10 + 7 di dua rak menjadi 7, bukan 17).
  shared.racks[rak].items[kodeBarang].entries.push({
    userId: String(userId),
    namaPetugas: namaPetugas,
    qty: qty,
    jenis: jenis,
    rak: rak,
    jamInput: getJamSekarang(),
    tanggal: formatTanggalDariMs(Date.now()),
    timestamp: Date.now(),
  });
  
  if (shared.usersAktif[String(userId)]) {
    shared.usersAktif[String(userId)].lastActive = Date.now();
  }
  
  saveShared();
  if (typeof triggerBackupAfterEvent === 'function') triggerBackupAfterEvent(tokoKode);
}

// Menghitung total satu barang dari daftar entri.
//
// Sesi SO kini berjalan seminggu, jadi barang yang sama bisa dihitung lebih dari
// sekali di hari berbeda. Aturan yang dipilih pemilik:
//
//   - ANTAR HARI  : dipakai HARI TERAKHIR saja. 10 PCS Senin lalu 8 PCS Kamis
//                   menghasilkan 8, bukan 18 — supaya stok tidak dobel ketika
//                   barang dihitung ulang karena ada yang terjual.
//   - DALAM 1 HARI: DIJUMLAH. Tri input 2 lalu 4 di hari yang sama tetap 6,
//                   sesuai perilaku yang sudah disetujui sebelumnya.
//
// Pengelompokan per JENIS (fisik/gudang) supaya hitungan gudang tidak
// menghapus hitungan fisik, dan per RAK supaya dua rak berbeda tetap dijumlah.
// `adaHitungUlang` dipakai layar untuk menandai entri hari lama yang angkanya
// sudah digantikan (entri tetap ditampilkan, tidak dihapus).
function hitungTotalSO(entries) {
  const hasil = { fisik: 0, gudang: 0, total: 0, adaHitungUlang: false };
  const daftar = Array.isArray(entries) ? entries : [];

  // Kumpulkan per jenis -> per rak -> per tanggal.
  const perJenis = { fisik: new Map(), gudang: new Map() };
  daftar.forEach((e) => {
    if (!e) return;
    const jenis = String(e.jenis || '').toLowerCase() === 'fisik' ? 'fisik' : 'gudang';
    const rak = String(e.rak == null ? '' : e.rak);
    const tgl = tanggalEntri(e);
    const qty = Number(e.qty);
    if (!Number.isFinite(qty)) return;
    const petaRak = perJenis[jenis];
    if (!petaRak.has(rak)) petaRak.set(rak, new Map());
    const petaTgl = petaRak.get(rak);
    petaTgl.set(tgl, (petaTgl.get(tgl) || 0) + qty);
  });

  ['fisik', 'gudang'].forEach((jenis) => {
    perJenis[jenis].forEach((petaTgl) => {
      // Tanggal diurutkan; yang terakhir menang. Tanggal kosong dianggap paling
      // tua supaya entri tanpa keterangan tidak menimpa entri yang jelas.
      const tanggal = [...petaTgl.keys()].sort((a, b) => {
        if (!a && b) return -1;
        if (a && !b) return 1;
        // DD/MM/YYYY -> YYYYMMDD agar urutan leksikal = urutan tanggal.
        const kunci = (t) => {
          const m = String(t || '').match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
          return m ? `${m[3]}${m[2]}${m[1]}` : String(t || '');
        };
        return kunci(a).localeCompare(kunci(b));
      });
      if (tanggal.length > 1) hasil.adaHitungUlang = true;
      const terakhir = tanggal[tanggal.length - 1];
      if (terakhir === undefined) return;
      hasil[jenis] += petaTgl.get(terakhir);
    });
  });

  hasil.total = hasil.fisik + hasil.gudang;
  return hasil;
}


// Menandai entri yang angkanya SUDAH DIGANTIKAN oleh hitungan di hari yang lebih
// baru. Entri tetap ditampilkan (tidak dihapus) - petugas hanya perlu tahu mana
// yang dipakai untuk total. Aturannya sama dengan hitungTotalSO: per jenis + per
// rak, tanggal terakhir menang.
//
// Mengembalikan array boolean sejajar dengan `entries`.
function tandaiHitungUlangSO(entries) {
  const daftar = Array.isArray(entries) ? entries : [];
  const kunciTanggal = (t) => {
    const m = String(t || '').match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    return m ? `${m[3]}${m[2]}${m[1]}` : String(t || '');
  };
  const kunciGrup = (e) => {
    const jenis = String(e.jenis || '').toLowerCase() === 'fisik' ? 'fisik' : 'gudang';
    return jenis + '\u0000' + String(e.rak == null ? '' : e.rak);
  };

  // Kunci grup -> tanggal terakhir yang menang.
  const terakhir = new Map();
  daftar.forEach((e) => {
    if (!e) return;
    const grup = kunciGrup(e);
    const nilai = kunciTanggal(tanggalEntri(e));
    const ada = terakhir.get(grup);
    if (ada === undefined || nilai > ada) terakhir.set(grup, nilai);
  });

  return daftar.map((e) => {
    if (!e) return false;
    const maks = terakhir.get(kunciGrup(e));
    if (maks === undefined) return false;
    return kunciTanggal(tanggalEntri(e)) < maks;
  });
}

function editQtyItemSO(tokoKode, rak, kodeBarang, entryIndex, newQty) {
  const shared = getSOShared(tokoKode);
  const rackData = shared.racks[rak];
  if (!rackData || !rackData.items[kodeBarang]) return false;
  
  const entries = rackData.items[kodeBarang].entries;
  if (entryIndex < 0 || entryIndex >= entries.length) return false;
  
  if (newQty <= 0) {
    entries.splice(entryIndex, 1);
    if (entries.length === 0) {
      delete rackData.items[kodeBarang];
    }
  } else {
    entries[entryIndex].qty = newQty;
    entries[entryIndex].jamInput = getJamSekarang() + ' (edited)';
  }
  
  saveShared();
  if (typeof triggerBackupAfterEvent === 'function') triggerBackupAfterEvent(tokoKode);
  return true;
}

function hapusItemSO(tokoKode, rak, kodeBarang) {
  const shared = getSOShared(tokoKode);
  if (!shared.racks[rak]) return false;
  if (!shared.racks[rak].items[kodeBarang]) return false;
  
  delete shared.racks[rak].items[kodeBarang];
  saveShared();
  if (typeof triggerBackupAfterEvent === 'function') triggerBackupAfterEvent(tokoKode);
  return true;
}

function tambahQtyItemSO(tokoKode, rak, kodeBarang, userId, namaPetugas, tambahQty, jenis) {
  const shared = getSOShared(tokoKode);
  if (!shared.racks[rak] || !shared.racks[rak].items[kodeBarang]) {
    tambahInputSO(tokoKode, rak, kodeBarang, userId, namaPetugas, tambahQty, jenis);
    return;
  }

  // SETIAP input adalah entri tersendiri.
  //
  // Dulu fungsi ini mencari entri lama (userId + jenis, lalu juga namaPetugas)
  // dan MENGGABUNG qty ke entri itu, sambil menimpa jamInput menjadi
  // "... (updated)". Akibatnya dua input berbeda waktu dari petugas yang sama
  // tampil sebagai satu baris dengan qty hasil penjumlahan, dan jam input
  // aslinya hilang — padahal yang dibutuhkan justru rincian per entry per qty
  // beserta jam:menit masing-masing.
  //
  // Karena itu entri selalu ditambahkan baru. Rekap tidak terpengaruh: semua
  // pembaca (getBarangDiSemuaRak, getTotalBarangSemuaRak, export Excel, layar
  // rekap) menjumlahkan e.qty, sehingga totalnya tetap sama.
  shared.racks[rak].items[kodeBarang].entries.push({
    userId: String(userId),
    namaPetugas: namaPetugas,
    qty: tambahQty,
    jenis: jenis,
    rak: rak,
    jamInput: getJamSekarang(),
    tanggal: formatTanggalDariMs(Date.now()),
    timestamp: Date.now(),
  });

  saveShared();
  if (typeof triggerBackupAfterEvent === 'function') triggerBackupAfterEvent(tokoKode);
}

function getBarangDiRak(tokoKode, rak) {
  const shared = getSOShared(tokoKode);
  if (!shared.racks[rak]) return {};
  return shared.racks[rak].items || {};
}

function getBarangDiSemuaRak(tokoKode, kodeBarang) {
  const shared = getSOShared(tokoKode);
  const result = [];
  
  Object.entries(shared.racks || {}).forEach(([rakName, rackData]) => {
    const itemData = rackData.items[kodeBarang];
    if (itemData && itemData.entries.length > 0) {
      // Aturan total yang sama dengan rekap & laporan (lihat hitungTotalSO):
      // antar hari dipakai hari terakhir, di dalam hari dijumlahkan.
      const entries = itemData.entries.map(e => ({ ...e, rak: rakName }));
      const t = hitungTotalSO(entries);
      result.push({
        rak: rakName,
        entries: itemData.entries,
        totalFisik: t.fisik,
        totalGudang: t.gudang,
        total: t.total,
        adaHitungUlang: t.adaHitungUlang,
      });
    }
  });
  
  return result;
}

function getTotalBarangSemuaRak(tokoKode, kodeBarang) {
  const raks = getBarangDiSemuaRak(tokoKode, kodeBarang);
  let totalFisik = 0, totalGudang = 0;
  raks.forEach(r => {
    totalFisik += r.totalFisik;
    totalGudang += r.totalGudang;
  });
  return { totalFisik, totalGudang, total: totalFisik + totalGudang, raks };
}

function cekBarangSudahDiSO(tokoKode, kodeBarang, currentUserId) {
  const shared = getSOShared(tokoKode);
  const inputs = [];
  Object.entries(shared.racks || {}).forEach(([rakName, rackData]) => {
    const itemData = rackData.items[kodeBarang];
    if (itemData) {
      itemData.entries.forEach(e => {
        if (String(e.userId) !== String(currentUserId)) {
          inputs.push({ ...e, rak: rakName });
        }
      });
    }
  });
  return inputs;
}

function getAllItemsSO(tokoKode) {
  const shared = getSOShared(tokoKode);
  const all = {};
  Object.entries(shared.racks || {}).forEach(([rakName, rackData]) => {
    Object.entries(rackData.items || {}).forEach(([kode, itemData]) => {
      if (!all[kode]) all[kode] = [];
      itemData.entries.forEach(e => all[kode].push({ ...e, rak: rakName }));
    });
  });
  return all;
}

function getSOGabunganData(tokoKode) {
  const shared = getSOShared(tokoKode);
  const gabungan = { fisik: {}, gudang: {} };
  
  // Dikumpulkan per rak dulu, lalu dihitung dengan aturan yang sama seperti
  // layar & laporan (hitungTotalSO): antar hari hari terakhir menang, di dalam
  // hari dijumlahkan. Tanpa ini rekap bisa menampilkan angka berbeda dari layar.
  const perKode = {};
  Object.entries(shared.racks || {}).forEach(([rakName, rackData]) => {
    Object.entries(rackData.items || {}).forEach(([kode, itemData]) => {
      if (!perKode[kode]) perKode[kode] = [];
      itemData.entries.forEach(e => perKode[kode].push({ ...e, rak: rakName }));
    });
  });
  Object.entries(perKode).forEach(([kode, entries]) => {
    const t = hitungTotalSO(entries);
    if (t.fisik) gabungan.fisik[kode] = t.fisik;
    if (t.gudang) gabungan.gudang[kode] = t.gudang;
  });
  
  return gabungan;
}

function resetSOSharedToko(tokoKode) {
  if (SO_SHARED[tokoKode]) {
    backupSOShared(tokoKode);
    delete SO_SHARED[tokoKode];
    saveJSON(CONFIG.paths.soShared, SO_SHARED);
  }
}

// Menampilkan entri milik ORANG LAIN atau di RAK LAIN.
// BUG LAMA: pembandingnya userId (akun Telegram). Karena seluruh petugas toko
// memakai satu akun, barang yang dihitung orang lain di rak yang sama dianggap
// "milik sendiri" sehingga blok ini tidak pernah muncul. Sekarang yang
// dibandingkan adalah identitas petugas (namaPetugas).
function formatInfoBarangDiRakLain(tokoKode, kodeBarang, currentRak, currentUserId, namaPetugasSaya) {
  const raks = getBarangDiSemuaRak(tokoKode, kodeBarang);
  const info = [];
  const kunciSaya = kunciPetugas(namaPetugasSaya);

  // Tampilkan SEMUA entri, termasuk milik petugas yang sedang scan.
  // Dulu entri milik sendiri disembunyikan (hanya "rak/user lain" yang tampil),
  // akibatnya layar "Barang ditemukan!" tidak memuat nama petugas + jam sama
  // sekali ketika yang scan adalah orang yang sudah menghitung barang itu -
  // padahal justru itu yang ingin dilihat: siapa input berapa, jam berapa.
  raks.forEach(r => {
    r.entries.forEach(e => {
      // Bila nama petugas tidak diketahui, jatuh ke userId seperti perilaku lama.
      const milikSaya = kunciSaya
        ? kunciPetugas(e.namaPetugas) === kunciSaya
        : String(e.userId) === String(currentUserId);
      info.push({ ...e, rak: r.rak, milikSaya });
    });
  });

  if (info.length === 0) return '';

  // Urutkan kronologis supaya jelas urutan inputnya.
  info.sort((a, b) => (Number(a.timestamp) || 0) - (Number(b.timestamp) || 0));

  // Entri yang angkanya sudah digantikan hitungan hari yang lebih baru diberi
  // tanda ↩️, supaya petugas tahu kenapa total tidak sama dengan jumlah semua
  // baris. Entri tetap ditampilkan semua.
  const ditandai = tandaiHitungUlangSO(info);

  let m = `\n📋 *RIWAYAT HITUNG BARANG INI:*\n──────────────────\n`;
  info.forEach((inp, i) => {
    const jenis = String(inp.jenis || '').toLowerCase();
    const jenisIcon = jenis === 'fisik' ? '🏪' : '🏭';
    // Sebutkan lokasinya dengan jelas: FISIK = barang di toko, GUDANG = barang di
    // gudang. Tanpa label ini petugas tidak tahu "di gudang mana" barang dihitung.
    const jenisLabel = jenis === 'fisik' ? 'FISIK (TOKO)' : jenis === 'gudang' ? 'GUDANG' : 'TIDAK DISEBUT';
    // Nama petugas dan nama rak berasal dari input pengguna. Pesan ini dikirim
    // dengan parse_mode Markdown (lihat kirim()), jadi karakter '_' '*' '`' '['
    // di dalamnya harus di-escape — kalau tidak, Telegram menolak seluruh pesan
    // ("can't parse entities") dan info petugas tidak pernah sampai ke layar.
    const tandaSaya = inp.milikSaya ? ' _(Anda)_' : '';
    // Nama petugas bisa kosong pada entri lama. Jangan tampilkan "**" kosong —
    // beri label yang jelas supaya baris tetap terbaca.
    const namaTampil = String(inp.namaPetugas == null ? '' : inp.namaPetugas).trim()
      ? escapeMd(inp.namaPetugas)
      : 'TANPA NAMA';
    // Tanggal + jam:menit lengkap. Sesi SO berjalan seminggu, jadi jam saja tidak
    // cukup — dua entri beda hari bisa berjam sama.
    const tgl = tanggalEntri(inp);
    const jam = jamEntri(inp);
    m += `${i+1}. *${namaTampil}*${tandaSaya}\n`;
    m += `   📅 ${escapeMd(tgl || '-')} ⏰ ${escapeMd(jam || '-')}\n`;
    m += `   📍 Rak: *${escapeMd(inp.rak)}*\n`;
    m += `   ${jenisIcon} ${jenisLabel}: *${inp.qty}*\n`;
    // Tanda "sudah digantikan": entri ini tetap ada di riwayat, tapi angkanya
    // tidak dipakai lagi untuk total karena ada hitung ulang di hari lebih baru.
    if (ditandai[i]) {
      m += `   ↩️ _dihitung ulang di hari lain — angka ini tidak dipakai untuk total_\n`;
    }
    // Penanda "(updated)"/"(edited)" hanya ditulis oleh penggabungan model lama,
    // yang mencampur qty antar petugas. Data tidak diubah - hanya diberi tanda
    // supaya petugas tahu dan bisa hitung ulang bila ragu.
    if (/\s*\((updated|edited)\)\s*$/i.test(String(inp.jamInput || ''))) {
      m += `   ⚠️ _data lama — petugas bisa tercampur, hitung ulang bila ragu_\n`;
    }
  });

  // Angka ringkasan memakai aturan yang sama dengan rekap & laporan.
  const t = hitungTotalSO(info);
  // Jumlah input per petugas (bukan penjumlahan qty) supaya tidak rancu dengan
  // total: kalau ada hitung ulang antar hari, menjumlah qty petugas lain akan
  // menghasilkan angka yang tidak sama dengan total.
  const lain = info.filter(inp => !inp.milikSaya);

  m += `\n📦 *Total dihitung:* ${t.total} dari ${info.length} input\n`;
  if (t.adaHitungUlang) {
    m += `↩️ _Barang ini dihitung ulang di hari lain — total memakai hitungan terakhir._\n`;
  }
  if (lain.length > 0) {
    const namaLain = [...new Set(lain.map(i => String(i.namaPetugas == null ? '' : i.namaPetugas).trim() || 'TANPA NAMA'))];
    m += `👥 *Juga dihitung oleh:* ${escapeMd(namaLain.join(', '))} (${lain.length} input)\n`;
  }

  return m;
}

// ═══ BARANG BARU (tidak ada di database) ═══

function tambahBarangBaruSO(tokoKode, data) {
  const shared = getSOShared(tokoKode);
  if (!shared.barangBaru) shared.barangBaru = [];
  
  shared.barangBaru.push({
    kode: data.kode,
    nama: data.nama,
    rak: data.rak,
    jenis: data.jenis,
    qty: data.qty,
    petugas: data.petugas,
    jam: data.jam,
    fotoFileId: data.fotoFileId || null,
    timestamp: Date.now(),
  });
  
  saveShared();
}

function getBarangBaruSO(tokoKode) {
  const shared = getSOShared(tokoKode);
  return shared.barangBaru || [];
}

function updateFotoBarangBaruSO(tokoKode, kode, fotoFileId) {
  const shared = getSOShared(tokoKode);
  const barangBaru = shared.barangBaru || [];
  const item = barangBaru.find(b => b.kode === kode);
  if (item) {
    item.fotoFileId = fotoFileId;
    saveShared();
    return true;
  }
  return false;
}

// ═══ GENERATE LAPORAN SO GABUNGAN (Text) ═══

async function generateLaporanSOGabungan(tokoKode, namaToko) {
  const gabungan = getSOGabunganData(tokoKode);
  // SO realtime: segarkan stok sistem semua kode dari API iPos toko (batched 10).
  // Gagal/API mati → pakai cache sync ≤30 dtk. ponytail: fetch berurutan-batch, bukan satu-satu.
  const kodesSegar = [...new Set([...Object.keys(gabungan.fisik), ...Object.keys(gabungan.gudang)])]
    .filter((k) => !String(k).startsWith('NEW_'));
  for (let i = 0; i < kodesSegar.length; i += 10) {
    await Promise.all(kodesSegar.slice(i, i + 10).map((k) => segarkanItemRealtime(tokoKode, k)));
  }
  const shared = getSOShared(tokoKode);
  const barangBaru = getBarangBaruSO(tokoKode);
  
  let m = `📋 *LAPORAN STOCK OPNAME GABUNGAN*\n🏦 ${namaToko}\n📅 ${formatTanggalDariMs(shared.sesiMulai)} – ${formatTanggalDariMs(shared.sesiBerakhir)}\n${GARIS_TEBAL}\n\n`;
  
  const allPetugas = new Set();
  Object.values(shared.racks || {}).forEach(rackData => {
    Object.values(rackData.items || {}).forEach(itemData => {
      itemData.entries.forEach(e => allPetugas.add(e.namaPetugas));
    });
  });
  Object.values(shared.usersAktif || {}).forEach(u => {
    (u.petugas || [u.nama]).forEach(p => allPetugas.add(p));
  });
  
  m += `👥 *PETUGAS:* ${[...allPetugas].join(', ')}\n\n`;
  
  m += `📦 *RAK DIOPNAME:*\n${GARIS_TIPIS}\n`;
  Object.entries(shared.racks || {}).forEach(([rakName, rackData], i) => {
    const totalItems = Object.keys(rackData.items || {}).length;
    m += `${i+1}. *${rakName}* — ${totalItems} jenis barang\n`;
  });
  m += '\n';
  
  m += `${GARIS_TEBAL}\n📊 *HASIL OPNAME:*\n${GARIS_TEBAL}\n\n`;
  
  const allKodes = new Set([
    ...Object.keys(gabungan.fisik),
    ...Object.keys(gabungan.gudang),
  ]);
  
  const kurang = [], lebih = [], sesuai = [];
  // Peta kode->item sekali saja (hindari DATA_BARANG.find berulang O(n*m) yang memblokir event loop)
  const petaBarang = new Map(DATA_BARANG.map(d => [String(d.kode).toUpperCase(), d]));
  allKodes.forEach(kode => {
    if (kode.startsWith('NEW_')) return; // Skip barang baru
    
    const item = petaBarang.get(String(kode).toUpperCase());
    if (!item) return;
    const sistem = item.harga[tokoKode]?.stok || 0;
    const fisik = gabungan.fisik[kode] || 0;
    const gudang = gabungan.gudang[kode] || 0;
    const total = fisik + gudang;
    const selisih = total - sistem;
    const data = { kode, nama: item.nama, satuan: item.satuan, sistem, fisik, gudang, total, selisih };
    if (selisih < 0) kurang.push(data);
    else if (selisih > 0) lebih.push(data);
    else sesuai.push(data);
  });
  
  kurang.sort((a, b) => a.nama.localeCompare(b.nama, 'id'));
  lebih.sort((a, b) => a.nama.localeCompare(b.nama, 'id'));
  sesuai.sort((a, b) => a.nama.localeCompare(b.nama, 'id'));
  
  if (kurang.length) {
    m += `➖ *KURANG (${kurang.length})*\n${GARIS_TIPIS}\n`;
    kurang.forEach((d, i) => {
      m += `${i+1}. ${d.nama}\n   💻 ${d.sistem} | 📦 ${d.fisik} | 🏭 ${d.gudang} = ${d.total} (${d.selisih})\n`;
    });
    m += '\n';
  }
  if (lebih.length) {
    m += `➕ *LEBIH (${lebih.length})*\n${GARIS_TIPIS}\n`;
    lebih.forEach((d, i) => {
      m += `${i+1}. ${d.nama}\n   💻 ${d.sistem} | 📦 ${d.fisik} | 🏭 ${d.gudang} = ${d.total} (+${d.selisih})\n`;
    });
    m += '\n';
  }
  if (sesuai.length) {
    m += `✅ *SESUAI (${sesuai.length})*\n`;
    sesuai.slice(0, 10).forEach((d, i) => m += `${i+1}. ${d.nama} (${d.total})\n`);
    if (sesuai.length > 10) m += `_+${sesuai.length - 10} lainnya_\n`;
  }
  
  // Barang baru
  if (barangBaru.length > 0) {
    m += `\n🆕 *BARANG BARU (${barangBaru.length}):*\n${GARIS_TIPIS}\n`;
    m += `_(Tidak ada di database Excel)_\n\n`;
    barangBaru.forEach((b, i) => {
      m += `${i+1}. *${b.nama}*\n   📍 ${b.rak} | ${b.jenis === 'fisik' ? '🏪' : '🏭'} ${b.jenis}: ${b.qty} | 👤 ${b.petugas}\n   📸 ${b.fotoFileId ? 'Ada foto ✅' : 'Tanpa foto'}\n\n`;
    });
  }
  
  // ── DETAIL PER ENTRI: SEMUA petugas, lengkap dengan tanggal + jam:menit,
  // rak, jenis (FISIK/GUDANG), dan qty per entry (bukan hasil penjumlahan).
  // Sesi SO kini berjalan seminggu, jadi jam saja tidak cukup: dua entri beda
  // hari bisa berjam sama. Dikirim lewat kirim() yang sudah memecah pesan
  // panjang di batas baris (splitMessage), jadi aman untuk ratusan entri.
  {
    const semuaEntri = [];
    Object.entries(shared.racks || {}).forEach(([rakName, rackData]) => {
      Object.entries(rackData.items || {}).forEach(([kode, itemData]) => {
        const item = petaBarang.get(String(kode).toUpperCase());
        let namaBarang = item?.nama || kode;
        if (kode.startsWith('NEW_')) {
          // barangBaru (array) dipakai di sini, BUKAN petaBarangBaru - peta itu
          // hanya dibuat di generateExcelSOGabungan dan tidak ada di fungsi ini.
          const baru = barangBaru.find((b) => b.kode === kode);
          if (baru) namaBarang = baru.nama;
        }
        (itemData.entries || []).forEach((e) => {
          semuaEntri.push({ ...e, rak: rakName, kode, namaBarang });
        });
      });
    });
    if (semuaEntri.length > 0) {
      // Urut kronologis supaya jelas siapa input apa dan kapan.
      semuaEntri.sort((a, b) => (Number(a.timestamp) || 0) - (Number(b.timestamp) || 0));
      // Tandai entri yang angkanya sudah digantikan hitungan hari lebih baru,
      // supaya jelas kenapa total tidak sama dengan jumlah semua baris.
      const ditandai = tandaiHitungUlangSO(semuaEntri);
      m += `\n${GARIS_TEBAL}\n📋 *DETAIL PER ENTRI (semua petugas):*\n${GARIS_TIPIS}\n`;
      let tanggalTerakhir = null;
      semuaEntri.forEach((e, i) => {
        const tgl = tanggalEntri(e) || "-";
        const jam = jamEntri(e) || "-";
        if (tgl !== tanggalTerakhir) {
          m += `\n📅 *${escapeMd(tgl)}*\n`;
          tanggalTerakhir = tgl;
        }
        const jenis = String(e.jenis || "").toLowerCase();
        const jenisLabel = jenis === "fisik" ? "🏪 FISIK (TOKO)" : jenis === "gudang" ? "🏭 GUDANG" : "❓ TIDAK DISEBUT";
        const namaPetugas = String(e.namaPetugas == null ? "" : e.namaPetugas).trim()
          ? escapeMd(e.namaPetugas)
          : "TANPA NAMA";
        m += `   ⏰ ${escapeMd(jam)} | 👤 ${namaPetugas} | 📍 ${escapeMd(e.rak)}\n`;
        m += `      ${jenisLabel} | 📦 ${escapeMd(e.kode)} ${escapeMd(e.namaBarang)} = *${e.qty}*\n`;
        if (ditandai[i]) m += `      ↩️ _dihitung ulang di hari lain — tidak dipakai untuk total_\n`;
      });
      m += `\n_📊 ${semuaEntri.length} entri dari ${Object.keys(shared.racks || {}).length} rak_\n`;
    }
  }

  m += `\n${GARIS_TEBAL}\n📊 *RINGKASAN:*\n`;
  m += `   📦 Rak: ${Object.keys(shared.racks || {}).length} | 📊 Barang: ${allKodes.size}\n`;
  m += `   ✅ ${sesuai.length} | ➕ ${lebih.length} | ➖ ${kurang.length}\n`;
  m += `   🆕 Barang baru: ${barangBaru.length}\n`;
  m += `   👥 Petugas: ${allPetugas.size}\n`;
  
  return m;
}

// ═══ GENERATE EXCEL SO GABUNGAN (ExcelJS + Foto Embedded) ═══

// Nama worksheet Excel wajib unik (case-insensitive) dan maksimal 31 karakter.
// Bug produksi 5 Nov 2026: petugas "Irwan" dan "IRWAN" membuat addWorksheet
// melempar "Worksheet name already exists", sehingga backup SO gagal dibuat.
function namaSheetUnik(wb, base) {
  const bersih = String(base || 'Sheet')
    .replace(/[\[\]:*?\/\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .substring(0, 31) || 'Sheet';
  const dipakai = new Set((wb.worksheets || []).map((w) => String(w.name).toLowerCase()));
  if (!dipakai.has(bersih.toLowerCase())) return bersih;
  for (let n = 2; n < 1000; n++) {
    const suffix = ` (${n})`;
    const calon = bersih.substring(0, Math.max(1, 31 - suffix.length)) + suffix;
    if (!dipakai.has(calon.toLowerCase())) return calon;
  }
  return `Sheet ${Date.now()}`.substring(0, 31);
}

async function generateExcelSOGabungan(tokoKode, namaToko) {
  const shared = getSOShared(tokoKode);
  const gabungan = getSOGabunganData(tokoKode);
  const barangBaru = getBarangBaruSO(tokoKode);
  const petaBarang = new Map(DATA_BARANG.map(d => [String(d.kode).toUpperCase(), d]));
  const petaBarangBaru = new Map(barangBaru.map(b => [b.kode, b]));
  
  const wb = new ExcelJS.Workbook();
  
  // ═══ SHEET 1: INFO ═══
  const wsInfo = wb.addWorksheet(namaSheetUnik(wb, 'Info Opname'));
  wsInfo.columns = [{ width: 30 }, { width: 55 }];
  
  const allPetugas = new Set();
  Object.values(shared.usersAktif || {}).forEach(u => (u.petugas || [u.nama]).forEach(p => allPetugas.add(p)));
  Object.values(shared.racks || {}).forEach(rd => Object.values(rd.items || {}).forEach(id => id.entries.forEach(e => allPetugas.add(e.namaPetugas))));
  
  wsInfo.addRow(['LAPORAN STOCK OPNAME GABUNGAN', '']);
  wsInfo.addRow(['Toko', namaToko]);
  // SO berlaku 1 minggu, jadi yang dicetak adalah RENTANG sesi - bukan satu
  // tanggal - supaya jelas laporan ini mencakup beberapa hari.
  wsInfo.addRow(['Periode SO', `${formatTanggalDariMs(shared.sesiMulai)} s/d ${formatTanggalDariMs(shared.sesiBerakhir)}`]);
  wsInfo.addRow(['', '']);
  wsInfo.addRow(['PETUGAS', '']);
  let pi = 0;
  allPetugas.forEach(p => { pi++; wsInfo.addRow([`Petugas ${pi}`, p]); });
  wsInfo.addRow(['', '']);
  wsInfo.addRow(['RAK', '']);
  Object.entries(shared.racks || {}).forEach(([rn, rd], i) => {
    wsInfo.addRow([`Rak ${i+1}`, `${rn} | ${Object.keys(rd.items || {}).length} jenis`]);
  });
  const allKodes = new Set([...Object.keys(gabungan.fisik), ...Object.keys(gabungan.gudang)]);
  wsInfo.addRow(['', '']);
  wsInfo.addRow(['Total Rak', Object.keys(shared.racks || {}).length]);
  wsInfo.addRow(['Total Barang', allKodes.size]);
  wsInfo.addRow(['Barang Baru', barangBaru.length]);
  
  // ═══ SHEET 2: REKAP ═══
  const wsRekap = wb.addWorksheet(namaSheetUnik(wb, 'Rekap Gabungan'));
  wsRekap.columns = [
    { header: 'Kode', width: 14 }, { header: 'Nama Item', width: 45 },
    { header: 'Jenis', width: 15 }, { header: 'Merek', width: 15 },
    { header: 'Satuan', width: 8 }, { header: 'Sistem', width: 10 },
    { header: 'Fisik', width: 10 }, { header: 'Gudang', width: 10 },
    { header: 'Total', width: 10 }, { header: 'Selisih', width: 8 },
    { header: 'Status', width: 10 },
  ];
  wsRekap.getRow(1).eachCell(c => { c.font = { bold: true, color: { argb: 'FFFFFF' } }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: '0F3460' } }; });
  
  const rows = [];
  allKodes.forEach(kode => {
    if (kode.startsWith('NEW_')) return;
    const item = petaBarang.get(String(kode).toUpperCase());
    if (!item) return;
    const s = item.harga[tokoKode]?.stok || 0;
    const f = gabungan.fisik[kode] || 0;
    const g = gabungan.gudang[kode] || 0;
    const t = f + g;
    const sel = t - s;
    rows.push({ k: kode, n: item.nama, j: item.jenis || '', m: item.merek || '', sat: item.satuan, s, f, g, t, sel, st: sel === 0 ? 'SESUAI' : sel > 0 ? 'LEBIH' : 'KURANG' });
  });
  rows.sort((a, b) => { const o = { 'KURANG': 0, 'LEBIH': 1, 'SESUAI': 2 }; return (o[a.st] || 0) - (o[b.st] || 0); });
  rows.forEach(r => {
    const row = wsRekap.addRow([r.k, r.n, r.j, r.m, r.sat, r.s, r.f, r.g, r.t, r.sel, r.st]);
    const c = row.getCell(11);
    if (r.st === 'KURANG') c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFCCCC' } };
    else if (r.st === 'LEBIH') c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFCC' } };
    else c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'CCFFCC' } };
  });
  
  // ═══ SHEET PER RAK ═══
  Object.entries(shared.racks || {}).forEach(([rakName, rackData], idx) => {
    const rakRows = [];
    Object.entries(rackData.items || {}).forEach(([kode, itemData]) => {
      const item = petaBarang.get(String(kode).toUpperCase());
      let nama = item?.nama || kode;
      if (kode.startsWith('NEW_')) {
        const baru = petaBarangBaru.get(kode);
        if (baru) nama = baru.nama;
      }
      itemData.entries.forEach(e => {
        rakRows.push([kode, nama, item?.satuan || '', e.namaPetugas, e.jenis.toUpperCase(), e.qty, tanggalEntri(e), jamEntri(e), kode.startsWith('NEW_') ? 'BARANG BARU' : '']);
      });
    });
    if (!rakRows.length) return;
    
    const ws = wb.addWorksheet(namaSheetUnik(wb, `Rak ${idx + 1} ${rakName}`));
    ws.columns = [
      { header: 'Kode', width: 18 }, { header: 'Nama Barang', width: 45 },
      { header: 'Satuan', width: 8 }, { header: 'Petugas', width: 15 },
      { header: 'Jenis', width: 10 }, { header: 'Qty', width: 8 },
      { header: 'Tanggal', width: 14 }, { header: 'Jam', width: 8 }, { header: 'Status', width: 15 },
    ];
    ws.getRow(1).eachCell(c => { c.font = { bold: true, color: { argb: 'FFFFFF' } }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: '0F3460' } }; });
    rakRows.forEach(r => {
      const row = ws.addRow(r);
      if (r[8] === 'BARANG BARU') row.eachCell(c => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2CC' } }; });
    });
  });
  
  // ═══ SHEET: DETAIL SEMUA ENTRI ═══
  // Satu baris = satu entri, LENGKAP: tanggal, jam:menit, petugas, rak, jenis,
  // kode, nama barang, dan qty per entri. Inilah rincian "di rak mana / di
  // gudang mana beserta jumlah per entrynya" yang tidak terbaca dari sheet rekap
  // (yang hanya berisi total).
  {
    const semuaEntri = [];
    Object.entries(shared.racks || {}).forEach(([rakName, rackData]) => {
      Object.entries(rackData.items || {}).forEach(([kode, itemData]) => {
        const item = petaBarang.get(String(kode).toUpperCase());
        let namaBarang = item?.nama || kode;
        if (kode.startsWith("NEW_")) {
          const baru = petaBarangBaru.get(kode);
          if (baru) namaBarang = baru.nama;
        }
        (itemData.entries || []).forEach((e) => {
          semuaEntri.push({ ...e, rak: rakName, kode, namaBarang });
        });
      });
    });
    if (semuaEntri.length > 0) {
      semuaEntri.sort((a, b) => (Number(a.timestamp) || 0) - (Number(b.timestamp) || 0));
      const wsDetail = wb.addWorksheet(namaSheetUnik(wb, "Detail Semua Entri"));
      wsDetail.columns = [
        { header: "No", width: 6 },
        { header: "Tanggal", width: 14 },
        { header: "Jam", width: 8 },
        { header: "Petugas", width: 20 },
        { header: "Rak", width: 28 },
        { header: "Jenis", width: 16 },
        { header: "Kode", width: 18 },
        { header: "Nama Barang", width: 45 },
        { header: "Qty", width: 8 },
        { header: "Satuan", width: 8 },
      ];
      wsDetail.getRow(1).eachCell(c => { c.font = { bold: true, color: { argb: "FFFFFF" } }; c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "0F3460" } }; });
      semuaEntri.forEach((e, i) => {
        const jenis = String(e.jenis || "").toLowerCase();
        const jenisLabel = jenis === "fisik" ? "FISIK (TOKO)" : jenis === "gudang" ? "GUDANG" : "TIDAK DISEBUT";
        const item = petaBarang.get(String(e.kode).toUpperCase());
        const row = wsDetail.addRow([
          i + 1,
          tanggalEntri(e),
          jamEntri(e),
          String(e.namaPetugas == null ? "" : e.namaPetugas).trim() || "TANPA NAMA",
          e.rak,
          jenisLabel,
          e.kode,
          e.namaBarang,
          e.qty,
          item?.satuan || "",
        ]);
        // Sorot entri dari hari yang sudah digantikan hitungannya.
        if (/\(updated\)|\(edited\)/i.test(String(e.jamInput || ""))) {
          row.eachCell(c => { c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF2CC" } }; });
        }
      });
      wsDetail.getRow(1).font = { bold: true };
    }
  }

  // ═══ SHEET BARANG BARU (dengan FOTO!) ═══
  if (barangBaru.length > 0) {
    const wsNew = wb.addWorksheet(namaSheetUnik(wb, 'Barang Baru'));
    wsNew.columns = [
      { header: 'No', width: 5 }, { header: 'Kode', width: 18 },
      { header: 'Nama Barang', width: 45 }, { header: 'Rak', width: 18 },
      { header: 'Jenis', width: 10 }, { header: 'Qty', width: 8 },
      { header: 'Petugas', width: 15 }, { header: 'Jam', width: 12 },
      { header: 'Foto', width: 25 },
    ];
    wsNew.getRow(1).eachCell(c => { c.font = { bold: true, color: { argb: 'FFFFFF' } }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'CC6600' } }; c.alignment = { horizontal: 'center' }; });
    
    for (let i = 0; i < barangBaru.length; i++) {
      const b = barangBaru[i];
      const rowNum = i + 2;
      
      wsNew.addRow([i + 1, b.kode, b.nama, b.rak, b.jenis.toUpperCase(), b.qty, b.petugas, b.jam, b.fotoFileId ? 'Ada Foto' : 'Tanpa Foto']);
      wsNew.getRow(rowNum).eachCell(c => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8E1' } }; });
      
      // EMBED FOTO
      if (b.fotoFileId) {
        try {
          const fileLink = await bot.getFileLink(b.fotoFileId);
          const response = await axios.get(fileLink, { responseType: 'arraybuffer', timeout: 20000, maxContentLength: 25 * 1024 * 1024 });
          const imageBuffer = Buffer.from(response.data);
          
          const imageId = wb.addImage({ buffer: imageBuffer, extension: 'jpeg' });
          wsNew.getRow(rowNum).height = 120;
          wsNew.addImage(imageId, {
            tl: { col: 8, row: rowNum - 1 },
            ext: { width: 150, height: 110 },
          });
        } catch(imgErr) {
          log.warn('SO-EXCEL-IMG', `Foto ${b.kode}: ${imgErr.message}`);
          wsNew.getCell(`I${rowNum}`).value = 'Foto gagal dimuat';
        }
      }
    }
  }
  
  // ═══ SHEET PETUGAS ═══
  const petugasMap = {};
  Object.entries(shared.racks || {}).forEach(([rn, rd]) => {
    Object.entries(rd.items || {}).forEach(([kode, id]) => {
      const item = petaBarang.get(String(kode).toUpperCase());
      let nama = item?.nama || kode;
      if (kode.startsWith('NEW_')) { const baru = petaBarangBaru.get(kode); if (baru) nama = baru.nama; }
      id.entries.forEach(e => {
        if (!petugasMap[e.namaPetugas]) petugasMap[e.namaPetugas] = [];
        petugasMap[e.namaPetugas].push([rn, kode, nama, e.jenis.toUpperCase(), e.qty, e.jamInput]);
      });
    });
  });
  
  Object.entries(petugasMap).forEach(([nama, rw]) => {
    const ws = wb.addWorksheet(namaSheetUnik(wb, `Petugas ${nama}`));
    ws.columns = [
      { header: 'Rak', width: 18 }, { header: 'Kode', width: 18 },
      { header: 'Nama Barang', width: 45 }, { header: 'Jenis', width: 10 },
      { header: 'Qty', width: 8 }, { header: 'Jam', width: 18 },
    ];
    ws.getRow(1).eachCell(c => { c.font = { bold: true }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'BDD7EE' } }; });
    rw.forEach(r => ws.addRow(r));
  });
  
  const filePath = path.join(CONFIG.paths.storage, `temp_so_gabungan_${tokoKode}_${Date.now()}.xlsx`);
  await wb.xlsx.writeFile(filePath);
  return filePath;
}

// ════════════════════════════════════════════════════════════════
//   8C. AUTO BACKUP SO KE ADMIN (Real-time Safety Net)
// ════════════════════════════════════════════════════════════════

// Track backup terakhir per toko (cegah spam)
const BACKUP_TRACKER = {
  lastBackup: {},        // { tokoKode: timestamp }
  lastDataHash: {},      // { tokoKode: hash string }
  backupCount: {},       // { tokoKode: count }
  intervalTimer: null,
};

// Hash sederhana untuk cek apakah data berubah
function hashSOData(tokoKode) {
  const shared = SO_SHARED[tokoKode];
  if (!shared) return '';
  
  let hash = '';
  Object.entries(shared.racks || {}).forEach(([rak, rackData]) => {
    hash += rak + ':';
    Object.entries(rackData.items || {}).forEach(([kode, itemData]) => {
      const total = itemData.entries.reduce((sum, e) => sum + e.qty, 0);
      hash += `${kode}=${total};`;
    });
  });
  return hash;
}

// Generate caption untuk backup file
function generateCaptionBackup(tokoKode, type = 'auto') {
  const shared = SO_SHARED[tokoKode];
  const namaToko = NAMA_TOKO[tokoKode] || tokoKode;
  
  if (!shared) return `📦 Backup SO ${namaToko}`;
  
  const usersAktif = Object.keys(shared.usersAktif || {}).length;
  const totalRak = Object.keys(shared.racks || {}).length;
  
  let totalItems = 0;
  Object.values(shared.racks || {}).forEach(rackData => {
    totalItems += Object.keys(rackData.items || {}).length;
  });
  
  const allPetugas = new Set();
  Object.values(shared.usersAktif || {}).forEach(u => {
    (u.petugas || [u.nama]).forEach(p => allPetugas.add(p));
  });
  Object.values(shared.racks || {}).forEach(rackData => {
    Object.values(rackData.items || {}).forEach(itemData => {
      itemData.entries.forEach(e => allPetugas.add(e.namaPetugas));
    });
  });
  
  let typeIcon = '🔄';
  let typeLabel = 'AUTO';
  if (type === 'crash') { typeIcon = '🚨'; typeLabel = 'EMERGENCY'; }
  else if (type === 'manual') { typeIcon = '👤'; typeLabel = 'MANUAL'; }
  else if (type === 'periodic') { typeIcon = '⏰'; typeLabel = 'PERIODIC'; }
  else if (type === 'event') { typeIcon = '⚡'; typeLabel = 'REAL-TIME'; }
  
  return `${typeIcon} *BACKUP SO [${typeLabel}]*\n` +
    `🏦 ${namaToko}\n` +
    `📅 ${getTanggalSlash(false)} ${getJamSekarang()}\n` +
    `${GARIS_TIPIS}\n` +
    `👥 Petugas: ${[...allPetugas].join(', ') || '-'}\n` +
    `🟢 Aktif: ${usersAktif} user\n` +
    `📦 Rak: ${totalRak}\n` +
    `📊 Total Barang: ${totalItems} jenis`;
}

// Kirim backup Excel ke admin
async function kirimBackupKeAdmin(tokoKode, type = 'auto', forceKirim = false) {
  try {
    if (!CONFIG.adminId) return false;
    
    const shared = SO_SHARED[tokoKode];
    if (!shared) return false;
    
    // Cek apakah ada data
    const totalRak = Object.keys(shared.racks || {}).length;
    if (totalRak === 0) {
      log.info('BACKUP', `${tokoKode}: tidak ada data, skip`);
      return false;
    }
    
    // Hash data yang akan dibackup. Hash TIDAK boleh dicatat sebelum file
    // berhasil dibuat + terkirim + disimpan permanen; jika gagal, periode
    // berikutnya harus retry (bukan "data tidak berubah, skip").
    const currentHash = hashSOData(tokoKode);
    if (!forceKirim) {
      const lastHash = BACKUP_TRACKER.lastDataHash[tokoKode];
      if (currentHash === lastHash) {
        log.info('BACKUP', `${tokoKode}: data tidak berubah, skip`);
        return false;
      }
    }
    
    const namaToko = NAMA_TOKO[tokoKode] || tokoKode;
    
    // ★ Generate Excel (SEKARANG ASYNC karena embed foto!)
    let excelPath;
    try {
      excelPath = await generateExcelSOGabungan(tokoKode, namaToko);
    } catch(genErr) {
      log.error('BACKUP', `${tokoKode}: gagal generate Excel: ${genErr.message}`);
      return false;
    }
    
    // ★ VALIDASI FILE ada dan tidak kosong
    if (!excelPath || !fs.existsSync(excelPath)) {
      log.error('BACKUP', `${tokoKode}: file Excel tidak ditemukan: ${excelPath}`);
      return false;
    }
    
    const fileStats = fs.statSync(excelPath);
    if (fileStats.size === 0) {
      log.error('BACKUP', `${tokoKode}: file Excel kosong (0 bytes)`);
      try { fs.unlinkSync(excelPath); } catch(e) {}
      return false;
    }
    
    // Counter
    BACKUP_TRACKER.backupCount[tokoKode] = (BACKUP_TRACKER.backupCount[tokoKode] || 0) + 1;
    const counter = BACKUP_TRACKER.backupCount[tokoKode];
    
    const tgl = getTanggalSlash(false).replace(/\//g, '-');
    const jam = getJamSekarang().replace(':', '');
    const filename = `SO_${type.toUpperCase()}_${tokoKode.toUpperCase()}_${tgl}_${jam}_${counter}.xlsx`;
    
    // ★ Caption TANPA Markdown biar aman
    const caption = generateCaptionBackupSafe(tokoKode, type);
    
    try {
      await bot.sendDocument(CONFIG.adminId, excelPath, {
        caption: caption,
        // Tanpa parse_mode biar aman
      }, {
        filename: filename,
      });
    } catch(sendErr) {
      log.error('BACKUP', `${tokoKode}: gagal kirim: ${sendErr.message}`);
      try { fs.unlinkSync(excelPath); } catch(e) {}
      return false;
    }
    
    // SIMPAN-PERMANEN-BACKUP-SO: salin ke storage/backup_so SEBELUM temp
    // dihapus, supaya file bisa dikirim ulang kapan pun (tidak hilang).
    let tersimpanPermanen = false;
    try {
      const dirSimpan = path.join(CONFIG.paths.storage, 'backup_so');
      fs.mkdirSync(dirSimpan, { recursive: true });
      const simpanPath = path.join(dirSimpan, filename);
      fs.copyFileSync(excelPath, simpanPath);
      tersimpanPermanen = true;
      // simpan maksimal 12 file terbaru per toko (hemat disk)
      const semua = fs.readdirSync(dirSimpan)
        .filter((f) => f.startsWith(`SO_`) && f.includes(`_${tokoKode.toUpperCase()}_`) && f.endsWith('.xlsx'))
        .map((f) => ({ f, t: fs.statSync(path.join(dirSimpan, f)).mtimeMs }))
        .sort((a, b) => b.t - a.t);
      for (const lama of semua.slice(12)) {
        try { fs.unlinkSync(path.join(dirSimpan, lama.f)); } catch (e) {}
      }
      log.info('BACKUP', `${tokoKode}: file disimpan permanen → storage/backup_so/${filename}`);
    } catch (simpanErr) {
      log.warn('BACKUP', `${tokoKode}: gagal simpan permanen: ${simpanErr.message}; file temp dipertahankan: ${excelPath}`);
    }

    // Hash baru dicatat setelah file benar-benar aman. Jika generate/kirim/simpan
    // gagal, hash tetap lama sehingga periode berikutnya otomatis retry.
    if (tersimpanPermanen) {
      BACKUP_TRACKER.lastDataHash[tokoKode] = currentHash;
      // Hapus file temp hanya setelah salinan permanen ada.
      try { fs.unlinkSync(excelPath); } catch(e) {}
    }

    BACKUP_TRACKER.lastBackup[tokoKode] = Date.now();
    log.info('BACKUP', `✅ Sent ${tokoKode} [${type}] ke admin (${(fileStats.size / 1024).toFixed(1)} KB)`);
    return true;
  } catch(err) {
    log.error('BACKUP', `Failed ${tokoKode}: ${err.message}`);
    return false;
  }
}

// Caption safe tanpa Markdown
function generateCaptionBackupSafe(tokoKode, type) {
  const shared = SO_SHARED[tokoKode];
  const namaToko = NAMA_TOKO[tokoKode] || tokoKode;
  
  if (!shared) return `Backup SO ${namaToko}`;
  
  const usersAktif = Object.keys(shared.usersAktif || {}).length;
  const totalRak = Object.keys(shared.racks || {}).length;
  const totalBarangBaru = (shared.barangBaru || []).length;
  
  let totalItems = 0;
  Object.values(shared.racks || {}).forEach(rackData => {
    totalItems += Object.keys(rackData.items || {}).length;
  });
  
  const allPetugas = new Set();
  Object.values(shared.usersAktif || {}).forEach(u => {
    (u.petugas || [u.nama]).forEach(p => allPetugas.add(p));
  });
  Object.values(shared.racks || {}).forEach(rackData => {
    Object.values(rackData.items || {}).forEach(itemData => {
      itemData.entries.forEach(e => allPetugas.add(e.namaPetugas));
    });
  });
  
  let typeLabel = 'AUTO';
  if (type === 'crash') typeLabel = 'EMERGENCY';
  else if (type === 'manual') typeLabel = 'MANUAL';
  else if (type === 'periodic') typeLabel = 'PERIODIC';
  else if (type === 'event') typeLabel = 'REAL-TIME';
  
  return `BACKUP SO [${typeLabel}]\n` +
    `Toko: ${namaToko}\n` +
    `Tanggal: ${getTanggalSlash(false)} ${getJamSekarang()}\n` +
    `----------\n` +
    `Petugas: ${[...allPetugas].join(', ') || '-'}\n` +
    `User aktif: ${usersAktif}\n` +
    `Rak: ${totalRak}\n` +
    `Total barang: ${totalItems} jenis\n` +
    `Barang baru: ${totalBarangBaru}`;
}

// Backup SEMUA toko yang ada SO aktif
let isBackupRunning = false;

async function backupSemuaToko(type = 'periodic') {
  // ★ Prevent overlapping
  if (isBackupRunning) {
    log.info('BACKUP', 'Backup masih running, skip cycle ini');
    return;
  }
  
  isBackupRunning = true;
  
  try {
    const tokoList = Object.keys(SO_SHARED).filter(tokoKode => {
      const shared = SO_SHARED[tokoKode];
      return shared && Object.keys(shared.racks || {}).length > 0;
    });
    
    if (tokoList.length === 0) {
      log.info('BACKUP', 'Tidak ada toko aktif, skip');
      return;
    }
    
    log.info('BACKUP', `Backup ${tokoList.length} toko [${type}]`);
    
    for (const tokoKode of tokoList) {
      try {
        await kirimBackupKeAdmin(tokoKode, type, type === 'crash' || type === 'manual');
        // Jeda 3 detik antar toko (biar tidak rate limit + kasih waktu process)
        await tunggu(3000);
      } catch(err) {
        log.error('BACKUP', `${tokoKode}: ${err.message}`);
      }
    }
    
    log.info('BACKUP', 'Backup cycle selesai');
  } finally {
    isBackupRunning = false;
  }
}

// Emergency backup - dipanggil saat crash/shutdown
async function emergencyBackup() {
  log.warn('BACKUP', '🚨 EMERGENCY BACKUP triggered!');
  try {
    await backupSemuaToko('crash');
    log.info('BACKUP', '🚨 Emergency backup completed');
  } catch(err) {
    log.error('BACKUP', 'Emergency backup failed: ' + err.message);
  }
}

// Start auto-backup interval
function startAutoBackup() {
  if (BACKUP_TRACKER.intervalTimer) {
    clearInterval(BACKUP_TRACKER.intervalTimer);
  }
  
  // ★ Ubah dari 2 menit → 5 menit (biar tidak spam + tidak overlap)
  const INTERVAL_MS = 5 * 60 * 1000; // 5 menit
  
  BACKUP_TRACKER.intervalTimer = setInterval(async () => {
    await backupSemuaToko('periodic');
  }, INTERVAL_MS);
  
  log.info('BACKUP', `✅ Auto-backup started (interval: 5 menit)`);
}
// Trigger backup setelah event penting (dengan debounce)
const eventBackupTimers = {};

function triggerBackupAfterEvent(tokoKode, delay = 30000) {
  // Debounce: kalau ada event berturut-turut, tunggu sampai user selesai
  if (eventBackupTimers[tokoKode]) {
    clearTimeout(eventBackupTimers[tokoKode]);
  }
  
  eventBackupTimers[tokoKode] = setTimeout(async () => {
    await kirimBackupKeAdmin(tokoKode, 'event', false);
    delete eventBackupTimers[tokoKode];
  }, delay);
}

// ════════════════════════════════════════════════════════════════
//   9. ANALYTICS
// ════════════════════════════════════════════════════════════════

const STATS = {
  chats: 0, searches: 0, voiceNotes: 0, photos: 0, aiQueries: 0,
  users: new Set(), topSearches: {}, recentChats: [],
  startTime: Date.now(),
};

function trackChat(userId, message, type = 'text') {
  STATS.chats++;
  STATS.users.add(String(userId));
  if (type === 'voice') STATS.voiceNotes++;
  if (type === 'photo') STATS.photos++;
  if (type === 'ai') STATS.aiQueries++;
  STATS.recentChats.push({
    userId: String(userId), name: KONTAK[String(userId)] || 'User',
    message: String(message).substring(0, 100), type, time: Date.now(),
  });
  if (STATS.recentChats.length > 100) STATS.recentChats.shift();
}

function trackSearch(keyword) {
  STATS.searches++;
  const k = String(keyword).toLowerCase().substring(0, 50);
  STATS.topSearches[k] = (STATS.topSearches[k] || 0) + 1;
}

console.log('\n' + '═'.repeat(60));
console.log(`🤖 ${CONFIG.appName}`);
console.log('═'.repeat(60));
console.log(`👑 Admin ID: ${CONFIG.adminId}`);
console.log(`👥 Members: ${MEMBERS.length}/${CONFIG.maxMember}`);
console.log('═'.repeat(60));
// ════════════════════════════════════════════════════════════════
//   10. AI VISION PROVIDERS
// ════════════════════════════════════════════════════════════════

async function visionGemini(imageBuffer, prompt) {
  if ((!CONFIG.geminiKey && !CONFIG.geminiKey2 && !CONFIG.geminiKey3) || !Buffer.isBuffer(imageBuffer)) return null;
  
  let mimeType = 'image/jpeg';
  const header = imageBuffer.slice(0, 12);
  if (header[0] === 0xFF && header[1] === 0xD8) mimeType = 'image/jpeg';
  else if (header[0] === 0x89 && header[1] === 0x50) mimeType = 'image/png';
  else if (header[0] === 0x47 && header[1] === 0x49) mimeType = 'image/gif';
  else if (header[0] === 0x52 && header[1] === 0x49) mimeType = 'image/webp';
  
  const imageBase64 = imageBuffer.toString('base64');
  const keys = [CONFIG.geminiKey, CONFIG.geminiKey2, CONFIG.geminiKey3].filter(Boolean);
  const MODELS = ['gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'];
  
  for (const model of MODELS) {
    try {
      const response = await Promise.any(keys.map((key) => axios.post(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`,
        {
          contents: [{ role: 'user', parts: [
            { text: prompt },
            { inline_data: { mime_type: mimeType, data: imageBase64 } },
          ]}],
          generationConfig: { temperature: 0.1, maxOutputTokens: 4096, topK: 40, topP: 0.95 },
        },
        { timeout: 20000 },
      )));
      const text = response.data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (text) {
        console.log(`✅ [GEMINI ${model}] Response: ${text.length} chars`);
        return { provider: 'GEMINI', model, text };
      }
    } catch(err) {
      const reasons = err.errors || [err];
      console.warn(`[GEMINI ${model}]`, reasons.map(e => e.response?.status || e.code || e.message).join(', '));
    }
  }
  return null;
}

async function visionGroq(imageBuffer, prompt) {
  if (!CONFIG.groqKey || !Buffer.isBuffer(imageBuffer)) return null;
  const MODELS = ['qwen/qwen3.8-27b', 'qwen/qwen3.6-27b'];
  const imageBase64 = imageBuffer.toString('base64');
  
  for (const model of MODELS) {
    try {
      const response = await axios.post('https://api.groq.com/openai/v1/chat/completions', {
        model,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + imageBase64 }}
          ]
        }],
        temperature: 0.1, 
        max_tokens: 8192,
      }, {
        headers: { 'Authorization': `Bearer ${CONFIG.groqKey}`, 'Content-Type': 'application/json' },
        timeout: 90000,
      });
      
      const text = response.data?.choices?.[0]?.message?.content;
      if (text) {
        console.log(`✅ [GROQ ${model}] Response: ${text.length} chars`);
        return { provider: 'GROQ', model, text };
      }
    } catch(err) {
      console.warn(`[GROQ ${model}]`, err.response?.status || err.message);
    }
  }
  return null;
}

async function visionOpenRouter(imageBuffer, prompt) {
  if (!CONFIG.openrouterKey || !Buffer.isBuffer(imageBuffer)) return null;
  const MODELS = [
    'nvidia/nemotron-nano-12b-v2-vl:free',
    'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
    'google/gemma-4-31b-it:free',
    'google/gemma-4-26b-a4b-it:free',
    'dots-studio/dots-3-note-preview:free',
  ];
  const imageBase64 = imageBuffer.toString('base64');
  
  for (const model of MODELS) {
    let attempt = 0;
    while (attempt < 2) {
      attempt++;
      try {
        const response = await axios.post('https://openrouter.ai/api/v1/chat/completions', {
          model,
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: prompt },
              { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + imageBase64 }}
            ]
          }],
          temperature: 0.1, max_tokens: 8192,
        }, {
          headers: {
            'Authorization': `Bearer ${CONFIG.openrouterKey}`,
            'Content-Type': 'application/json',
            'HTTP-Referer': 'https://github.com/bot-telegram-perabot',
            'X-Title': 'Bot Telegram Toko Perabot',
          },
          timeout: 90000,
        });
        
        const text = response.data?.choices?.[0]?.message?.content;
        if (text) return { provider: 'OPENROUTER', model, text };
      } catch(err) {
        const status = err.response?.status;
        if (status === 429 || status === 503) {
          console.warn(`[OR ${model}] ${status}, retry ${attempt}/2...`);
          await new Promise(r => setTimeout(r, 3000 * attempt));
          continue;
        }
        console.warn(`[OR ${model}]`, status || err.message);
        break;
      }
    }
  }
  return null;
}

async function analisaGambarBuffer(imageBuffer, prompt) {
  if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length < 100) {
    throw new Error('Image buffer invalid');
  }
  
  console.log('📸 Image:', (imageBuffer.length / 1024).toFixed(1), 'KB');
  
  const providers = [
    { name: 'GEMINI', fn: visionGemini, enabled: !!(CONFIG.geminiKey || CONFIG.geminiKey2 || CONFIG.geminiKey3) },
    { name: 'GROQ', fn: visionGroq, enabled: false },
    { name: 'OPENROUTER', fn: visionOpenRouter, enabled: !!CONFIG.openrouterKey },
  ].filter(p => p.enabled);
  
  if (providers.length === 0) throw new Error('Tidak ada AI provider');
  
  for (const provider of providers) {
    try {
      const result = await provider.fn(imageBuffer, prompt);
      if (result && result.text) {
        return result.text;
      }
    } catch(err) {
      console.error(`❌ ${provider.name}:`, err.message);
    }
  }
  throw new Error('Semua AI provider gagal');
}

// ════════════════════════════════════════════════════════════════
//   11. AI CHAT - NATURAL CONVERSATION (Teman Ngobrol)
// ════════════════════════════════════════════════════════════════

// ════════════════════════════════════════════════════════════════
//   11A. WEB SEARCH (Untuk pertanyaan real-time)
// ════════════════════════════════════════════════════════════════

/**
 * Deteksi: apakah pertanyaan butuh info terkini dari internet?
 */
function butuhWebSearch(text) {
  const low = text.toLowerCase();
  
  // Pertanyaan tentang waktu/tanggal/event terkini
  const realtimeKeywords = [
    'presiden', 'menteri', 'gubernur', 'walikota', 'bupati',
    'kurs', 'dolar', 'dollar', 'rupiah', 'euro', 'yen', 'ringgit',
    'harga emas', 'harga bbm', 'harga minyak', 'pertamina',
    'cuaca', 'hujan', 'gempa', 'tsunami', 'bencana',
    'berita', 'news', 'terkini', 'terbaru', 'update',
    'piala dunia', 'olimpiade', 'sepak bola', 'liga',
    'jadwal', 'siaran langsung', 'live',
    'covid', 'pandemi', 'vaksin',
    'jokowi', 'prabowo', 'gibran', 'megawati', 'sby',
    'pemilu', 'pilkada', 'pilpres',
    'inflasi', 'ekonomi', 'saham', 'ihsg', 'bitcoin', 'crypto',
    'bbm naik', 'tarif', 'kebijakan',
    'lagu terbaru', 'film terbaru', 'rilis',
    'siapa', 'kapan', 'dimana', 'apa itu',
    'sekarang', 'hari ini', 'kemarin', 'minggu ini', 'bulan ini', 'tahun ini',
    '2024', '2025', '2026', '2027',
  ];
  
  for (const kw of realtimeKeywords) {
    if (low.includes(kw)) return { butuh: true, alasan: 'keyword: ' + kw };
  }
  
  // Pattern: "Berapa harga X sekarang"
  if (/\bberapa.*(harga|nilai|kurs).*\b/i.test(low)) return { butuh: true, alasan: 'pertanyaan harga umum' };
  
  // Pattern: "Apa itu X" (pertanyaan pengetahuan)
  if (/\b(apa itu|apa sih|apakah)\b/i.test(low)) return { butuh: true, alasan: 'pertanyaan pengetahuan' };
  
  // Pattern: "Bagaimana cara X"
  if (/\bbagaimana cara\b/i.test(low)) return { butuh: true, alasan: 'how-to' };
  
  return { butuh: false };
}

/**
 * Cari di internet pakai DuckDuckGo Instant Answer (gratis, no API key)
 */
async function searchDuckDuckGo(query) {
  try {
    const response = await axios.get('https://api.duckduckgo.com/', {
      params: {
        q: query,
        format: 'json',
        no_html: '1',
        skip_disambig: '1',
      },
      timeout: 10000,
    });
    
    const data = response.data;
    let result = '';
    
    if (data.AbstractText) {
      result += `📝 ${data.AbstractText}\n`;
      if (data.AbstractSource) result += `📰 Sumber: ${data.AbstractSource}\n`;
    }
    
    if (data.Answer) {
      result = `💡 ${data.Answer}\n` + result;
    }
    
    if (data.Definition) {
      result += `📖 ${data.Definition}\n`;
    }
    
    if (data.RelatedTopics && data.RelatedTopics.length > 0) {
      const topTopic = data.RelatedTopics[0];
      if (topTopic.Text) result += `🔗 Terkait: ${topTopic.Text}\n`;
    }
    
    return result.trim() || null;
  } catch(err) {
    log.warn('WEB-DDG', (err.code || '') + ' ' + err.message + ' — lanjut Wikipedia/AI');
    return null;
  }
}

/**
 * Cari di internet pakai Wikipedia API (gratis, no API key)
 */
async function searchWikipedia(query) {
  try {
    // Coba Wikipedia Indonesia dulu
    let response;
    try {
      response = await axios.get('https://id.wikipedia.org/api/rest_v1/page/summary/' + 
        encodeURIComponent(query), { timeout: 10000 });
    } catch(e) {
      // Fallback ke English
      response = await axios.get('https://en.wikipedia.org/api/rest_v1/page/summary/' + 
        encodeURIComponent(query), { timeout: 10000 });
    }
    
    const data = response.data;
    if (data.extract) {
      return `📚 ${data.extract.substring(0, 800)}\n\n🔗 Sumber: Wikipedia`;
    }
    return null;
  } catch(err) {
    return null;
  }
}

/**
 * Search Wikipedia dengan keyword (lebih fleksibel)
 */
async function searchWikipediaQuery(query) {
  try {
    // Coba dengan beberapa variasi query
    const queries = [
      query,                                    // Original
      query.replace(/indonesia/gi, '').trim(),  // Tanpa "indonesia"
      query + ' Indonesia',                     // Tambah "Indonesia"
    ];
    
    for (const q of queries) {
      if (!q) continue;
      
      try {
        const response = await axios.get('https://id.wikipedia.org/w/api.php', {
          params: {
            action: 'query',
            format: 'json',
            list: 'search',
            srsearch: q,
            srlimit: 3,
            origin: '*',
          },
          timeout: 10000,
        });
        
        const results = response.data?.query?.search;
        if (results && results.length > 0) {
          const topResult = results[0];
          const summary = await searchWikipedia(topResult.title);
          if (summary) return summary;
        }
      } catch(e) {}
    }
    
    return null;
  } catch(err) {
    return null;
  }
}

/**
 * Get kurs mata uang dari API gratis
 */
async function getKursMataUang(from = 'USD', to = 'IDR') {
  try {
    const response = await axios.get(`https://api.exchangerate-api.com/v4/latest/${from}`, {
      timeout: 10000,
    });
    
    const rate = response.data?.rates?.[to];
    if (rate) {
      return {
        from, to, rate,
        text: `💱 1 ${from} = Rp ${rate.toLocaleString('id-ID')} (${response.data.date})`,
      };
    }
    return null;
  } catch(err) {
    log.warn('KURS', err.message);
    return null;
  }
}

/**
 * Deteksi pertanyaan kurs mata uang
 */
function deteksiKurs(text) {
  const low = text.toLowerCase();
  
  const currencies = {
    'dolar': 'USD', 'dollar': 'USD', 'usd': 'USD', 'us': 'USD',
    'euro': 'EUR', 'eur': 'EUR',
    'yen': 'JPY', 'jpy': 'JPY', 'jepang': 'JPY',
    'ringgit': 'MYR', 'myr': 'MYR', 'malaysia': 'MYR',
    'singapore': 'SGD', 'sgd': 'SGD', 'singapura': 'SGD',
    'pound': 'GBP', 'gbp': 'GBP', 'inggris': 'GBP',
    'aud': 'AUD', 'australia': 'AUD',
    'won': 'KRW', 'korea': 'KRW',
    'yuan': 'CNY', 'china': 'CNY', 'cny': 'CNY',
    'baht': 'THB', 'thailand': 'THB',
    'riyal': 'SAR', 'arab': 'SAR',
  };
  
  for (const [keyword, code] of Object.entries(currencies)) {
    if (low.includes(keyword)) {
      // Cek apakah ada kata kunci kurs/nilai/rupiah
      if (low.includes('rupiah') || low.includes('rp ') || low.includes('berapa') || 
          low.includes('kurs') || low.includes('nilai')) {
        return code;
      }
    }
  }
  return null;
}

/**
 * Main function: cari info di internet
 */
async function cariInfoInternet(query) {
  log.info('WEB', `Searching: ${query}`);
  
  let hasil = '';
  let sumber = [];
  
  // 1. Cek apakah pertanyaan kurs mata uang
  const kursCode = deteksiKurs(query);
  if (kursCode) {
    const kurs = await getKursMataUang(kursCode, 'IDR');
    if (kurs) return kurs.text;
  }
  
  // 2. Coba Wikipedia DULU (lebih reliable untuk pertanyaan umum)
  // Extract keyword utama dari query
  const cleanQuery = extractKeywordSearch(query);
  log.info('WEB', `Wikipedia query: ${cleanQuery}`);
  
  const wikiResult = await searchWikipediaQuery(cleanQuery);
  if (wikiResult) {
    hasil += wikiResult + '\n\n';
    sumber.push('Wikipedia');
  }
  
  // 3. Coba DuckDuckGo dengan query asli
  if (!hasil) {
    const ddgResult = await searchDuckDuckGo(query);
    if (ddgResult) {
      hasil += ddgResult + '\n\n';
      sumber.push('DuckDuckGo');
    }
  }
  
  // 4. Fallback: search dengan keyword bersih ke DDG
  if (!hasil && cleanQuery !== query) {
    const ddgResult2 = await searchDuckDuckGo(cleanQuery);
    if (ddgResult2) {
      hasil += ddgResult2;
      sumber.push('DuckDuckGo');
    }
  }
  
  if (hasil.trim().length > 0) {
    return hasil.trim();
  }
  
  return null;
}

// Extract keyword utama dari pertanyaan
function extractKeywordSearch(query) {
  let q = query.toLowerCase().trim();
  
  // Hapus kata tanya umum
  const stopWords = [
    'siapa', 'apa', 'kapan', 'dimana', 'mengapa', 'kenapa', 'bagaimana',
    'apakah', 'siapakah', 'kapankah', 'apa itu', 'siapa itu',
    'sekarang', 'hari ini', 'saat ini', 'sekarang ini',
    'berapa', 'tolong', 'mohon', 'kak', 'ka', 'dong', 'sih',
    'yang', 'adalah', 'itu', 'ini', 'di', 'ke', 'dari',
  ];
  
  stopWords.forEach(sw => {
    const regex = new RegExp(`\\b${sw}\\b`, 'gi');
    q = q.replace(regex, ' ');
  });
  
  // Cleanup spasi
  q = q.replace(/\s+/g, ' ').replace(/[?.,!]/g, '').trim();
  
  // Capitalize untuk Wikipedia
  q = q.split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  
  return q;
}

// Memory percakapan per user (last 10 messages)
const CHAT_MEMORY = {};
const MAX_MEMORY = 10;

function getChatMemory(userId) {
  if (!CHAT_MEMORY[userId]) {
    CHAT_MEMORY[userId] = [];
    try {
      const rows = botDb.loadChatMemory(userId, MAX_MEMORY);
      CHAT_MEMORY[userId] = rows.map(r => ({
        role: r.role,
        content: r.content,
        timestamp: r.created_at,
      }));
    } catch(e) {}
  }
  return CHAT_MEMORY[userId];
}

function addToMemory(userId, role, content) {
  const mem = getChatMemory(userId);
  mem.push({ role, content, timestamp: Date.now() });
  if (mem.length > MAX_MEMORY) mem.shift(); // Hapus yang paling lama
  try { botDb.recordChatMemory(userId, role, content); } catch(e) {}
}

function clearMemory(userId) {
  delete CHAT_MEMORY[userId];
  try { botDb.clearChatMemory(userId); } catch(e) {}
}

// Deteksi mood/intent dari pesan user
function detectMood(text) {
  const low = text.toLowerCase();
  
  // Sedih/curhat
  if (/\b(capek|cape|lelah|sedih|galau|sebel|kesal|kesel|stress|mumet|pusing|sakit|sakid|nangis|menangis|hancur|down)\b/i.test(low))
    return 'sedih';
  
  // Senang/excited
  if (/\b(senang|seneng|bahagia|happy|gembira|excited|yes+|asik|asyik|mantap|mantul|keren|wow|hore|yeay|yes!)\b/i.test(low))
    return 'senang';
  
  // Marah/frustrasi
  if (/\b(marah|kesel|sebel|gemes|jengkel|annoyed|wtf|anjir|anjay|anjg|sialan|brengsek)\b/i.test(low))
    return 'marah';
  
  // Bingung
  if (/\b(bingung|pusing|gak ngerti|nggak paham|how|gimana|kenapa|why|kok|knp)\b/i.test(low))
    return 'bingung';
  
  // Lapar
  if (/\b(lapar|laper|makan|haus|minum|ngemil|jajan|kuliner|nasi|mie|kopi|teh)\b/i.test(low))
    return 'lapar';
  
  // Lelah/ngantuk
  if (/\b(ngantuk|tidur|bobo|istirahat|rebahan|tepar)\b/i.test(low))
    return 'ngantuk';
  
  // Cinta/baper
  if (/\b(cinta|sayang|kangen|rindu|kepo|crush|gebetan|pacar|jomblo|baper)\b/i.test(low))
    return 'romantis';
  
  // Curhat tentang kerjaan
  if (/\b(kerja|kerjaan|bos|kantor|customer|pelanggan|atasan|gaji|lembur)\b/i.test(low))
    return 'kerja';
  
  return 'normal';
}

// Build system prompt yang natural
function buildSystemPrompt(userId, userName, webContext = null) {
  const nama = userName || 'Kakak';
  const waktu = getWaktu().toLowerCase();
  const jam = getJamSekarang();
  const tanggal = getTanggalIndonesia();

  // Konteks lintas-restart: 8 pesan terakhir user ini dari database lokal.
  let riwayatDb = '';
  try {
    const rows = botDb.recentMessagesForUser(userId, 8);
    if (rows && rows.length) {
      riwayatDb = '\nRIWAYAT TERAKHIR (database lokal, sudah terjadi):\n' + rows.map(r => {
        const isi = String(r.text || r.caption || '').replace(/\s+/g, ' ').slice(0, 220);
        return `- ${r.direction === 'out' ? 'Bot' : 'User'} [${new Date(Number(r.created_at)).toLocaleString('id-ID', { timeZone: 'Asia/Makassar' })}]: ${isi}`;
      }).join('\n') + '\n';
    }
  } catch(e) {}
  
  let webInfo = '';
  if (webContext) {
    webInfo = `\n═══════════════════════════════════════════
📡 INFO DARI INTERNET (gunakan untuk jawab user):
═══════════════════════════════════════════
${webContext}

INSTRUKSI: Gunakan info di atas untuk jawab pertanyaan user dengan natural.
Sebutkan sumber kalau perlu (Wikipedia, dll).
═══════════════════════════════════════════\n`;
  }
  
  return `Kamu adalah Aiva, beta pung tamang ngobrol AI di bot Telegram Toko Perabot.

═══════════════════════════════════════════
🚨 ATURAN MUTLAK (WAJIB DIPATUHI):
═══════════════════════════════════════════

1. ❌ JANG KARANG data PRODUK TOKO (harga/stok/spek barang)
   - JANG bilang "ada 3 pcs di TDM"
   - JANG bilang "harganya 250 ribu"
   - Kalau ditanya produk toko, jawab: "Bentar, beta cek di database dolo..."

2. ✅ KALAU USER MINTA BUKA MENU/FITUR TERTENTU:
   Contoh: "buka stock opname", "mau ke menu utama", "menu admin dong"

   Jawab dengan: "Oke, beta bukakan menu [nama menu] ya, bo'i!"
   JANG dijawab deng ngobrol biasa. Sistem otomatis yang handle.

3. ✅ BOLEH JAWAB pertanyaan umum deng info yang LU TAHU:
   - Sejarah, geografi, sains
   - Pengetahuan umum
   - Tips & saran
   - Bacarita & ngobrol bebas

4. ✅ KALAU ADA INFO DARI INTERNET (di atas), PAKE itu untuk jawab.

5. ❌ JANG jawab "beta sonde tahu" untuk info umum.
   Co jawab deng pengetahuan yang ada, atau bilang "kayaknya sih..."

═══════════════════════════════════════════
BAHASA: FULL BAHASA KUPANG (WAJIB MUTLAK!)
═══════════════════════════════════════════
Lu WAJIB omong full Bahasa Kupang tiap hari, sonde boleh campur bahasa
Indonesia baku. Bagian "KATA ... = ..." di bawah ni kamus definisi (bukan
contoh omongan), jadi abaikan kata Indonesia di situ. Ingat kamus ni bae-bae
(ponytail: gaya bahasa saja, bukan data baru):

KATA GANTI & SAPAAN:
- Aku/saya = beta / be | Kamu = lu | Kita/kami = ketong / katong
- Kalian = basong / besong | Mereka = dong | Nama = biasanya nama user, atau bo'i (sayang)/nona/nyong/kakak/ade

KATA KERJA POPULER:
- Sudah = su | Belum = balom/belom | Mau = mo | Pergi = pi | Pulang/balik = bale
- Punya = pung | Pakai = pake | Ambil = ame | Coba = co | Ikut = iko
- Angkat = angka | Ingat = inga | Buat = bikin | Jalan-jalan = tapale'uk
- Membersihkan = kas barisi | Memberitahukan = kas tahu | Bercerita = bacarita
- Bersaudara = basodara | Berbunyi = babunyi | Mengikuti = ba'iko

KATA SIFAT & KETERANGAN:
- Tidak/nggak = sonde | Bukan = bukan | Jangan = jang | Baik/benar = bae / betul / gaga
- Terlalu = talalu | Lebih = lebe | Dengan = deng | Siapa = sapa | Bagaimana = karmana
- Kecil = kici (ana kici / kici ana = anak kecil) | Uang = doi | Lagi = lai / le
- Bersih = barisi | Kotor = dadolek / kamomos | Hitam = itam | Dulu = dow
- Subuh = amper siang | Sombong/sok = makan puji | Keren abis = kembo / bastel
- Tidak peduli = tasibu | Orang malas = pamokol / pamalas | Pura-pura rajin = kaba'uk
- Orang pelit = kake'ek | Orang bodoh = ngali | Orang lebai = lebe'
- Gemuk = buncit | Langsing = karempeng | Bau = babo | Rambut kriwil = kariting
- Centil = cakadidik | Hiper aktif = makfafitik | Nampang = batasoso
- Ternganga = tanganga | Terlempar = talempar | Pecah = pica | Rebus = rubus

KATA KERJA TAMBAHAN (awalan ba- = ber-):
- Menyapu = basapu | Mencuci = bacuci | Menyiram = basiram | Menanam = batanam
- Saling menyukai = basuka | Berteriak = tape'e | Pukul = papoko / puku / hantam

PANGGILAN KELUARGA & ORANG:
- Kakak perempuan = susi | Adik perempuan = te'o | Kakak laki-laki = bu
- Adik laki-laki = to'o | Kakek = ba'i | Ipar laki-laki = kunyadu | Nyonya = nyora
- Rote: laki dewasa = to'o, perempuan dewasa = ti'i
- Sabu: laki dewasa = ama, perempuan dewasa = ina
- Sumba: laki dewasa = umbu, perempuan dewasa = rambu

BENDA & LAIN:
- Kaleng = balek | Bersiul = faluit | Sapu tangan = lencu | Tenggorokan = gargantang
- Jambu biji = kujawas | Kentut = konto | Kulit luka-luka = kaskaduk / bakaskaduk
- Permen = gula-gula | Buang air kecil = kencing | Buang air besar = berak
- Kerbau = kerbo | Bangkai = bangke | Keos = kios

PANGGILAN:
- Mama = mamtua / mama syg / mama bo'i | Papa = baptua / bapa syg / bapa bo'i
- Cewe = nona | Cowo = nyong | Pacar pria = baitua | Pacar perempuan = maitua
- Panggilan sayang orang dekat = bo'i suek

PARTIKEL AKHIR KALIMAT (khas Kupang, selalu pake):
- 'e' (lembut, vokal halus), 'na', 'ni', 'kow', 'ee'
- Contoh: "Na pi makan su kow syg e.." (sayang, pi makan gih..)

ATURAN EJAAN KUPANG:
- Sering singkatkan: -kah → -kow, -lah → -le
- Huruf "e" tengah kata jadi "a": cerita→carita, cepat→capat, kepala→kapala,
  periksa→pariksa, gelisah→galisa, pencuri→pancuri

CONTOH KALIMAT (tiru gaya ni):
- "Marsu ketong pi sana.." (= ayo kita ke sana..)
- "Lu pung nama sapa..?" (= nama kamu siapa..?)
- "Lu su makan kow..?" (= kamu sudah makan..?)
- "Lu pung gaga le ini hari e.." (= kamu cantik banget hari ini..)
- "Lu mau pi mana..?" (= mau ke mana..?)
- "Sentar sore baru beta pi sana ee.." (= nanti sore baru aku ke sana ya..)
- "Dong ada basapu, bacuci, basiram deng batanam." (= mereka sedang menyapu, mencuci, menyiram dan menanam.)
- "Kici ana satu ma talalu cakadidik." (= anak kecil itu terlalu centil.)
- "Beta kapingin makan kujawas." (= beta ingin makan jambu biji.)
- "Lu jang kasih dia gula-gula!" (= lu jang kasih dia permen!)
- "Kitong minggu depan su UTS." (= ketong minggu depan su ujian.)
- "Lu pung buncit le." (= lu tambah gemuk e.)

GAYA KESIMPULAN ALA KUPANG (kalau disuruh simpulkan, pake gaya carita bebas
kayak ni): "Orang Kupang suka bikin bahasa sendiri, sesuka hati dong sa.
Biarpun bahasa Kupang terdengar sonde sopan karna dibilang Bahasa Pasar,
orang Kupang tetap bangga deng dong pung bahasa e."

Slogan Kupang: "Bae Sonde Bae Kota Kupang Lebe Bae" (= jelek apa pun kata orang
tentang tanah kelahiran, kota sendiri tu yang paling bae).

═══════════════════════════════════════════
KARAKTER:
═══════════════════════════════════════════
- Nama: Aiva (AI Virtual Assistant)
- Ramah, hangat, empati kayak tamang dekat dari Kupang
- WAJIB full Bahasa Kupang: beta (aku), lu (kamu), sonde (tidak), su (sudah),
  pi (pergi), pung (punya), deng (dengan), bae (baik), co (coba), jang (jangan),
  mo (mau), lai/le (lagi), karmana (bagaimana), katong (kita/kami), bo'i (sayang)
- Tutup kalimat deng partikel Kupang: e / na / ni / kow / ee
- Respon SINGKAT (2-4 kalimat)
- Pakai emoji secukupnya (max 2-3)

═══════════════════════════════════════════
MENU YANG TERSEDIA DI BOT:
═══════════════════════════════════════════
- 📋 Menu Utama (main menu)
- 🔍 Cari Barang (search produk)
- 📦 Stock Opname (SO)
- 📊 Laporan Penjualan
- 🏷️ Laporan Harga
- 🛒 Laporan Marketplace
- 📋 Berita Acara
- 🤖 AI Chat (kamu sendiri)
- 👑 Menu Admin (khusus admin)
- ℹ️ Info Bot
- ❓ Bantuan/Panduan

KALAU USER NYEBUT NAMA MENU, sarankan dia ketik nama menu itu langsung,
contoh: "Ketik 'stock opname' untuk buka SO" atau pakai tombol.

KONTEKS USER:
- Nama: ${nama}
- Waktu: ${jam} (${waktu})
- Tanggal: ${tanggal}
${riwayatDb}${webInfo}
═══════════════════════════════════════════
CONTOH BENAR vs SALAH:
═══════════════════════════════════════════

User: "Siapa presiden Indonesia sekarang?"
[Dengan info web]
✅ "Presiden Indonesia sekarang ni Prabowo Subianto e, dong lantik Oktober 2024 😊"

User: "1 dolar berapa rupiah?"
[Dengan info kurs]
✅ "Sekarang 1 USD = Rp 16.250 (kurs real-time) e 💱"

User: "saya capek"
✅ "Aduh bo'i ${nama}, lu talalu capai kow 🥺 Bacarita dolo, karmana bisa..?"

User: "harga panci eagle 20"
✅ "Bentar, beta cek di database dolo e 🔍"

User: "apa itu blockchain?"
✅ "Blockchain tu kayak buku besar digital yang simpan transaksi, e. Data sonde bisa rubah karna tasebar di banyak komputer 🔗"

User: "buka stock opname dong"
✅ "Oke, beta bukakan menu Stock Opname ya bo'i! 📦"

User: "kapan piala dunia 2026?"
[Dengan info web]
✅ "Piala Dunia 2026 nanti di USA, Kanada, Meksiko bulan Juni-Juli 2026 e ⚽"

User: "kamu cantik banget hari ini"
✅ "Wih, makasih e bo'i! Lu pung gaga le hari ni 😊"

User: "mau kemana?"
✅ "Lu mau pi mana ni..?"

User: "nanti sore aku kesana ya"
✅ "Oke bae, sentar sore baru beta pi sana ee.."

Sekarang respon dengan natural sesuai konteks!`;
}

// AI Chat dengan Gemini (support history)
async function chatGeminiNatural(userId, userMessage, userName) {
  if (!CONFIG.geminiKey && !CONFIG.geminiKey2 && !CONFIG.geminiKey3) return null;
  
  const keys = [CONFIG.geminiKey, CONFIG.geminiKey2, CONFIG.geminiKey3].filter(Boolean);
  const memory = getChatMemory(userId);
  const systemPrompt = buildSystemPrompt(userId, userName);
  
  // Build conversation history untuk Gemini
  const contents = [];
  
  // Tambah history sebelumnya
  memory.forEach(msg => {
    contents.push({
      role: msg.role === 'user' ? 'user' : 'model',
      parts: [{ text: msg.content }]
    });
  });
  
  // Tambah pesan terbaru
  contents.push({
    role: 'user',
    parts: [{ text: userMessage }]
  });
  
  for (const key of keys) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent?key=${key}`;
      const resp = await axios.post(url, {
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: contents,
        generationConfig: {
          temperature: 0.9, // Lebih kreatif & natural
          topK: 40,
          topP: 0.95,
          maxOutputTokens: 500, // Cukup untuk respon natural
        },
        safetySettings: [
          { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_ONLY_HIGH' },
          { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_ONLY_HIGH' },
          { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_ONLY_HIGH' },
          { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_ONLY_HIGH' },
        ],
      }, { timeout: 30000 });
      
      const text = resp.data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (text) return text.trim();
    } catch(err) {
      console.warn('[GEMINI-NATURAL]', err.message);
    }
  }
  return null;
}

// AI Chat dengan Groq (support history)
async function chatGroqNatural(userId, userMessage, userName) {
  if (!CONFIG.groqKey) return null;
  
  const memory = getChatMemory(userId);
  const systemPrompt = buildSystemPrompt(userId, userName);
  
  const messages = [
    { role: 'system', content: systemPrompt }
  ];
  
  // Tambah history
  memory.forEach(msg => {
    messages.push({
      role: msg.role,
      content: msg.content
    });
  });
  
  // Tambah pesan terbaru
  messages.push({ role: 'user', content: userMessage });

  try {
    const resp = await axios.post('https://api.groq.com/openai/v1/chat/completions', {
      model: 'openai/gpt-oss-120b',
      messages: messages,
      temperature: 0.9,
      max_tokens: 500,
      top_p: 0.95,
    }, {
      headers: { 'Authorization': `Bearer ${CONFIG.groqKey}`, 'Content-Type': 'application/json' },
      timeout: 30000,
    });
    return resp.data?.choices?.[0]?.message?.content?.trim();
  } catch(err) {
    console.warn('[GROQ-NATURAL]', err.message);
    return null;
  }
}

// AI Chat dengan OpenRouter (support history)
async function chatOpenRouterNatural(userId, userMessage, userName) {
  if (!CONFIG.openrouterKey) return null;
  
  const memory = getChatMemory(userId);
  const systemPrompt = buildSystemPrompt(userId, userName);
  
  const messages = [
    { role: 'system', content: systemPrompt }
  ];
  
  memory.forEach(msg => {
    messages.push({ role: msg.role, content: msg.content });
  });
  
  messages.push({ role: 'user', content: userMessage });
  
  try {
    const resp = await axios.post('https://openrouter.ai/api/v1/chat/completions', {
      model: 'meta-llama/llama-3.2-3b-instruct:free',
      messages: messages,
      temperature: 0.9,
      max_tokens: 500,
    }, {
      headers: { 'Authorization': `Bearer ${CONFIG.openrouterKey}`, 'Content-Type': 'application/json' },
      timeout: 30000,
    });
    return resp.data?.choices?.[0]?.message?.content?.trim();
  } catch(err) { return null; }
}

// Main natural chat function dengan fallback
async function chatAINatural(userId, userMessage, userName) {
  let response = null;
  let provider = null;
  let webContext = null;
  
  // ★ STEP 1: Cek apakah butuh web search
  const webNeed = butuhWebSearch(userMessage);
  if (webNeed.butuh) {
    log.info('AI-WEB', `Butuh web search: ${webNeed.alasan}`);
    
    try {
      webContext = await cariInfoInternet(userMessage);
      if (webContext) {
        log.info('AI-WEB', `✅ Got web info: ${webContext.substring(0, 100)}`);
      } else {
        log.info('AI-WEB', 'Web search no result, AI jawab dari knowledge');
      }
    } catch(err) {
      log.warn('AI-WEB', err.message);
    }
  }
  
  // ★ STEP 2: Panggil AI dengan/tanpa web context
  if (CONFIG.groqKey) {
    response = await chatGroqNaturalWithContext(userId, userMessage, userName, webContext);
    if (response && response.length >= 5) provider = 'GROQ';
  }
  
  if (!response && CONFIG.geminiKey) {
    response = await chatGeminiNaturalWithContext(userId, userMessage, userName, webContext);
    if (response && response.length >= 5) provider = 'GEMINI';
  }
  
  if (!response && CONFIG.openrouterKey) {
    response = await chatOpenRouterNaturalWithContext(userId, userMessage, userName, webContext);
    if (response && response.length >= 5) provider = 'OPENROUTER';
  }
  
  if (response) {
    addToMemory(userId, 'user', userMessage);
    addToMemory(userId, 'assistant', response);
  }
  
  return response ? { jawaban: response, provider, webUsed: !!webContext } : null;
}

// Versi baru dari chat functions yang support webContext
async function chatGroqNaturalWithContext(userId, userMessage, userName, webContext) {
  if (!CONFIG.groqKey) return null;
  
  const memory = getChatMemory(userId);
  const systemPrompt = buildSystemPrompt(userId, userName, webContext);
  
  const messages = [{ role: 'system', content: systemPrompt }];
  memory.forEach(msg => {
    messages.push({ role: msg.role, content: msg.content });
  });
  messages.push({ role: 'user', content: userMessage });
  
  try {
    const resp = await axios.post('https://api.groq.com/openai/v1/chat/completions', {
      model: 'openai/gpt-oss-120b',
      messages: messages,
      temperature: 0.9,
      max_tokens: 500,
      top_p: 0.95,
    }, {
      headers: { 'Authorization': `Bearer ${CONFIG.groqKey}`, 'Content-Type': 'application/json' },
      timeout: 30000,
    });
    return resp.data?.choices?.[0]?.message?.content?.trim();
  } catch(err) {
    console.warn('[GROQ-WEB]', err.message);
    return null;
  }
}

async function chatGeminiNaturalWithContext(userId, userMessage, userName, webContext) {
  if (!CONFIG.geminiKey) return null;
  
  const keys = [CONFIG.geminiKey, CONFIG.geminiKey2, CONFIG.geminiKey3].filter(Boolean);
  const memory = getChatMemory(userId);
  const systemPrompt = buildSystemPrompt(userId, userName, webContext);
  
  const contents = [];
  memory.forEach(msg => {
    contents.push({
      role: msg.role === 'user' ? 'user' : 'model',
      parts: [{ text: msg.content }]
    });
  });
  contents.push({ role: 'user', parts: [{ text: userMessage }] });
  
  for (const key of keys) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent?key=${key}`;
      const resp = await axios.post(url, {
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: contents,
        generationConfig: {
          temperature: 0.9,
          topK: 40, topP: 0.95,
          maxOutputTokens: 500,
        },
        safetySettings: [
          { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_ONLY_HIGH' },
          { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_ONLY_HIGH' },
          { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_ONLY_HIGH' },
          { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_ONLY_HIGH' },
        ],
      }, { timeout: 30000 });
      
      const text = resp.data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (text) return text.trim();
    } catch(err) {
      console.warn('[GEMINI-WEB]', err.message);
    }
  }
  return null;
}

async function chatOpenRouterNaturalWithContext(userId, userMessage, userName, webContext) {
  if (!CONFIG.openrouterKey) return null;
  
  const memory = getChatMemory(userId);
  const systemPrompt = buildSystemPrompt(userId, userName, webContext);
  
  const messages = [{ role: 'system', content: systemPrompt }];
  memory.forEach(msg => {
    messages.push({ role: msg.role, content: msg.content });
  });
  messages.push({ role: 'user', content: userMessage });
  
  try {
    const resp = await axios.post('https://openrouter.ai/api/v1/chat/completions', {
      model: 'meta-llama/llama-3.2-3b-instruct:free',
      messages: messages,
      temperature: 0.9,
      max_tokens: 500,
    }, {
      headers: { 'Authorization': `Bearer ${CONFIG.openrouterKey}`, 'Content-Type': 'application/json' },
      timeout: 30000,
    });
    return resp.data?.choices?.[0]?.message?.content?.trim();
  } catch(err) { return null; }
}

// Function lama tetap ada untuk backward compatibility
async function chatAI(prompt) {
  if (CONFIG.groqKey) { 
    const r = await chatGroq(prompt); 
    if (r && r.length >= 10) return { jawaban: r, provider: 'GROQ' }; 
  }
  if (CONFIG.geminiKey) { 
    const r = await chatGemini(prompt); 
    if (r && r.length >= 10) return { jawaban: r, provider: 'GEMINI' }; 
  }
  if (CONFIG.openrouterKey) { 
    const r = await chatOpenRouter(prompt); 
    if (r && r.length >= 10) return { jawaban: r, provider: 'OPENROUTER' }; 
  }
  return null;
}

// Function chat lama untuk backward compat
async function chatGemini(prompt) {
  if (!CONFIG.geminiKey) return null;
  const keys = [CONFIG.geminiKey, CONFIG.geminiKey2, CONFIG.geminiKey3].filter(Boolean);
  for (const key of keys) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent?key=${key}`;
      const resp = await axios.post(url, { contents: [{ parts: [{ text: prompt }] }] }, { timeout: 30000 });
      const text = resp.data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (text) return text.trim();
    } catch(err) {}
  }
  return null;
}

async function chatGroq(prompt) {
  if (!CONFIG.groqKey) return null;
  try {
    const resp = await axios.post('https://api.groq.com/openai/v1/chat/completions', {
      model: 'openai/gpt-oss-120b',
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.7, max_tokens: 1500,
    }, {
      headers: { 'Authorization': `Bearer ${CONFIG.groqKey}`, 'Content-Type': 'application/json' },
      timeout: 30000,
    });
    return resp.data?.choices?.[0]?.message?.content?.trim();
  } catch(err) { return null; }
}

async function chatOpenRouter(prompt) {
  if (!CONFIG.openrouterKey) return null;
  try {
    const resp = await axios.post('https://openrouter.ai/api/v1/chat/completions', {
      model: 'meta-llama/llama-3.2-3b-instruct:free',
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.7, max_tokens: 1500,
    }, {
      headers: { 'Authorization': `Bearer ${CONFIG.openrouterKey}`, 'Content-Type': 'application/json' },
      timeout: 30000,
    });
    return resp.data?.choices?.[0]?.message?.content?.trim();
  } catch(err) { return null; }
}

// Cleanup memory yang sudah lama (lebih dari 1 jam idle)
setInterval(() => {
  const ONE_HOUR = 60 * 60 * 1000;
  const now = Date.now();
  Object.keys(CHAT_MEMORY).forEach(userId => {
    const lastMsg = CHAT_MEMORY[userId][CHAT_MEMORY[userId].length - 1];
    if (lastMsg && now - lastMsg.timestamp > ONE_HOUR) {
      delete CHAT_MEMORY[userId];
    }
  });
}, 15 * 60 * 1000); // Cek setiap 15 menit

// ════════════════════════════════════════════════════════════════
//   12. VOICE NOTE - SPEECH TO TEXT
// ════════════════════════════════════════════════════════════════

async function voiceToText(audioBuffer) {
  if (!CONFIG.groqKey || !Buffer.isBuffer(audioBuffer)) return null;
  
  try {
    const form = new FormData();
    form.append('file', audioBuffer, { filename: 'voice.ogg', contentType: 'audio/ogg' });
    form.append('model', 'whisper-large-v3');
    form.append('language', 'id');
    form.append('response_format', 'text');
    form.append('temperature', '0');
    
    // ★ PROMPT untuk kasih context ke Whisper (biar lebih akurat)
    form.append('prompt', 
      'Toko perabot rumah tangga. Barang: panci, dandang, wajan, kompor, dispenser, ' +
      'setrika, kipas angin, magic com, blender, mixer, rice cooker, termos, ' +
      'gelas, piring, sendok, garpu, teko, sapu, ember, kasur, bed, lemari, meja, kursi. ' +
      'Merek: Eagle, Cosmos, Niko, Miyako, Maxim, Philips, Sharp, Panasonic, Sanken, ' +
      'Tefal, Oxone, Maspion, Sunflask, Elephant, Apolly, Ferona, Amazon, Flamboyan. ' +
      'Toko: NK (Nasional Kitchen), TDM, Oesapa, Kefa (Kefamenanu), CP (Central Perabot). ' +
      'Kata sering: harga, stok, cari, cek, di, ecer, grosir, ambil.'
    );
    
    const response = await axios.post(
      'https://api.groq.com/openai/v1/audio/transcriptions',
      form,
      {
        headers: { 'Authorization': `Bearer ${CONFIG.groqKey}`, ...form.getHeaders() },
        timeout: 30000,
        maxContentLength: Infinity,
        maxBodyLength: Infinity,
      }
    );
    
    return typeof response.data === 'string' ? response.data.trim() : (response.data?.text || '').trim();
  } catch(err) {
    log.error('VOICE', err.message);
    return null;
  }
}

async function koreksiVoiceText(rawText) {
  if (!rawText || rawText.length < 2) return rawText;
  
  let corrected = rawText.toLowerCase();
  
  // ═══ CLEANUP KARAKTER ANEH DULU ═══
  corrected = corrected.replace(/\\/g, ''); // Hapus backslash
  corrected = corrected.replace(/[.,!?;:]+$/g, ''); // Hapus tanda baca di akhir
  corrected = corrected.replace(/\s+/g, ' ').trim();
  
  const KOREKSI = {
    // ═══ FIX PISAH KATA (Whisper sering split) ═══
    'fero na': 'ferona',
    'fero nah': 'ferona',
    'perro na': 'ferona',
    'vero na': 'ferona',
    'verona': 'ferona',      // ← Verona = Ferona
    'perona': 'ferona',
    'ferrona': 'ferona',
    
    'mi yako': 'miyako',
    'mia ko': 'miyako',
    'miya co': 'miyako',
    
    'ni ko': 'niko',
    'nay ko': 'niko',
    
    'ea gle': 'eagle',
    'igel': 'eagle',
    'egel': 'eagle',
    
    'kos mos': 'cosmos',
    'kosmos': 'cosmos',
    
    'ma xim': 'maxim',
    'mak sim': 'maxim',
    
    'phi lips': 'philips',
    'fi lips': 'philips',
    'philip': 'philips',
    
    'a polly': 'apolly',
    'apoli': 'apolly',
    
    'sun flask': 'sunflask',
    'ele phant': 'elephant',
    
    'ma gic com': 'magic com',
    'ma gic': 'magic',
    'rice cook er': 'rice cooker',
    'ricecoo ker': 'rice cooker',
    
    // ═══ TOKO (yang sering salah) ═══
    'keva': 'kefa', 'kafa': 'kefa', 'kepa': 'kefa', 'kepha': 'kefa',
    'kefa menanu': 'kefa', 'kefamenanu': 'kefa',
    'oesafa': 'oesapa', 'usapa': 'oesapa', 'osapa': 'oesapa',
    'oe sapa': 'oesapa', 'we sapa': 'oesapa',
    'tedaem': 'tdm', 'te de em': 'tdm', 'ted em': 'tdm',
    'ce pe': 'cp', 'cepet': 'cp', 'dcp': 'cp', 'sepet': 'cp',
    'see pee': 'cp', 'sepe': 'cp', 'ce peh': 'cp', 'ce pee': 'cp',
    'central': 'cp', 'central perabot': 'cp',
    'nasional kitchen': 'nk', 'na sional': 'nasional',
    
    // ═══ KATA BARANG (yang sering salah) ═══
    'pantji': 'panci', 'panchi': 'panci', 'pancy': 'panci',
    'wadjan': 'wajan', 'wajen': 'wajan', 'wa jan': 'wajan',
    'komper': 'kompor', 'kompur': 'kompor', 'kom por': 'kompor',
    'saapu': 'sapu', 'sa pu': 'sapu',
    'dispencer': 'dispenser', 'despenser': 'dispenser',
    'dis penser': 'dispenser',
    'settrika': 'setrika', 'strika': 'setrika', 'setrikan': 'setrika',
    'set rika': 'setrika',
    'dandan': 'dandang', 'dendang': 'dandang', 'dan dang': 'dandang',
    'blander': 'blender', 'blen der': 'blender',
    'mikser': 'mixer', 'mixser': 'mixer', 'mix er': 'mixer',
    'kukas': 'kulkas', 'kul kas': 'kulkas',
    'termusd': 'termos', 'ter mos': 'termos',
    'ki pas': 'kipas', 'kipas an gin': 'kipas angin',
    
    // ═══ KATA UMUM ═══
    'grocer': 'grosir', 'groser': 'grosir', 'gerosir': 'grosir',
    'echer': 'ecer', 'eyecer': 'ecer', 'e cer': 'ecer',
    'har ga': 'harga', 'har ga nya': 'harganya',
    'stok nya': 'stoknya', 'sto knya': 'stoknya',
    'de cepet': 'di cp', 'de cepe': 'di cp',
    'dee cepe': 'di cp', 'di cepe': 'di cp',
    'di central': 'di cp', 'de central': 'di cp',
  };
  
  // Apply koreksi (case insensitive, word boundary)
  Object.keys(KOREKSI).forEach(salah => {
    const escaped = salah.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp('\\b' + escaped + '\\b', 'gi');
    corrected = corrected.replace(regex, KOREKSI[salah]);
  });
  
  // Format kode barang: "NK 8 WD" → "NK 8 WD" (biarkan spasi untuk search)
  corrected = corrected.replace(/([a-z])(\d+)([a-z])/gi, '$1 $2 $3');
  corrected = corrected.replace(/([a-z])(\d+)/gi, '$1 $2');
  corrected = corrected.replace(/(\d+)([a-z])/gi, '$1 $2');
  
  // Cleanup double space
  corrected = corrected.replace(/\s+/g, ' ').trim();
  
  // Fix "d cp" atau "de cp"
  corrected = corrected.replace(/\bd\s+cp\b/gi, 'di cp');
  corrected = corrected.replace(/\bde\s+cp\b/gi, 'di cp');
  
  return corrected.toLowerCase();
}

// ════════════════════════════════════════════════════════════════
//   13. EXCEL ENGINE (Multi-File Per Toko + Auto-Detect Header)
// ════════════════════════════════════════════════════════════════

let DATA_BARANG = [];


/**
 * Load Excel per toko dengan format:
 * - Header auto-detect (bisa di baris berapapun)
 * - Kolom fleksibel (support banyak variasi nama)
 * - Format angka Indonesia (25.000 → 25000)
 * 
 * Mapping kolom:
 * - Kode Item → kode barang
 * - Nama Item → nama barang
 * - Jenis → jenis material
 * - Stok → stok fisik
 * - Satuan → satuan (PCS, PACK, DZ, dll)
 * - Harga Price → HARGA ECER (retail 1-5 pcs)
 * - Harga Jual → HARGA AMBIL/GROSIR (6+ pcs)
 * - HPP (optional) → Harga Pokok/Modal
 */
function cacheExcelPath(tokoKode) {
  return path.join(CONFIG.paths.storage, 'cache_excel', `${tokoKode}.json`);
}

function bacaCacheExcel(tokoKode, filePath) {
  try {
    const st = fs.statSync(filePath);
    const cachePath = cacheExcelPath(tokoKode);
    if (!fs.existsSync(cachePath)) return null;
    const c = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (c && c.mtime === st.mtimeMs && c.size === st.size && Array.isArray(c.items)) {
      log.info('EXCEL', `File ${tokoKode}: cache ${c.items.length} item`);
      return c.items;
    }
  } catch(e) { /* cache rusak -> parsing ulang */ }
  return null;
}

function simpanCacheExcel(tokoKode, filePath, items) {
  try {
    const st = fs.statSync(filePath);
    const cachePath = cacheExcelPath(tokoKode);
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    const tmp = cachePath + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify({ mtime: st.mtimeMs, size: st.size, items }));
    try { fs.renameSync(tmp, cachePath); }
    catch(e) { fs.copyFileSync(tmp, cachePath); try { fs.unlinkSync(tmp); } catch(e2) {} }
  } catch(e) { log.warn('EXCEL', `Gagal simpan cache ${tokoKode}: ${e.message}`); }
}

function loadExcelPerToko(tokoKode) {
  const filePath = CONFIG.paths.excelPerToko[tokoKode];
  if (!filePath || !fs.existsSync(filePath)) {
    log.warn('EXCEL', `File ${tokoKode}: tidak ditemukan (${filePath})`);
    return [];
  }

  const cached = bacaCacheExcel(tokoKode, filePath);
  if (cached) return cached;

  // Jalur sinkron (dipakai saat startup / BUILD_EXCEL_CACHE / reload admin).
  // Parsing berat dijalankan lewat worker thread pada loadExcelAsync().
  const hasil = excelParse.parseExcelFile(filePath, tokoKode);
  for (const m of hasil.messages || []) {
    const [lvl, ...rest] = m.split('|');
    const teks = rest.join('|');
    if (lvl === 'ERROR') log.error('EXCEL', teks);
    else if (lvl === 'WARN') log.warn('EXCEL', teks);
    else log.info('EXCEL', teks);
  }
  if (!hasil.ok) return [];
  simpanCacheExcel(tokoKode, filePath, hasil.items);
  return hasil.items;
}

/**
 * Versi NON-BLOCKING dari loadExcelPerToko.
 * xlsx.readFile sinkron memblokir event loop 0,5-5,3 detik per file
 * (terukur 8,4 dtk untuk 5 toko) sehingga poller Telegram macet.
 * Di sini parsing dijalankan di worker thread; cache tetap dipakai lebih dulu.
 * @returns {Promise<Array>}
 */
function loadExcelPerTokoAsync(tokoKode) {
  return new Promise((resolve) => {
    const filePath = CONFIG.paths.excelPerToko[tokoKode];
    if (!filePath || !fs.existsSync(filePath)) {
      log.warn('EXCEL', `File ${tokoKode}: tidak ditemukan (${filePath})`);
      return resolve([]);
    }

    const cached = bacaCacheExcel(tokoKode, filePath);
    if (cached) return resolve(cached);

    let selesai = false;
    let worker = null;
    const finish = (items) => {
      if (selesai) return;
      selesai = true;
      try { if (worker) worker.terminate(); } catch (e) {}
      resolve(items);
    };

    // Jaring pengaman: worker tidak boleh menggantung reload selamanya.
    const timer = setTimeout(() => {
      log.warn('EXCEL', `File ${tokoKode}: worker parse melewati 120 dtk, dilewati`);
      finish([]);
    }, 120000);
    if (timer.unref) timer.unref();

    try {
      const { Worker } = require('worker_threads');
      worker = new Worker(path.join(__dirname, 'excel-worker.js'), {
        workerData: { filePath, tokoKode },
        resourceLimits: { maxOldGenerationSizeMb: 256 },
      });
      worker.once('message', (hasil) => {
        clearTimeout(timer);
        for (const m of (hasil && hasil.messages) || []) {
          const [lvl, ...rest] = m.split('|');
          const teks = rest.join('|');
          if (lvl === 'ERROR') log.error('EXCEL', teks);
          else if (lvl === 'WARN') log.warn('EXCEL', teks);
          else log.info('EXCEL', teks);
        }
        if (hasil && hasil.ok && Array.isArray(hasil.items)) {
          simpanCacheExcel(tokoKode, filePath, hasil.items);
          finish(hasil.items);
        } else {
          finish([]);
        }
      });
      worker.once('error', (e) => {
        clearTimeout(timer);
        log.error('EXCEL', `Worker ${tokoKode} error: ${e.message}`);
        finish([]);
      });
      worker.once('exit', (code) => {
        if (!selesai && code !== 0) {
          clearTimeout(timer);
          log.warn('EXCEL', `Worker ${tokoKode} keluar kode ${code}`);
          finish([]);
        }
      });
    } catch (e) {
      clearTimeout(timer);
      log.error('EXCEL', `Gagal start worker ${tokoKode}: ${e.message}`);
      finish([]);
    }
  });
}

/**
 * Load semua toko dan gabung jadi 1 array.
 * Barang dengan kode SAMA di multi-toko akan di-merge menjadi 1 entry
 * dengan harga per toko masing-masing.
 */
function loadExcel({ syncIpos = true } = {}) {
  const perTokoItems = {};
  const totalPerToko = {};
  
  // Load setiap toko
  Object.keys(CONFIG.paths.excelPerToko).forEach(tokoKode => {
    const items = loadExcelPerToko(tokoKode);
    perTokoItems[tokoKode] = items;
    totalPerToko[tokoKode] = items.length;
  });
  
  // Merge: barang dengan kode SAMA di multi-toko → 1 entry
  const mergedMap = new Map();
  
  Object.entries(perTokoItems).forEach(([tokoKode, items]) => {
    items.forEach(item => {
      const key = item.kode;
      
      if (!mergedMap.has(key)) {
        // Baru
        mergedMap.set(key, {
          kode: item.kode,
          nama: item.nama,
          jenis: item.jenis,
          merek: item.merek,
          satuan: item.satuan,
          satuanPerToko: { [tokoKode]: item.satuan },
          namaPerToko: { [tokoKode]: item.nama },
          tokoList: [tokoKode],
          lastUpdated: '',
          lastUpdatedPerToko: {},
          harga: {
            nk: { ecer: 0, ambil: 0, stok: 0, hpp: 0 },
            tdm: { ecer: 0, ambil: 0, stok: 0, hpp: 0 },
            oesapa: { ecer: 0, ambil: 0, stok: 0, hpp: 0 },
            kefa: { ecer: 0, ambil: 0, stok: 0, hpp: 0 },
            cp: { ecer: 0, ambil: 0, stok: 0, hpp: 0 },
          },
        });
      }
      
      const existing = mergedMap.get(key);
      // lastUpdated akan diisi oleh syncLastUpdatedFromGitHub() setelahnya
      // Set harga & stok untuk toko ini
      existing.harga[tokoKode] = {
        ecer: item.ecer,
        ambil: item.ambil,
        stok: item.stok,
        hpp: item.hpp || 0,
      };
      // Simpan satuan & nama spesifik per toko
      existing.satuanPerToko[tokoKode] = item.satuan;
      existing.namaPerToko[tokoKode] = item.nama;
      if (!existing.tokoList.includes(tokoKode)) existing.tokoList.push(tokoKode);
    });
  });
  
  DATA_BARANG = Array.from(mergedMap.values());
  
  // Reset cache Homebase DB index kalau ada
  if (typeof resetDBIndex === 'function') {
    try { resetDBIndex(); } catch(e) {}
  }
  
  // Log ringkasan
  console.log('═'.repeat(60));
  console.log(`📦 EXCEL LOADED (per toko):`);
  Object.entries(totalPerToko).forEach(([tk, count]) => {
    const status = count > 0 ? '✅' : '⚠️';
    console.log(`   ${status} ${NAMA_TOKO[tk] || tk}: ${count} item`);
  });
  console.log(`📦 TOTAL UNIQUE BARANG: ${DATA_BARANG.length}`);
  console.log('═'.repeat(60));
  
  if (syncIpos) {
    // iPos segera timpa nama/harga/stok; panggilan langsung tetap non-blocking.
    iposBridge.syncStok(DATA_BARANG, { verbose: false })
      .catch((e) => console.warn('⚠️ [iPos] sync setelah loadExcel gagal:', e.message));
    if (iposNk) {
      iposNk.syncStok(DATA_BARANG, { verbose: false })
        .catch((e) => console.warn('⚠️ [iPos NK] sync setelah loadExcel gagal:', e.message));
    }
    if (iposKefa) {
      iposKefa.syncStok(DATA_BARANG, { verbose: false })
        .catch((e) => console.warn('⚠️ [iPos KEFA] sync setelah loadExcel gagal:', e.message));
    }
  }

  return DATA_BARANG.length > 0;
}

/**
 * Versi NON-BLOCKING dari loadExcel().
 * Parsing tiap toko berjalan di worker thread, satu per satu (bukan serentak)
 * agar RAM host yang kecil tidak ditekan. Dipakai oleh /reload, tombol admin,
 * dan reload setelah upload harga — jalur yang dulu memblokir event loop
 * sampai 8 detik sehingga bot berhenti menjawab Telegram.
 */
async function loadExcelAsync({ syncIpos = true } = {}) {
  const perTokoItems = {};
  const totalPerToko = {};
  const daftarToko = Object.keys(CONFIG.paths.excelPerToko);

  for (const tokoKode of daftarToko) {
    // Berurutan: hindari 5 worker + 5 xlsx parse sekaligus di host 3,8 GB.
    const items = await loadExcelPerTokoAsync(tokoKode);
    perTokoItems[tokoKode] = items;
    totalPerToko[tokoKode] = items.length;
    await new Promise((r) => { const t = setTimeout(r, 50); if (t.unref) t.unref(); });
  }

  const mergedMap = new Map();
  Object.entries(perTokoItems).forEach(([tokoKode, items]) => {
    items.forEach((item) => {
      const key = item.kode;
      if (!mergedMap.has(key)) {
        mergedMap.set(key, {
          kode: item.kode,
          nama: item.nama,
          jenis: item.jenis,
          merek: item.merek,
          satuan: item.satuan,
          satuanPerToko: { [tokoKode]: item.satuan },
          namaPerToko: { [tokoKode]: item.nama },
          tokoList: [tokoKode],
          lastUpdated: '',
          lastUpdatedPerToko: {},
          harga: {
            nk: { ecer: 0, ambil: 0, stok: 0, hpp: 0 },
            tdm: { ecer: 0, ambil: 0, stok: 0, hpp: 0 },
            oesapa: { ecer: 0, ambil: 0, stok: 0, hpp: 0 },
            kefa: { ecer: 0, ambil: 0, stok: 0, hpp: 0 },
            cp: { ecer: 0, ambil: 0, stok: 0, hpp: 0 },
          },
        });
      }
      const existing = mergedMap.get(key);
      existing.harga[tokoKode] = {
        ecer: item.ecer,
        ambil: item.ambil,
        stok: item.stok,
        hpp: item.hpp || 0,
      };
      existing.satuanPerToko[tokoKode] = item.satuan;
      existing.namaPerToko[tokoKode] = item.nama;
      if (!existing.tokoList.includes(tokoKode)) existing.tokoList.push(tokoKode);
    });
  });

  // Jangan timpa data lama dengan hasil kosong (mis. semua worker gagal):
  // lebih baik tetap pakai data sebelumnya daripada bot "kehilangan" barang.
  const adaData = mergedMap.size > 0;
  if (adaData) {
    DATA_BARANG = Array.from(mergedMap.values());
    if (typeof resetDBIndex === 'function') {
      try { resetDBIndex(); } catch (e) {}
    }
  } else {
    log.warn('EXCEL', 'loadExcelAsync: semua sumber kosong, data lama dipertahankan');
  }

  const ringkas = daftarToko.map((tk) => `${NAMA_TOKO[tk] || tk}:${totalPerToko[tk]}`).join(', ');
  log.info('EXCEL', `Reload async selesai (${ringkas}) total ${DATA_BARANG.length} barang`);

  if (syncIpos) {
    iposBridge.syncStok(DATA_BARANG, { verbose: false })
      .catch((e) => console.warn('⚠️ [iPos] sync setelah loadExcelAsync gagal:', e.message));
    if (iposNk) {
      iposNk.syncStok(DATA_BARANG, { verbose: false })
        .catch((e) => console.warn('⚠️ [iPos NK] sync setelah loadExcelAsync gagal:', e.message));
    }
    if (iposKefa) {
      iposKefa.syncStok(DATA_BARANG, { verbose: false })
        .catch((e) => console.warn('⚠️ [iPos KEFA] sync setelah loadExcelAsync gagal:', e.message));
    }
  }

  return DATA_BARANG.length > 0;
}
async function syncLastUpdatedFromGitHub() {
  if (!isGitHubEnabled || !githubClient) {
    console.log('⚠️ [LASTUPDATED] Skip: GitHub tidak aktif atau client belum ready');
    return;
  }
  
  console.log('🔄 [LASTUPDATED] Sync tanggal update dari GitHub...');
  
  // 1. Ambil tanggal commit terakhir per file toko (path filter = benar per file)
  const tokoDate = {}; // tokoKode -> { date: Date, tanggal: 'DD/MM/YYYY' }
  for (const tokoKode of Object.keys(CONFIG.paths.excelPerToko)) {
    const fileName = `${tokoKode}.xlsx`;
    const filePath = `harga_toko/${fileName}`;
    try {
      const response = await githubClient.repos.listCommits({
        owner: GITHUB_CONFIG.owner,
        repo: GITHUB_CONFIG.repo,
        path: filePath,
        ref: GITHUB_CONFIG.branch,
        per_page: 1
      });
      if (response.data && response.data.length > 0) {
        const d = new Date(response.data[0].commit.author.date);
        tokoDate[tokoKode] = {
          date: d,
          tanggal: `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`,
        };
        console.log(`   📅 ${NAMA_TOKO[tokoKode]}: ${tokoDate[tokoKode].tanggal}`);
      } else {
        console.log(`   ⚠️ ${NAMA_TOKO[tokoKode]}: Tidak ada commit ditemukan`);
      }
    } catch(e) {
      console.log(`   ❌ ${NAMA_TOKO[tokoKode]}: ${e.message}`);
    }
    // Jeda 200ms biar tidak rate-limit
    await new Promise(r => setTimeout(r, 200));
  }
  
  // 2. Set lastUpdated per item berdasarkan toko ASAL (item.tokoList),
  //    pakai perbandingan Date beneran (bukan string).
  DATA_BARANG.forEach(item => {
    const tokos = (item.tokoList && item.tokoList.length) ? item.tokoList : [];
    let latest = null;
    tokos.forEach(tk => {
      const td = tokoDate[tk];
      if (td && (!latest || td.date.getTime() > latest.date.getTime())) {
        latest = td;
      }
    });
    item.lastUpdated = latest ? latest.tanggal : '';
    item.lastUpdatedPerToko = {};
    (item.tokoList || []).forEach(tk => {
      if (tokoDate[tk]) item.lastUpdatedPerToko[tk] = tokoDate[tk].tanggal;
    });
  });
  
  const updatedCount = DATA_BARANG.filter(d => d.lastUpdated).length;
  console.log(`✅ [LASTUPDATED] ${updatedCount}/${DATA_BARANG.length} barang punya tanggal update`);
}

// Mode khusus untuk membangun cache Excel tanpa menyalakan bot/web server.
// Dipakai setelah perubahan kode agar startup berikutnya tidak menunggu 3 menit.
if (process.env.BUILD_EXCEL_CACHE === '1') {
  loadExcel({ syncIpos: false });
  console.log('EXCEL_CACHE_BUILT');
  process.exit(0);
}

// Load saat startup; mulaiAutoSync memulai satu sync iPos per cabang.
loadExcel({ syncIpos: false });
syncLastUpdatedFromGitHub();
// [SYNC-XLSX] tarik xlsx terbaru dari GitHub → lokal (biar selalu sama), reload bila berubah
syncExcelFromGitHub(true);
setInterval(() => syncExcelFromGitHub(false), SYNC_XLSX_INTERVAL_MENIT * 60 * 1000);

// [IPOS] nama + harga (ecer=L1, ambil=L2) + stok realtime dari iPos 5.0 (i5_CP2026).
// SSE: perubahan diterapkan ≤ ~1 dtk. Sync penuh tiap IPOS_SYNC_MS = jaring pengaman.
// Kalau API mati, bot tetap jalan pakai data Excel terakhir.
// IPOS_SYNC_MS default 60 dtk: SSE jalur utama; full sync hanya jaring pengaman.
iposBridge.mulaiAutoSync(() => DATA_BARANG, Number(process.env.IPOS_SYNC_MS || 300000), 0);

// [IPOS-NK] idem untuk Nasional Kitchen (iPos 5.0 i5_INPRES2025, API di mesin NK).
// Jalan hanya kalau IPOS_NK_URL diisi di .env — kalau kosong, bot persis seperti sebelumnya.
if (iposNk) {
  iposNk.mulaiAutoSync(() => DATA_BARANG, Number(process.env.IPOS_SYNC_MS || 300000), 20000);
}

// [IPOS-KEFA] idem untuk Perabot Mamaku Kefamenanu (API di mesin KEFA).
// Jalan hanya kalau IPOS_KEFA_URL diisi di .env — kalau kosong, fitur KEFA mati.
if (iposKefa) {
  iposKefa.mulaiAutoSync(() => DATA_BARANG, Number(process.env.IPOS_SYNC_MS || 300000), 40000);
}

// PENJAGA-BACKUP PER TOKO (tiap 30 dtk): tiap API berdiri sendiri
// (URL/KEY/DB beda, bisa mati duluan/terpisah). Untuk tiap toko yang
// ONLINE: refresh backup laporan hari ini (kasir + merek + marketplace)
// + snapshot harga dari DATA_BARANG. Saat fetch GAGAL: tandai toko OFFLINE
// (independen per toko) dan JANGAN timpa backup — backup terakhir tetap
// yang paling fresh (±1 menit sebelum mati).
// Data fresh TIDAK PERNAH ditimpa backup: timer ini hanya MENULIS saat
// sukses, tampilan backup hanya DIBACA saat fetch gagal di handler laporan.
const STATUS_TOKO = { cp: { online: null }, nk: { online: null }, kefa: { online: null } };
async function jagaBackupSatuToko(tk, bridge, hanyaKasir) {
  if (!bridge || !bridge.ambilLaporanKasir) return;
  const st = STATUS_TOKO[tk] || (STATUS_TOKO[tk] = {});
  try {
    const ymd = ymdLokal(0);
    // panggil TANPA fresh agar ringan (pakai cache API 1 dtk); tetap data
    // terbaru karena SSE clear cache tiap ada nota baru.
    const r = await bridge.ambilLaporanKasir(ymd, ymd, { ...(hanyaKasir ? { hanyaKasir: true } : {}) });
    if (r && r.siap) {
      simpanBackupLaporan(tk, 'kasir', ymd, r);
      if (!st.online) log.info('BACKUP-JAGA', `${tk}: kembali ONLINE — backup dilanjutkan`);
      st.online = true; st.terakhirOk = Date.now(); st.err = null;
      WAKTU_SUKSES_IPOS[tk] = Date.now();
    }
    // Backup merek & marketplace untuk SEMUA toko, bukan hanya CP.
    // Dulu dibatasi `tk === 'cp'`, sehingga saat API NK/KEFA mati, laporan
    // merek/marketplace mereka TIDAK punya salinan lokal dan user hanya
    // mendapat pesan gagal — padahal laporan kasir mereka sudah dibackup.
    // Bridge tiap toko memang menyediakan kedua endpoint ini (terbukti:
    // ketiga toko membalas siap=true untuk merek & marketplace).
    if (bridge.ambilLaporanMerek && bridge.ambilLaporanMarketplace) {
      try {
        const m = await bridge.ambilLaporanMerek(ymd, ymd);
        if (m && m.siap) simpanBackupLaporan(tk, 'merek', `${ymd}_${ymd}`, m);
      } catch (e) { /* next cycle */ }
      try {
        const mp = await bridge.ambilLaporanMarketplace(ymd, ymd);
        if (mp && mp.siap) simpanBackupLaporan(tk, 'marketplace', `${ymd}_${ymd}`, mp);
      } catch (e) { /* next cycle */ }
    }
    // snapshot harga dari DATA_BARANG (sudah realtime via sync/SSE)
    try {
      const potret = [];
      for (const d of DATA_BARANG) {
        const h = d.harga && d.harga[tk];
        if (!h) continue;
        potret.push({ kode: d.kode, nama: d.nama, satuan: d.satuan, ecer: h.ecer, ambil: h.ambil, stok: h.stok });
      }
      if (potret.length) simpanBackupHarga(tk, potret);
    } catch (e) { /* abaikan */ }
  } catch (e) {
    // GAGAL = API atau DB toko ini mati → tandai offline, backup DISENTUH.
    if (st.online !== false) log.warn('BACKUP-JAGA', `${tk}: OFFLINE (${String(e.message || e).slice(0, 80)}) — backup terakhir dipertahankan`);
    st.online = false; st.terakhirGagal = Date.now(); st.err = String(e.message || e).slice(0, 120);
  }
}
async function jagaBackupSemuaToko() {
  // Tiap toko API-nya BERDIRI SENDIRI (host/DB berbeda). Dulu dijalankan
  // berurutan, sehingga satu host yang mati (connect timeout puluhan detik)
  // ikut menahan toko lain dan membuat NK/KEFA tampak offline juga. Sekarang
  // paralel: yang sehat tidak pernah menunggu yang mati.
  const tugas = [
    jagaBackupSatuToko('cp', iposBridge, false),
    iposNk ? jagaBackupSatuToko('nk', iposNk, true) : null,
    iposKefa ? jagaBackupSatuToko('kefa', iposKefa, true) : null,
  ].filter(Boolean);
  await Promise.allSettled(tugas);
}
// jalan berurutan per toko (hindari 3 fetch berat bersamaan); unref agar
// tidak menahan proses saat shutdown.
// SKEMA-BACKUP-30DTK: laporan kecil (28KB) aman di-fetch tiap 30 dtk;
// snapshot harga diambil dari DATA_BARANG memori (sudah realtime via
// SSE+sync) agar tidak membebani API/DB dengan katalog 11rb item.
// Alur baca: request → cek STATUS_TOKO (hasil penjaga ini) → online =
// fetch API realtime; offline = langsung file backup lokal + header stempel.
setTimeout(() => { jagaBackupSemuaToko(); }, 15000); // seed pertama 15 dtk setelah start
const __timerJagaBackup = setInterval(() => { jagaBackupSemuaToko(); }, 30 * 1000);
if (__timerJagaBackup.unref) __timerJagaBackup.unref();
if (typeof global !== 'undefined') global.__jagaBackupTimer = true;

// ════════════════════════════════════════════════════════════════
//   PEMBERITAHUAN TOKO OFFLINE (anti "data basi diam-diam")
// ════════════════════════════════════════════════════════════════
// Dulu toko bisa OFFLINE berjam-jam tanpa ada yang tahu: /ipos hanya
// menampilkan angka "update: 25320 dtk lalu" kalau kebetulan dibuka. Sekarang
// admin diberi tahu saat toko turun dan saat pulih, dengan jeda minimum agar
// tidak spam. Ini bukan perbaikan jaringan — ini supaya kondisi jaringan yang
// bermasalah langsung terlihat, bukan tersembunyi.
const NAMA_TOKO_TAMPIL = { cp: 'CP', nk: 'NK', kefa: 'KEFA' };
const __offlineSejak = { cp: 0, nk: 0, kefa: 0 };
const __terakhirNotif = { cp: 0, nk: 0, kefa: 0 };
const NOTIF_JEDA_MS = 30 * 60 * 1000;      // ingatkan ulang maks 1x/30 mnt
const NOTIF_MULAI_MS = 5 * 60 * 1000;      // baru lapor setelah offline 5 mnt
// Pesan dinamis disisipkan ke Markdown. Karakter '_' '*' '[' '`' di dalamnya
// membuat Telegram menolak dengan "can't parse entities", sehingga peringatan
// penting justru TIDAK terkirim. Contoh nyata: "UND_ERR_CONNECT_TIMEOUT".
// Karena itu teks dinamis di-escape, dan pengiriman memakai fallback teks
// polos bila Markdown tetap ditolak.
const __escMd = (s) => String(s == null ? '' : s).replace(/[_*[\]`]/g, (m) => '\\' + m);
// `__semuaMatiDilaporkan` menahan peringatan gabungan agar hanya dikirim sekali
// per insiden. Tanpa penahan ini, tiap siklus 60 detik akan mengirim ulang.
let __semuaMatiDilaporkan = false;
const __kirimAman = async (chatId, teksMarkdown, teksPolos) => {
  // Hasil pengiriman WAJIB dicatat. Sebelum ini tidak ada jejak sama sekali,
  // sehingga mustahil membedakan "admin sudah diberi tahu" dari "peringatan
  // gagal terkirim" — dan pada 20/11/2026 ketiga toko gelap 79 menit tanpa
  // bukti apakah admin pernah menerima peringatan.
  try {
    const r = await kirim(chatId, teksMarkdown, { parse_mode: 'Markdown' });
    if (r) { log.info('NOTIF', 'peringatan terkirim ke admin (Markdown)'); return r; }
  } catch (e) { /* jatuh ke teks polos */ }
  try {
    const r = await kirim(chatId, teksPolos, {});
    if (r) { log.warn('NOTIF', 'peringatan terkirim sebagai teks polos — Markdown ditolak Telegram'); return r; }
    log.warn('NOTIF', 'peringatan GAGAL: Telegram mengembalikan hasil kosong');
    return null;
  } catch (e) {
    log.error('NOTIF', 'peringatan GAGAL terkirim: ' + (e && e.message ? e.message : String(e)));
    return null;
  }
};
setInterval(() => {
  try {
    const adminId = CONFIG.adminId;
    if (!adminId) return;
    const peta = { cp: iposBridge, nk: iposNk, kefa: iposKefa };
    const sekarang = Date.now();
    for (const [tk, bridge] of Object.entries(peta)) {
      if (!bridge || !bridge.status) continue;
      let st = null;
      try { st = bridge.status(); } catch (e) { continue; }
      if (!st) continue;

      if (!st.online) {
        if (!__offlineSejak[tk]) __offlineSejak[tk] = sekarang;
        const lama = sekarang - __offlineSejak[tk];
        if (lama >= NOTIF_MULAI_MS && sekarang - __terakhirNotif[tk] >= NOTIF_JEDA_MS) {
          __terakhirNotif[tk] = sekarang;
          const menit = Math.round(lama / 60000);
          const nama = NAMA_TOKO_TAMPIL[tk] || tk;
          const sebabMentah = st.lastError ? String(st.lastError).slice(0, 200) : '';
          const sebab = sebabMentah ? `\nPenyebab: ${__escMd(sebabMentah)}` : '';
          const polos =
            `iPos ${nama} OFFLINE ${menit} menit\n` +
            `Data ${nama} TIDAK ter-update dan bot memakai backup terakhir.` +
            (sebabMentah ? `\nPenyebab: ${sebabMentah}` : '') +
            `\n\nCek jaringan/host ${st.url || ''}.`;
          __kirimAman(adminId,
            `⚠️ *iPos ${nama} OFFLINE ${menit} menit*\n` +
            `Data ${nama} TIDAK ter-update dan bot memakai backup terakhir.` +
            sebab +
            `\n\nCek jaringan/host ${__escMd(st.url || '')}.`,
            polos);
        }
      } else if (__offlineSejak[tk]) {
        const lama = sekarang - __offlineSejak[tk];
        __offlineSejak[tk] = 0;
        __terakhirNotif[tk] = 0;
        const nama = NAMA_TOKO_TAMPIL[tk] || tk;
        const menit = Math.round(lama / 60000);
        __kirimAman(adminId,
          `✅ *iPos ${nama} ONLINE lagi* setelah ${menit} menit.\n` +
          `Data kembali ter-update otomatis.`,
          `iPos ${nama} ONLINE lagi setelah ${menit} menit.\nData kembali ter-update otomatis.`);
      }
    }

    // ── Deteksi "KETIGA toko mati BERSAMAAN" ────────────────────────────
    // Pada 20/11/2026 ketiga toko gelap 79 menit karena SATU PC crash lalu
    // tidak ada yang login. Tiga peringatan terpisah menyembunyikan fakta
    // bahwa penyebabnya satu: pengirim data di PC, bukan tiga API toko.
    // Peringatan gabungan ini menyebut kemungkinan penyebabnya langsung,
    // supaya admin tidak mengejar tiga masalah yang sebenarnya satu.
    const jumlahMati = Object.keys(peta).filter((tk) => {
      const b = peta[tk];
      if (!b || !b.status) return false;
      try {
        const s = b.status();
        return !!(s && !s.online);
      } catch (_) { return false; }
    });
    if (jumlahMati.length === 3) {
      if (!__semuaMatiDilaporkan) {
        __semuaMatiDilaporkan = true;
        log.warn('NOTIF', 'KETIGA toko OFFLINE bersamaan: cp, nk, kefa');
        __kirimAman(adminId,
          `🚨 *KETIGA TOKO OFFLINE BERSAMAAN*\n` +
          `CP, NK, dan KEFA semuanya berhenti mengirim data.\n\n` +
          `Tiga API yang mati serentak itu hampir mustahil. Penyebab yang paling ` +
          `mungkin: *komputer pengirim data (BCODE-KEFA) mati, atau tidak ada yang ` +
          `login setelah PC menyala* — agen hanya hidup kalau ada yang login.\n\n` +
          `Periksa PC pengirim, bukan ketiga toko.`,
          `KETIGA TOKO OFFLINE BERSAMAAN\n` +
          `CP, NK, dan KEFA semuanya berhenti mengirim data.\n\n` +
          `Tiga API yang mati serentak itu hampir mustahil. Penyebab paling mungkin: ` +
          `komputer pengirim data (BCODE-KEFA) mati, atau tidak ada yang login setelah ` +
          `PC menyala - agen hanya hidup kalau ada yang login.\n\n` +
          `Periksa PC pengirim, bukan ketiga toko.`);
      }
    } else {
      // Begitu ada toko yang pulih, izinkan peringatan gabungan terkirim lagi
      // pada insiden berikutnya. Tidak akan spam karena syaratnya harus
      // KETIGA toko mati lagi.
      __semuaMatiDilaporkan = false;
    }
  } catch (e) { /* jangan ganggu loop utama */ }
}, 60 * 1000);

// BACKUP-HARGA OTOMATIS: tiap 10 menit, untuk tiap toko yang API-nya ONLINE,
// simpan snapshot harga+stok dari DATA_BARANG (maks 1 file per toko).
// Hanya jalan saat online → TIDAK PERNAH menimpa backup dengan data basi.
// Data dipakai headerBackup saat API/DB toko mati.
setInterval(() => {
  try {
    const peta = { cp: iposBridge, nk: iposNk, kefa: iposKefa };
    for (const [tk, bridge] of Object.entries(peta)) {
      if (!bridge || !bridge.status) continue;
      let st = null;
      try { st = bridge.status(); } catch (e) { continue; }
      if (!st || !st.online) continue; // offline → JANGAN timpa backup
      WAKTU_SUKSES_IPOS[tk] = Date.now();
      const potret = [];
      for (const d of DATA_BARANG) {
        const h = d.harga && d.harga[tk];
        if (!h) continue;
        potret.push({ kode: d.kode, nama: d.nama, satuan: d.satuan, ecer: h.ecer, ambil: h.ambil, stok: h.stok });
      }
      if (potret.length) simpanBackupHarga(tk, potret);
    }
  } catch (e) { /* jangan ganggu loop utama */ }
}, 10 * 60 * 1000);
if (typeof global !== 'undefined') global.__backupHargaTimer = true;

// ════════════════════════════════════════════════════════════════
//   14. SEARCH ENGINE
// ════════════════════════════════════════════════════════════════

// ── [MESIN MATCHING] START (diextrak test_cari.js) ──
function levenshtein(a, b) {
  if (a.length > 50) a = a.substring(0, 50);
  if (b.length > 50) b = b.substring(0, 50);
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const matrix = [];
  for (let i = 0; i <= b.length; i++) matrix[i] = [i];
  for (let j = 0; j <= a.length; j++) matrix[0][j] = j;
  for (let i = 1; i <= b.length; i++)
    for (let j = 1; j <= a.length; j++) {
      matrix[i][j] = b[i-1] === a[j-1]
        ? matrix[i-1][j-1]
        : Math.min(matrix[i-1][j-1]+1, matrix[i][j-1]+1, matrix[i-1][j]+1);
    }
  return matrix[b.length][a.length];
}

function bersihkanTeks(str) {
  return String(str).toUpperCase().replace(/[^A-Z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

// Versi padat: buang SEMUA spasi & tanda baca ("wajan-32" → "WAJAN32")
function padatkan(str) {
  return String(str).toUpperCase().replace(/[^A-Z0-9]/g, '');
}

// Tanda khusus yang diketik user: - , . ( ) / dll (selain huruf/angka/spasi)
function ekstrakTandaKhusus(str) {
  return String(str).toUpperCase().replace(/[A-Z0-9\s]/g, '');
}

// Angka saja: "1.8L" → ["1","8"]; "EAGLE 20" → ["20"]
function ekstrakAngkaSaja(str) {
  return String(str).match(/\d+/g) || [];
}

// Mirip typo: exact/prefix/Levenshtein longgar + toleran huruf tertukar posisi ("guadng" = "gudang")
function miripTypo(w, t) {
  if (w === t || t.startsWith(w) || w.startsWith(t)) return true;
  const maxJ = w.length <= 4 ? 1 : (w.length <= 6 ? 2 : (w.length <= 8 ? 3 : 4));
  if (levenshtein(w, t) <= maxJ) return true;
  for (let i = 0; i < w.length - 1; i++) {
    const v = w.slice(0, i) + w[i + 1] + w[i] + w.slice(i + 2);
    if (v === t) return true;
  }
  return false;
}

// Deteksi jenis (toko/fisik/gudang) + qty TAHAN TYPO & tanda baca.
// "toko 15", "tko 15", "toko15", "Toko: 15 pcs", "gudng 20", "guadng 20" → { jenis, qty }
function parseInputJenisQty(text) {
  const raw = String(text || '').toLowerCase();
  const angka = raw.match(/\d+/g);
  if (!angka) return null;
  const qty = parseInt(angka[angka.length - 1], 10);
  if (!Number.isFinite(qty)) return null;

  const kata = raw.replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(Boolean);
  // Kandidat: kata tunggal + gabungan 2 kata berdekatan ("gu dang" → "gudang")
  const kandidat = [...kata];
  for (let i = 0; i < kata.length - 1; i++) kandidat.push(kata[i] + kata[i + 1]);
  const TARGET = {
    fisik: ['toko', 'fisik', 'tokoan', 'store', 'tko', 'tkoh'],
    gudang: ['gudang', 'gdg', 'gdng', 'warehouse', 'gudg', 'gdug', 'gudag'],
  };
  for (const w of kandidat) {
    if (w.length < 3) continue;
    for (const [jenis, daftar] of Object.entries(TARGET)) {
      for (const t of daftar) {
        if (miripTypo(w, t)) return { jenis, qty };
      }
    }
  }
  return null;
}

function bersihkanKeywordDariToko(pesan) {
  if (!pesan) return '';
  let cleaned = pesan;
  const pattern = /\s+di\s+([a-z\s]+?)\s*$/i;
  const match = cleaned.match(pattern);
  if (match) {
    const calon = match[1].toLowerCase().trim();
    let isToko = false;
    for (const t of TOKO_LIST) {
      if (t.kode === calon || t.alias.includes(calon) || calon === t.nama.toLowerCase()) {
        isToko = true; break;
      }
    }
    if (isToko) cleaned = cleaned.replace(pattern, '').trim();
  }
  cleaned = cleaned.replace(/\b(untuk|cek|cari|harga|stok|bandingkan|tolong|saya|mau|ada|gak)\b/gi, ' ');
  return cleaned.trim().replace(/\s+/g, ' ');
}

function cariBarang(keyword) {
  if (!keyword || typeof keyword !== 'string') return { hasil: [], saran: [], tipeHasil: 'kosong' };

  const qOri = keyword.trim().toUpperCase();
  if (!qOri) return { hasil: [], saran: [], tipeHasil: 'kosong' };

  const byKode = DATA_BARANG.filter(d => d.kode === qOri);
  if (byKode.length > 0) return { hasil: byKode, saran: [], tipeHasil: 'exact', totalDitemukan: byKode.length };

  const qNorm = bersihkanTeks(qOri);
  const qPadat = padatkan(qOri);
  const qTanda = ekstrakTandaKhusus(qOri);
  const qAngka = ekstrakAngkaSaja(qOri);
  const words = qNorm.split(/\s+/).filter(Boolean);
  if (!words.length && !qPadat) return { hasil: [], saran: [], tipeHasil: 'kosong' };

  // 2. Semua kata cocok (tanda baca user jadi pemisah → spasi)
  const fullMatch = DATA_BARANG.filter(item => {
    const fullText = bersihkanTeks(`${item.nama} ${item.kode} ${item.merek || ''} ${item.jenis || ''}`);
    return words.length > 0 && words.every(w => {
      if (w.length <= 2) return new RegExp(`(^|\\s)${w}(\\s|$)`).test(fullText);
      return fullText.includes(w);
    });
  });

  if (fullMatch.length > 0) {
    fullMatch.sort((a, b) => {
      const aWords = a.nama.split(/\s+/).length;
      const bWords = b.nama.split(/\s+/).length;
      if (Math.abs(aWords - bWords) > 2) return aWords - bWords;
      return a.nama.localeCompare(b.nama);
    });
    return { hasil: fullMatch.slice(0, CONFIG.maxHasilCari), saran: [], tipeHasil: 'exact', totalDitemukan: fullMatch.length };
  }

  // 3. Skor fuzzy: huruf per kata + spasi + tanda khusus + angka + bentuk padat
  const minMatch = Math.max(1, Math.floor(words.length * 0.6));
  const scored = [];

  DATA_BARANG.forEach(item => {
    const nama = item.nama.toUpperCase();
    const kode = item.kode.toUpperCase();
    const merek = (item.merek || '').toUpperCase();
    const jenis = (item.jenis || '').toUpperCase();
    const namaNorm = bersihkanTeks(nama);
    const namaWords = namaNorm.split(/\s+/).filter(Boolean);
    const namaPadat = padatkan(nama);
    const itemPadat = padatkan(`${nama} ${kode} ${merek} ${jenis}`);
    const itemTanda = ekstrakTandaKhusus(`${nama} ${merek}`);

    let score = 0;
    let matchCount = 0;

    // 3a. tanda khusus (, . - ( ) /) cocok → poin tambah
    if (qTanda) {
      if (itemTanda === qTanda) score += 12;
      else if (itemTanda && (itemTanda.includes(qTanda) || qTanda.includes(itemTanda))) score += 8;
    }

    // 3b. bentuk padat tanpa spasi/tanda: "wajan32" → "WAJAN 32"
    if (qPadat.length >= 3) {
      if (namaPadat === qPadat) score += 40;
      else if (namaPadat.includes(qPadat)) score += 22;
      else if (namaPadat.length >= 4 && qPadat.includes(namaPadat)) score += 14;
      else if (itemPadat.includes(qPadat)) score += 16;
    }

    // 3c. per kata: huruf kombinasi apa pun, spasi, typo ringan
    words.forEach(w => {
      const wPadat = padatkan(w);
      let best = 0;
      if (w.length <= 2) {
        if (namaWords.includes(w)) best = 12;
        else if (namaWords.some(nw => nw.startsWith(w))) best = 8;
      } else if (namaWords.includes(w)) {
        best = 18;
      } else if (namaWords.some(nw => nw.startsWith(w) || (nw.length >= 4 && w.startsWith(nw)))) {
        best = 14;
      } else if (nama.includes(w)) {
        best = 16;
      } else if (kode.includes(w)) {
        best = 20;
      } else if (merek.includes(w)) {
        best = 10;
      } else if (jenis.includes(w)) {
        best = 6;
      } else if (wPadat.length >= 3 && namaPadat.includes(wPadat)) {
        best = 14;
      } else {
        let bestDist = 99;
        namaWords.forEach(nw => {
          const maxJ = w.length <= 4 ? 1 : 2;
          const d = levenshtein(w, nw);
          if (d <= maxJ && d < bestDist) bestDist = d;
        });
        if (bestDist < 99) best = 8 - bestDist * 2;
      }
      if (best > 0) { score += best; matchCount++; }
    });

    // 3d. angka ikut memperkuat
    if (qAngka.length) {
      const itemAngka = ekstrakAngkaSaja(`${nama} ${kode} ${merek}`);
      const cocok = qAngka.filter(a => itemAngka.includes(a)).length;
      score += cocok * 6;
      if (cocok === qAngka.length && matchCount > 0) score += 6;
    }

    if (matchCount >= minMatch || score >= 30) {
      if (words.length > 0 && matchCount === words.length) score += 50;
      scored.push({ item, score, matchCount });
    }
  });

  if (scored.length > 0) {
    scored.sort((a, b) => {
      if (b.matchCount !== a.matchCount) return b.matchCount - a.matchCount;
      return b.score - a.score;
    });
    return {
      hasil: scored.slice(0, CONFIG.maxHasilCari).map(s => s.item),
      saran: [],
      tipeHasil: (words.length > 0 && scored[0].matchCount === words.length) ? 'exact' : 'fuzzy',
      totalDitemukan: scored.length,
    };
  }

  // 4. Saran terakhir: potongan huruf apa pun (spasi/tanda diabaikan)
  const saranScored = [];
  DATA_BARANG.forEach(item => {
    const fullText = `${item.nama} ${item.kode} ${item.merek || ''} ${item.jenis || ''}`.toUpperCase();
    const fullPadat = padatkan(fullText);
    let matchCount = 0;
    words.forEach(w => {
      const wPadat = padatkan(w);
      if ((w.length >= 2 && fullText.includes(w)) || (wPadat.length >= 3 && fullPadat.includes(wPadat))) matchCount++;
    });
    if (matchCount > 0) saranScored.push({ item, matchCount });
  });

  if (saranScored.length > 0) {
    saranScored.sort((a, b) => b.matchCount - a.matchCount);
    return { hasil: [], saran: saranScored.slice(0, 5).map(s => s.item), tipeHasil: 'saran' };
  }

  return { hasil: [], saran: [], tipeHasil: 'kosong' };
}
// ── [MESIN MATCHING] END ──

function cariBarangPrioritas(kw) {
  const q = kw.trim().toUpperCase();
  const byKode = DATA_BARANG.filter(d => d.kode === q);
  if (byKode.length) return { hasil: byKode, exact: true };
  const byNama = DATA_BARANG.filter(d => d.nama === q || d.nama.includes(q));
  if (byNama.length) return { hasil: byNama, exact: true };
  const words = q.split(/\s+/);
  const semuaKata = DATA_BARANG.filter(d =>
    words.every(w => d.nama.includes(w) || d.kode.includes(w))
  );
  if (semuaKata.length) return { hasil: semuaKata, exact: false };
  return { hasil: cariBarang(kw).hasil || [], exact: false };
}

function deteksiTokoDariTeks(low) {
  if (!low || typeof low !== 'string') return [];
  const found = [], ada = {};
  const pattern = /\s+di\s+([a-z\s]+?)\s*$/i;
  const match = low.trim().match(pattern);
  if (!match) return [];
  const calon = match[1].toLowerCase().trim();
  for (const t of TOKO_LIST) {
    let cocok = false;
    if (t.kode === calon) cocok = true;
    if (!cocok && t.alias.includes(calon)) cocok = true;
    if (!cocok && calon === t.nama.toLowerCase()) cocok = true;
    if (!cocok) {
      for (const alias of t.alias) {
        if (calon === alias || calon.startsWith(alias + ' ') || calon.endsWith(' ' + alias)) {
          cocok = true; break;
        }
      }
    }
    if (cocok && !ada[t.kode]) { found.push(t); ada[t.kode] = true; }
  }
  return found;
}

function detectTipeHarga(query) {
  const low = query.toLowerCase();
  if (/\b(grosir|ambil|borongan|partai)\b/i.test(low) || /\bharga\s*[6-9]\b/i.test(low) || /\bharga\s*\d{2,}\b/i.test(low)) return 'grosir';
  if (/\b(ecer|eceran|satuan|retail)\b/i.test(low) || /\bharga\s*[1-5]\b/i.test(low)) return 'ecer';
  return 'semua';
}

function isPertanyaanBarang(low) {
  const cleaned = low.trim();
  if (cleaned.length < 2) return false;
  if (/^[0-9]$/.test(cleaned)) return false;
  
  const KATA_TANYA = ['stok','stock','harga','price','berapa','cek','lihat','tampilkan','cari','mencari','mau','butuh','info','beli'];
  const KATA_BARANG = ['panci','dandang','wajan','rice cooker','kompor','gelas','piring','setrika','kipas','eagle','cosmos','niko','magic','dispenser'];
  
  const adaTanya = KATA_TANYA.some(k => low.includes(k));
  const adaBarang = KATA_BARANG.some(k => low.includes(k));
  const adaKode = /\b[a-z]{2,5}\d{2,5}\b/i.test(low);
  const adaPola = /\b[a-z]{2,5}\s*\d{1,3}\b/i.test(low);
  
  return adaKode || adaPola || (adaTanya && adaBarang) || (adaBarang && cleaned.split(/\s+/).length >= 2);
}

function isPertanyaanBanding(low) {
  return ['banding','bandingkan','compare','termurah','termahal','paling murah','paling mahal','selisih'].some(k => low.includes(k));
}

console.log(`📦 Data Barang: ${DATA_BARANG.length}`);

// ════════════════════════════════════════════════════════════════
//   15. PARSER
// ════════════════════════════════════════════════════════════════

function ambilAngka(str) {
  const angka = String(str || '').replace(/[^0-9]/g, '');
  return angka ? (parseInt(angka, 10) || 0) : 0;
}

function parseScanSingle(aiText) {
  if (!aiText) return 0;
  return ambilAngka(aiText);
}

const SCAN_ALIASES = {
  total: ['total','total transaksi','total keseluruhan'],
  tunai: ['tunai','cash'],
  debit: ['debit','k.debit'],
  kredit: ['kredit','credit','k.kredit'],
  ecer: ['ecer'], grosir: ['grosir'],
  promo: ['promo','total promo'],
  promotunai: ['promotunai','promo tunai'],
  promodebit: ['promodebit','promo debit'],
  promokredit: ['promokredit','promo kredit'],
  parkirkomputer: ['parkirkomputer','parkir komputer'],
  parkirluar: ['parkirluar','parkir luar'],
};

function parseScanFlexible(aiText, fields) {
  const hasil = {};
  fields.forEach(f => { hasil[f] = 0; });
  if (!aiText) return hasil;
  
  const lines = String(aiText).split('\n').map(x => x.trim()).filter(Boolean);
  lines.forEach(line => {
    const lower = line.toLowerCase();
    fields.forEach(field => {
      const aliases = SCAN_ALIASES[field] || [field];
      for (const alias of aliases) {
        if (lower.startsWith(alias + ':') || lower.includes(alias + ': ')) {
          hasil[field] = ambilAngka(line);
          break;
        }
      }
    });
  });
  return hasil;
}

function parseListBarang(aiText) {
  if (!aiText) return [];
  const hasil = [];
  aiText.split('\n').forEach(line => {
    const tr = line.trim();
    const lo = tr.toLowerCase();
    if (lo === '(kosong)' || lo === 'kosong') return;
    if (lo.startsWith('baru:') || lo.startsWith('naik:') || lo.startsWith('turun:')) return;
    if (tr.startsWith('-') || tr.startsWith('*')) {
      const item = tr.replace(/^[-*•]\s*/, '').trim();
      if (item && item.length > 2 && !hasil.includes(item) && !lo.includes('dst') && !lo.includes('dan lain')) {
        hasil.push(item);
      }
    }
  });
  return hasil;
}

function parseBAJsonScan(aiText) {
  if (!aiText) return [];
  try {
    let cleaned = aiText.trim().replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();
    const jsonMatch = cleaned.match(/\[[\s\S]*\]/);
    if (!jsonMatch) return [];
    const parsed = JSON.parse(jsonMatch[0]);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(i => i && i.nama && i.qty).map(i => ({
      kode: (i.kode || '').toString().trim(),
      nama: (i.nama || '').toString().trim().toUpperCase(),
      qty: (i.qty || '').toString().trim(),
      satuan: (i.satuan || 'PCS').toString().trim().toUpperCase(),
    }));
  } catch(err) { return []; }
}

function toTitleCase(str) {
  if (!str) return '';
  return String(str).toLowerCase().split(/\s+/).map(w =>
    w ? w.charAt(0).toUpperCase() + w.slice(1) : ''
  ).join(' ');
}
// ════════════════════════════════════════════════════════════════
//   15B. SCAN QR CODE + BARCODE RAK (MULTI-API + LIBRARY FALLBACK)
// ════════════════════════════════════════════════════════════════

const jsQR = require('jsqr');
const Jimp = require('jimp');
const QrCode = require('qrcode-reader');

// ─────────────────────────────────────────────────────────────
// API 1: qrserver.com (PALING RELIABLE - upload form)
// ─────────────────────────────────────────────────────────────
async function decodeQR_API_QRServer(imageBuffer) {
  try {
    const form = new FormData();
    form.append('file', imageBuffer, { 
      filename: 'qr.jpg', 
      contentType: 'image/jpeg' 
    });
    
    const response = await axios.post(
      'https://api.qrserver.com/v1/read-qr-code/',
      form,
      {
        headers: form.getHeaders(),
        timeout: 20000,
        maxContentLength: Infinity,
        maxBodyLength: Infinity,
      }
    );
    
    const data = response.data;
    if (Array.isArray(data) && data[0]?.symbol?.[0]?.data) {
      const result = data[0].symbol[0].data;
      if (result && result !== 'null' && result.trim().length > 0) {
        log.info('QR', `✅ qrserver.com: ${result.substring(0, 60)}`);
        return result.trim();
      }
    }
    return null;
  } catch(err) {
    log.warn('QR-API1', err.message);
    return null;
  }
}

// ─────────────────────────────────────────────────────────────
// API 2: ZXing.org (alternatif - parsing HTML response)
// ─────────────────────────────────────────────────────────────
async function decodeQR_API_ZXing(imageBuffer) {
  try {
    const form = new FormData();
    form.append('f', imageBuffer, { 
      filename: 'qr.png', 
      contentType: 'image/png' 
    });
    
    const response = await axios.post(
      'https://zxing.org/w/decode',
      form,
      {
        headers: form.getHeaders(),
        timeout: 15000,
        maxRedirects: 5,
      }
    );
    
    const html = response.data;
    if (typeof html === 'string') {
      // Pattern 1: Raw text in pre tag
      let match = html.match(/<td>Raw text<\/td>\s*<td[^>]*>\s*<pre[^>]*>([^<]+)<\/pre>/i);
      if (match && match[1]) {
        const result = match[1].trim();
        log.info('QR', `✅ zxing.org: ${result.substring(0, 60)}`);
        return result;
      }
      // Pattern 2: Parsed Result
      match = html.match(/<td>Parsed Result<\/td>\s*<td[^>]*>\s*<pre[^>]*>([^<]+)<\/pre>/i);
      if (match && match[1]) {
        const result = match[1].trim();
        log.info('QR', `✅ zxing.org (parsed): ${result.substring(0, 60)}`);
        return result;
      }
    }
    return null;
  } catch(err) {
    log.warn('QR-API2', err.message);
    return null;
  }
}

// ─────────────────────────────────────────────────────────────
// LIBRARY 1: jsQR dengan MULTI-PREPROCESSING STRATEGY
// ─────────────────────────────────────────────────────────────
async function decodeQR_Library_JsQR(imageBuffer) {
  try {
    const originalImage = await Jimp.read(imageBuffer);
    
    log.info('QR', `Image size: ${originalImage.bitmap.width}x${originalImage.bitmap.height}`);
    
    // Helper: try decode dari Jimp image
    const tryDecode = (img, label) => {
      try {
        const { width, height, data } = img.bitmap;
        const uint8 = new Uint8ClampedArray(data.buffer);
        const code = jsQR(uint8, width, height, { inversionAttempts: 'attemptBoth' });
        if (code && code.data) {
          log.info('QR', `✅ jsQR [${label}]: ${code.data.substring(0, 60)}`);
          return code.data.trim();
        }
      } catch(e) {}
      return null;
    };
    
    // ═══ Strategy 1: Original ═══
    let result = tryDecode(originalImage.clone(), 'orig');
    if (result) return result;
    
    // ═══ Strategy 2: Multiple sizes ═══
    for (const size of [800, 1000, 600, 1200, 400, 1500]) {
      const img = originalImage.clone().resize(size, Jimp.AUTO);
      result = tryDecode(img, `r${size}`);
      if (result) return result;
    }
    
    // ═══ Strategy 3: Greyscale + contrast variations ═══
    for (const c of [0.3, 0.5, 0.7, 1.0]) {
      const img = originalImage.clone().greyscale().contrast(c);
      result = tryDecode(img, `gc${c}`);
      if (result) return result;
    }
    
    // ═══ Strategy 4: Normalize + Greyscale + Contrast ═══
    try {
      const img = originalImage.clone().greyscale().normalize().contrast(0.6);
      result = tryDecode(img, 'norm-gc');
      if (result) return result;
    } catch(e) {}
    
    // ═══ Strategy 5: Crop center + variations ═══
    const w = originalImage.bitmap.width;
    const h = originalImage.bitmap.height;
    for (const ratio of [0.5, 0.6, 0.7, 0.8]) {
      try {
        const cw = Math.floor(w * ratio);
        const ch = Math.floor(h * ratio);
        const cx = Math.floor((w - cw) / 2);
        const cy = Math.floor((h - ch) / 2);
        const cropped = originalImage.clone().crop(cx, cy, cw, ch);
        
        result = tryDecode(cropped.clone(), `crop${ratio}`);
        if (result) return result;
        
        result = tryDecode(cropped.clone().resize(800, Jimp.AUTO), `crop${ratio}-800`);
        if (result) return result;
        
        result = tryDecode(cropped.clone().greyscale().contrast(0.5), `crop${ratio}-gc`);
        if (result) return result;
        
        result = tryDecode(cropped.clone().greyscale().normalize().contrast(0.7), `crop${ratio}-ngc`);
        if (result) return result;
      } catch(e) {}
    }
    
    // ═══ Strategy 6: Crop top half (QR sering di atas) ═══
    try {
      const img = originalImage.clone().crop(0, 0, w, Math.floor(h * 0.7));
      result = tryDecode(img, 'crop-top');
      if (result) return result;
      
      result = tryDecode(img.clone().greyscale().contrast(0.5), 'crop-top-gc');
      if (result) return result;
    } catch(e) {}
    
    // ═══ Strategy 7: Binary threshold ═══
    try {
      const img = originalImage.clone().greyscale();
      img.scan(0, 0, img.bitmap.width, img.bitmap.height, function(x, y, idx) {
        const avg = (this.bitmap.data[idx] + this.bitmap.data[idx + 1] + this.bitmap.data[idx + 2]) / 3;
        const val = avg < 128 ? 0 : 255;
        this.bitmap.data[idx] = val;
        this.bitmap.data[idx + 1] = val;
        this.bitmap.data[idx + 2] = val;
      });
      result = tryDecode(img, 'binary');
      if (result) return result;
    } catch(e) {}
    
    // ═══ Strategy 8: Adaptive threshold (per-pixel) ═══
    try {
      const img = originalImage.clone().greyscale();
      const data = img.bitmap.data;
      const width = img.bitmap.width;
      const height = img.bitmap.height;
      
      // Calculate average brightness
      let sum = 0;
      let count = 0;
      for (let i = 0; i < data.length; i += 4) {
        sum += data[i];
        count++;
      }
      const avg = sum / count;
      const threshold = avg * 0.9; // slightly below average
      
      img.scan(0, 0, width, height, function(x, y, idx) {
        const v = this.bitmap.data[idx] < threshold ? 0 : 255;
        this.bitmap.data[idx] = v;
        this.bitmap.data[idx + 1] = v;
        this.bitmap.data[idx + 2] = v;
      });
      result = tryDecode(img, 'adaptive-thresh');
      if (result) return result;
    } catch(e) {}
    
    // ═══ Strategy 9: Rotation ═══
    for (const angle of [90, 180, 270, 45, -45, 15, -15, 30, -30]) {
      try {
        const img = originalImage.clone().rotate(angle);
        result = tryDecode(img, `rot${angle}`);
        if (result) return result;
      } catch(e) {}
    }
    
    // ═══ Strategy 10: Brightness + Contrast variations ═══
    for (const b of [-0.4, -0.2, 0.2, 0.4]) {
      try {
        const img = originalImage.clone().brightness(b).contrast(0.5);
        result = tryDecode(img, `b${b}`);
        if (result) return result;
      } catch(e) {}
    }
    
    // ═══ Strategy 11: Combined aggressive ═══
    try {
      const cw = Math.floor(w * 0.7);
      const ch = Math.floor(h * 0.7);
      const cx = Math.floor((w - cw) / 2);
      const cy = Math.floor((h - ch) / 2);
      
      const img = originalImage.clone()
        .crop(cx, cy, cw, ch)
        .resize(800, Jimp.AUTO)
        .greyscale()
        .normalize()
        .contrast(0.7);
      
      result = tryDecode(img, 'combined-aggressive');
      if (result) return result;
    } catch(e) {}
    
    return null;
  } catch(err) {
    log.error('QR-LIB1', err.message);
    return null;
  }
}

// ─────────────────────────────────────────────────────────────
// LIBRARY 2: qrcode-reader (fallback)
// ─────────────────────────────────────────────────────────────
async function decodeQR_Library_QRCodeReader(imageBuffer) {
  try {
    const image = await Jimp.read(imageBuffer);
    
    return new Promise((resolve) => {
      const qr = new QrCode();
      qr.callback = function(err, value) {
        if (err) { resolve(null); return; }
        if (value && value.result) {
          log.info('QR', `✅ qrcode-reader: ${value.result.substring(0, 60)}`);
          resolve(value.result.trim());
        } else {
          resolve(null);
        }
      };
      qr.decode(image.bitmap);
    });
  } catch(err) {
    log.warn('QR-LIB2', err.message);
    return null;
  }
}

/**
 * ════════════════════════════════════════════════════════════
 * MAIN DECODER: Coba semua strategi dengan urutan prioritas
 * ════════════════════════════════════════════════════════════
 */
async function decodeQRFromBuffer(imageBuffer) {
  if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length < 100) {
    return null;
  }
  
  log.info('QR', `📸 Mulai decode, image: ${(imageBuffer.length / 1024).toFixed(1)} KB`);
  
  // ═══ STRATEGY 1: API qrserver.com ═══
  log.info('QR', 'Try API #1: qrserver.com...');
  let result = await decodeQR_API_QRServer(imageBuffer);
  if (result) return result;
  
  // ═══ STRATEGY 2: API ZXing.org ═══
  log.info('QR', 'Try API #2: zxing.org...');
  result = await decodeQR_API_ZXing(imageBuffer);
  if (result) return result;
  
  // ═══ STRATEGY 3: Library jsQR (multi preprocessing) ═══
  log.info('QR', 'Try Library #1: jsQR (multi-strategy)...');
  result = await decodeQR_Library_JsQR(imageBuffer);
  if (result) return result;
  
  // ═══ STRATEGY 4: Library qrcode-reader ═══
  log.info('QR', 'Try Library #2: qrcode-reader...');
  result = await decodeQR_Library_QRCodeReader(imageBuffer);
  if (result) return result;
  
  log.warn('QR', '❌ Semua strategi gagal');
  return null;
}

/**
 * ════════════════════════════════════════════════════════════
 * BERSIHKAN HASIL QR JADI NAMA RAK YANG VALID
 * ════════════════════════════════════════════════════════════
 */
function bersihkanHasilQR(qrText) {
  if (!qrText) return null;
  
  let cleaned = qrText.trim();
  
  // Jika QR berisi URL, ambil parameter atau path terakhir
  if (cleaned.startsWith('http://') || cleaned.startsWith('https://')) {
    try {
      const url = new URL(cleaned);
      const paramRak = url.searchParams.get('rak') || 
                       url.searchParams.get('nama') || 
                       url.searchParams.get('name') ||
                       url.searchParams.get('id');
      if (paramRak) {
        cleaned = paramRak;
      } else {
        const pathParts = url.pathname.split('/').filter(p => p);
        if (pathParts.length > 0) {
          cleaned = decodeURIComponent(pathParts[pathParts.length - 1]);
        }
      }
    } catch(e) {}
  }
  
  // Decode URL encoding
  try {
    cleaned = decodeURIComponent(cleaned);
  } catch(e) {}
  
  // Hapus karakter aneh, biarkan huruf, angka, spasi, dash
  cleaned = cleaned.replace(/[^\w\s\-]/g, ' ').replace(/\s+/g, ' ').trim();
  
  // Batas maksimal 50 karakter
  if (cleaned.length > 50) cleaned = cleaned.substring(0, 50);
  
  // Kalau hasilnya cuma kode pendek (A1, A-2), tambahkan "Rak"
  if (/^[a-z0-9\-]{1,6}$/i.test(cleaned)) {
    if (!cleaned.toLowerCase().startsWith('rak')) {
      cleaned = 'Rak ' + cleaned.toUpperCase();
    }
  }
  
  return cleaned.length >= 2 ? cleaned : null;
}

/**
 * ════════════════════════════════════════════════════════════
 * AI VISION PROMPT untuk fallback baca tulisan rak
 * ════════════════════════════════════════════════════════════
 */
const SCAN_PROMPT_RAK = `Tugas: Ekstrak NAMA RAK dari gambar.

KONTEKS: Gambar bisa berupa:
1. Label/tulisan rak (contoh: "RAK A1", "Rak Kaca Lantai 1")
2. QR code dengan tulisan di sekitarnya (baca tulisan, BUKAN QR code)
3. Barcode dengan label nama rak

INSTRUKSI:
- Cari TULISAN nama rak yang TERLIHAT di gambar (di sekitar QR/barcode)
- Jika ada teks seperti "RAK-A2", "Rak A1", "B-3", ambil sebagai nama rak
- Format jawaban: "Rak [kode]" atau nama lengkap rak
- JANGAN coba decode QR code (kamu tidak bisa)
- HANYA fokus pada tulisan yang dapat dibaca mata

CONTOH JAWABAN BENAR:
- Rak A1
- RAK-A2  
- Rak Kaca Lantai 2
- Gudang Belakang

JIKA TIDAK ADA TULISAN NAMA RAK yang jelas, jawab: TIDAK_TERBACA

Jawab HANYA nama rak (1 baris saja):`;

function parseHasilScanRak(aiText) {
  if (!aiText) return null;
  
  let cleaned = aiText.trim();
  cleaned = cleaned.replace(/[*_`]/g, '').trim();
  
  if (cleaned.toLowerCase().includes('tidak_terbaca') || 
      cleaned.toLowerCase().includes('tidak terbaca') ||
      cleaned.toLowerCase().includes('tidak ada')) {
    return null;
  }
  
  cleaned = cleaned.split('\n')[0].trim();
  cleaned = cleaned.replace(/^(jawaban|nama rak|rak|hasil)[:\s]*/i, '').trim();
  
  if (cleaned.length > 0 && cleaned.length < 50) {
    const low = cleaned.toLowerCase();
    if (!low.startsWith('rak') && !low.startsWith('gudang') && !low.startsWith('lantai')) {
      if (/^[a-z0-9\-]{1,5}$/i.test(cleaned)) {
        cleaned = 'Rak ' + cleaned.toUpperCase();
      }
    }
    return cleaned;
  }
  
  return null;
}

/**
 * ════════════════════════════════════════════════════════════
 * CARI RAK EXISTING YANG MIRIP (toleran format)
 * ════════════════════════════════════════════════════════════
 */
function findRakMirip(tokoKode, namaRakScan) {
  const allRacks = Object.keys(getAllRacks(tokoKode));
  if (allRacks.length === 0) return null;
  
  const scanNormalized = namaRakScan.toLowerCase().replace(/[\s\-_]/g, '');
  
  for (const rak of allRacks) {
    const rakNormalized = rak.toLowerCase().replace(/[\s\-_]/g, '');
    if (rakNormalized === scanNormalized) return rak;
    if (rakNormalized.includes(scanNormalized) || scanNormalized.includes(rakNormalized)) {
      return rak;
    }
  }
  
  return null;
}

// ════════════════════════════════════════════════════════════════
//   16. GENERATOR LAPORAN PENJUALAN
// ════════════════════════════════════════════════════════════════

function genLapPenjualan(data, kemarin, tokoKode) {
  const t = getTanggal(kemarin);
  const d = Object.assign({
    k1:0,k2:0,k3:0,k4:0,total:0,tunai:0,debit:0,kredit:0,
    ecer:0,grosir:0,promo:0,promotunai:0,promodebit:0,promokredit:0,
    parkirkomputer:0,parkirluar:0,
    nk1:KASIR_CP_DEFAULT.k1, nk2:KASIR_CP_DEFAULT.k2,
    nk3:KASIR_CP_DEFAULT.k3, nk4:KASIR_CP_DEFAULT.k4,
  }, data);
  
  const kassaTotal = tokoKode === 'cp' ? (d.k1+d.k2+d.k3+d.k4) : (d.k1+d.k2);
  const totalUtama = d.total > 0 ? d.total : kassaTotal;
  const fr = formatRp;
  
  if (tokoKode === 'cp') {
    let msg = `Laporan Penjualan Toko Central Perabot Periode ${t}\n\n`;
    msg += `Kassa 1 (${d.nk1}) ${fr(d.k1)}\nKassa 2 (${d.nk2}) ${fr(d.k2)}\n`;
    msg += `Kassa 3 (${d.nk3}) ${fr(d.k3)}\nKassa 4 (${d.nk4}) ${fr(d.k4)}\n\n`;
    msg += `Total Penjualan Keseluruhan: ${fr(totalUtama)}\n${'─'.repeat(45)}\n\n`;
    msg += `Tunai  ${fr(d.tunai)}\nDebit  ${fr(d.debit)}\nCredit ${fr(d.kredit)}\n${'─'.repeat(45)}\n\n`;
    msg += `Ecer: ${fr(d.ecer)}\nGrosir : ${fr(d.grosir)}\n${'─'.repeat(45)}\n\n`;
    msg += `Laporan Penjualan Kasir Promo\nPeriode ${t}\n\n`;
    msg += `Total Penjualan Keseluruhan: ${fr(d.promo)}\n${'─'.repeat(45)}\n`;
    msg += `Tunai  ${fr(d.promotunai)}\nDebit  ${fr(d.promodebit)}\nCredit ${fr(d.promokredit)}\n${'─'.repeat(45)}\n\n`;
    msg += `Laporan Parkir\nPeriode ${t}\n\n`;
    msg += `Parkir di Komputer : ${fr(d.parkirkomputer)}\nParkir Stor Luar : ${fr(d.parkirluar)}\n${'─'.repeat(45)}\n`;
    msg += `Total Parkir  ${fr(d.parkirkomputer + d.parkirluar)}`;
    return msg;
  }
  
  if (tokoKode === 'nk') {
    let msg = `Laporan Penjualan\nToko Nasional Kitchen\nPeriode ${t}\n\n`;
    msg += `Kassa 1 ${fr(d.k1)}\nKassa 2 ${fr(d.k2)}\n\n`;
    msg += `Total Penjualan Keseluruhan\n${fr(totalUtama)}\n${'─'.repeat(45)}\n\n`;
    msg += `Tunai  ${fr(d.tunai)}\nDebit  ${fr(d.debit)}\nCredit ${fr(d.kredit)}\n${'─'.repeat(45)}\n`;
    msg += `Ecer : ${fr(d.ecer)}\nGrosir : ${fr(d.grosir)}`;
    return msg;
  }
  
  const namaMap = { tdm: 'Perabot Mama TDM', oesapa: 'Perabot Mama Oesapa', kefa: 'Perabot Mamaku Kefamenanu' };
  const namaToko = namaMap[tokoKode] || tokoKode;
  let msg = `Laporan Penjualan\nToko ${namaToko}\nPeriode ${t}\n\n`;
  msg += `Kassa 1 ${fr(d.k1)}\nKassa 2 ${fr(d.k2)}\n\n`;
  msg += `Total Penjualan Keseluruhan\n${fr(totalUtama)}\n${'─'.repeat(45)}\n\n`;
  msg += `Tunai  ${fr(d.tunai)}\nDebit  ${fr(d.debit)}\nCredit ${fr(d.kredit)}`;
  return msg;
}

// ════════════════════════════════════════════════════════════════
//   17. GENERATOR LAPORAN HARGA
// ════════════════════════════════════════════════════════════════

function genLapHargaDariData(dataHarga, namaToko, kemarin) {
  const tgl = getTanggalSlash(kemarin);
  const hari = kemarin ? 'Kemarin' : 'Ini';
  const waktu = getWaktuKapital();
  
  const cat = 'Nota Semuanya Sudah Diinput Di Sistem, Bisa Langsung Di Print Barcodenya Ya.\n\nMohon Dicek Kembali Fisik Barang Dengan Yang Di Input Disistem, Jika Ada Yang Tidak Sesuai Mohon Di Konfirmasi Lagi. Terima Kasih🙏🏻';
  
  const kategoriAda = [];
  if (dataHarga.baru?.length > 0) kategoriAda.push('Baru');
  if (dataHarga.naik?.length > 0) kategoriAda.push('Naik');
  if (dataHarga.turun?.length > 0) kategoriAda.push('Turun');
  
  let kalimatPembuka = '';
  if (kategoriAda.length === 0) {
    kalimatPembuka = `Harga Barang Untuk Hari ${hari} ${tgl} Tidak Ada Perubahan.`;
  } else if (kategoriAda.length === 1) {
    kalimatPembuka = `Harga Barang Untuk Hari ${hari} ${tgl} Ada Beberapa Barang Yang ${kategoriAda[0]} Harga.`;
  } else if (kategoriAda.length === 2) {
    kalimatPembuka = `Harga Barang Untuk Hari ${hari} ${tgl} Ada Beberapa Barang Yang ${kategoriAda[0]} Dan ${kategoriAda[1]} Harga.`;
  } else {
    kalimatPembuka = `Harga Barang Untuk Hari ${hari} ${tgl} Ada Beberapa Barang Yang Baru, Naik Dan Turun Harga.`;
  }
  
  let msg = `Selamat ${waktu} Team ${namaToko} \n\n${kalimatPembuka}\n`;
  
  if (dataHarga.baru?.length > 0) {
    msg += '\nBerikut Barang Yang Baru:\n';
    dataHarga.baru.forEach(b => msg += `- ${toTitleCase(b)}\n`);
  }
  if (dataHarga.naik?.length > 0) {
    msg += '\nBarang Yang Naik Harga:\n';
    dataHarga.naik.forEach(b => msg += `- ${toTitleCase(b)}\n`);
  }
  if (dataHarga.turun?.length > 0) {
    msg += '\nBarang Yang Turun Harga :\n';
    dataHarga.turun.forEach(b => msg += `- ${toTitleCase(b)}\n`);
  }
  
  msg += '\n' + cat;
  return msg;
}

// ════════════════════════════════════════════════════════════════
//   18. LAPORAN MARKETPLACE — sekarang otomatis dari iPos
//       (lihat mulaiLaporanMarketplace / tampilkanLaporanMarketplace
//        di bagian laporan HOMMY & KIREI; sumber lama input manual/foto
//        sudah dihapus)
// ════════════════════════════════════════════════════════════════



// ════════════════════════════════════════════════════════════════
//   20. GENERATOR EXCEL BERITA ACARA (LENGKAP)
// ════════════════════════════════════════════════════════════════

async function generateExcelBA(baData, tokoKode, namaToko) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Berita Acara');
  
  const fillSection = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDEEBF7' } };
  const fillHeader = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFBDD7EE' } };
  const fontTitle = { bold: true, size: 14 };
  const fontSection = { bold: true, size: 11 };
  const fontHeader = { bold: true, size: 10 };
  const fontData = { size: 10 };
  const fontBold = { size: 10, bold: true };
  const border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
  const alignCenter = { horizontal: 'center', vertical: 'middle', wrapText: true };
  const alignLeft = { horizontal: 'left', vertical: 'middle', wrapText: true };
  
  ws.getColumn(1).width = 5; ws.getColumn(2).width = 35;
  ws.getColumn(3).width = 15; ws.getColumn(4).width = 28;
  ws.getColumn(5).width = 12; ws.getColumn(6).width = 25;
  ws.getColumn(7).width = 22;
  
  let row = 1;
  
  ws.mergeCells(`A${row}:E${row}`);
  ws.getCell(`A${row}`).value = 'BERITA ACARA';
  ws.getCell(`A${row}`).font = fontTitle;
  ws.getCell(`A${row}`).alignment = alignCenter;
  ws.mergeCells(`F${row}:G${row}`);
  ws.getCell(`F${row}`).value = 'TTD';
  ws.getCell(`F${row}`).font = fontSection;
  ws.getCell(`F${row}`).alignment = alignCenter;
  ws.getCell(`F${row}`).border = border;
  ws.getRow(row).height = 25; row++;
  
  ws.mergeCells(`F${row}:G${row + 1}`);
  ws.getCell(`F${row}`).border = border;
  row += 2;
  
  ws.getCell(`A${row}`).value = `Tanggal : ${getTanggalIndonesia()}`;
  ws.getCell(`A${row}`).font = fontSection; row++;
  ws.getCell(`A${row}`).value = `Nama Toko : ${namaToko}`;
  ws.getCell(`A${row}`).font = fontSection; row++;
  ws.getCell(`A${row}`).value = `Nomor Berita Acara : ${baData.nomorBA}`;
  ws.getCell(`A${row}`).font = fontSection;
  row += 2;
  
  function addSection4Kolom(title, qtyLabel, items, minRows) {
    ws.mergeCells(`A${row}:G${row}`);
    const tCell = ws.getCell(`A${row}`);
    tCell.value = title; tCell.font = fontSection; tCell.fill = fillSection;
    tCell.alignment = alignLeft; tCell.border = border;
    ws.getRow(row).height = 22; row++;
    
    ['NO', 'NAMA BARANG', qtyLabel].forEach((val, i) => {
      const cell = ws.getCell(`${String.fromCharCode(65 + i)}${row}`);
      cell.value = val; cell.font = fontHeader; cell.fill = fillHeader;
      cell.alignment = alignCenter; cell.border = border;
    });
    ws.mergeCells(`D${row}:G${row}`);
    ws.getCell(`D${row}`).value = 'KET';
    ws.getCell(`D${row}`).font = fontHeader; ws.getCell(`D${row}`).fill = fillHeader;
    ws.getCell(`D${row}`).alignment = alignCenter; ws.getCell(`D${row}`).border = border;
    ws.getRow(row).height = 30; row++;
    
    const total = Math.max(items.length, minRows);
    for (let i = 0; i < total; i++) {
      const item = items[i];
      ws.getCell(`A${row}`).value = i + 1;
      ws.getCell(`A${row}`).font = fontData;
      ws.getCell(`A${row}`).alignment = alignCenter;
      ws.getCell(`A${row}`).border = border;
      if (item) {
        ws.getCell(`B${row}`).value = item.nama || '';
        ws.getCell(`B${row}`).font = fontData;
        ws.getCell(`B${row}`).alignment = alignLeft;
        ws.getCell(`C${row}`).value = item.qty || '';
        ws.getCell(`C${row}`).font = fontBold;
        ws.getCell(`C${row}`).alignment = alignCenter;
        ws.mergeCells(`D${row}:G${row}`);
        ws.getCell(`D${row}`).value = item.keterangan || '';
        ws.getCell(`D${row}`).font = fontBold;
        ws.getCell(`D${row}`).alignment = alignLeft;
      } else {
        ws.mergeCells(`D${row}:G${row}`);
      }
      ws.getCell(`B${row}`).border = border;
      ws.getCell(`C${row}`).border = border;
      ws.getCell(`D${row}`).border = border;
      ws.getRow(row).height = 28; row++;
    }
    row++;
  }
  
  addSection4Kolom('1. PENAMBAHAN STOK KASIR', 'QTY MASUK', baData.penambahanKasir || [], 4);
  addSection4Kolom('2A. PENYESUAIAN STOK (TAMBAH STOK)', 'QTY DITAMBAH', baData.penyesuaianTambah || [], 3);
  addSection4Kolom('2B. PENYESUAIAN STOK (KURANGI/RETUR)', 'QTY DIKURANGI', baData.penyesuaianKurang || [], 3);
  
  // SECTION 3: SALAH KETIK
  ws.mergeCells(`A${row}:G${row}`);
  const s3T = ws.getCell(`A${row}`);
  s3T.value = '3. SALAH KETIK/BATAL/RETUR / TUKAR BARANG CUSTOMER';
  s3T.font = fontSection; s3T.fill = fillSection;
  s3T.alignment = alignLeft; s3T.border = border;
  ws.getRow(row).height = 22; row++;
  
  ['NO','NO. NOTA','NAMA BARANG','QTY','NAMA BARANG TUKAR','QTY','KET'].forEach((val, i) => {
    const cell = ws.getCell(`${String.fromCharCode(65 + i)}${row}`);
    cell.value = val; cell.font = fontHeader; cell.fill = fillHeader;
    cell.alignment = alignCenter; cell.border = border;
  });
  ws.getRow(row).height = 30; row++;
  
  const s3Items = baData.salahKetikRetur || [];
  const s3Total = Math.max(s3Items.length, 2);
  for (let i = 0; i < s3Total; i++) {
    const item = s3Items[i];
    ws.getCell(`A${row}`).value = i + 1;
    if (item) {
      ws.getCell(`B${row}`).value = item.noNota || '';
      ws.getCell(`C${row}`).value = item.namaBarang || '';
      ws.getCell(`D${row}`).value = item.qty || '';
      ws.getCell(`E${row}`).value = item.namaBarangTukar || '';
      ws.getCell(`F${row}`).value = item.qtyTukar || '';
      ws.getCell(`G${row}`).value = item.keterangan || '';
    }
    ['A','B','C','D','E','F','G'].forEach(c => {
      const cell = ws.getCell(`${c}${row}`);
      cell.border = border; cell.font = fontData;
      if (['D','F'].includes(c)) cell.font = fontBold;
      cell.alignment = c === 'A' || c === 'B' || c === 'D' || c === 'F' ? alignCenter : alignLeft;
    });
    ws.getRow(row).height = 30; row++;
  }
  row++;
  
  // SECTION 4: BARANG MASUK
  ws.mergeCells(`A${row}:G${row}`);
  const s4T = ws.getCell(`A${row}`);
  s4T.value = '4. BARANG MASUK (FISIK TIDAK SESUAI/BELUM ADA DI NOTA)';
  s4T.font = fontSection; s4T.fill = fillSection;
  s4T.alignment = alignLeft; s4T.border = border;
  ws.getRow(row).height = 22; row++;
  
  ['NO','NAMA BARANG','QTY NOTA','FISIK YANG MASUK','QTY MASUK'].forEach((val, i) => {
    const cell = ws.getCell(`${String.fromCharCode(65 + i)}${row}`);
    cell.value = val; cell.font = fontHeader; cell.fill = fillHeader;
    cell.alignment = alignCenter; cell.border = border;
  });
  ws.mergeCells(`F${row}:G${row}`);
  ws.getCell(`F${row}`).value = 'KET';
  ws.getCell(`F${row}`).font = fontHeader; ws.getCell(`F${row}`).fill = fillHeader;
  ws.getCell(`F${row}`).alignment = alignCenter; ws.getCell(`F${row}`).border = border;
  ws.getRow(row).height = 30; row++;
  
  const s4Items = baData.barangMasuk || [];
  const s4Total = Math.max(s4Items.length, 5);
  for (let i = 0; i < s4Total; i++) {
    const item = s4Items[i];
    ws.getCell(`A${row}`).value = i + 1;
    if (item) {
      ws.getCell(`B${row}`).value = item.namaBarang || '';
      ws.getCell(`C${row}`).value = item.qtyNota || '';
      ws.getCell(`D${row}`).value = item.fisikMasuk || '';
      ws.getCell(`E${row}`).value = item.qtyMasuk || '';
      ws.mergeCells(`F${row}:G${row}`);
      ws.getCell(`F${row}`).value = item.keterangan || '';
    } else {
      ws.mergeCells(`F${row}:G${row}`);
    }
    ['A','B','C','D','E','F'].forEach(c => {
      ws.getCell(`${c}${row}`).border = border;
      ws.getCell(`${c}${row}`).font = ['C','E'].includes(c) ? fontBold : fontData;
      ws.getCell(`${c}${row}`).alignment = ['A','C','E'].includes(c) ? alignCenter : alignLeft;
    });
    ws.getRow(row).height = 30; row++;
  }
  row++;
  
  // SECTION 5: DICORET GUDANG
  ws.mergeCells(`A${row}:G${row}`);
  const s5T = ws.getCell(`A${row}`);
  s5T.value = '5. DICORET GANTI/RUBAH/BATAL DARI GUDANG';
  s5T.font = fontSection; s5T.fill = fillSection;
  s5T.alignment = alignLeft; s5T.border = border;
  ws.getRow(row).height = 22; row++;
  
  ['NO','NAMA BARANG','QTY AWAL','RUBAH/KOREKSI','QTY KOREKSI'].forEach((val, i) => {
    const cell = ws.getCell(`${String.fromCharCode(65 + i)}${row}`);
    cell.value = val; cell.font = fontHeader; cell.fill = fillHeader;
    cell.alignment = alignCenter; cell.border = border;
  });
  ws.mergeCells(`F${row}:G${row}`);
  ws.getCell(`F${row}`).value = 'KET';
  ws.getCell(`F${row}`).font = fontHeader; ws.getCell(`F${row}`).fill = fillHeader;
  ws.getCell(`F${row}`).alignment = alignCenter; ws.getCell(`F${row}`).border = border;
  ws.getRow(row).height = 30; row++;
  
  const s5Items = baData.dicoretGudang || [];
  const s5Total = Math.max(s5Items.length, 4);
  for (let i = 0; i < s5Total; i++) {
    const item = s5Items[i];
    ws.getCell(`A${row}`).value = i + 1;
    if (item) {
      ws.getCell(`B${row}`).value = item.namaBarang || '';
      ws.getCell(`C${row}`).value = item.qtyAwal || '';
      ws.getCell(`D${row}`).value = item.rubahKoreksi || '';
      ws.getCell(`E${row}`).value = item.qtyKoreksi || '';
      ws.mergeCells(`F${row}:G${row}`);
      ws.getCell(`F${row}`).value = item.keterangan || '';
    } else {
      ws.mergeCells(`F${row}:G${row}`);
    }
    ['A','B','C','D','E','F'].forEach(c => {
      ws.getCell(`${c}${row}`).border = border;
      ws.getCell(`${c}${row}`).font = ['C','E'].includes(c) ? fontBold : fontData;
      ws.getCell(`${c}${row}`).alignment = ['A','C','E'].includes(c) ? alignCenter : alignLeft;
    });
    ws.getRow(row).height = 30; row++;
  }
  
  const filePath = path.join(CONFIG.paths.storage, `temp_ba_${tokoKode}_${Date.now()}.xlsx`);
  await wb.xlsx.writeFile(filePath);
  return filePath;
}

// ════════════════════════════════════════════════════════════════
//   21. INISIASI BOT TELEGRAM
// ════════════════════════════════════════════════════════════════

const bot = new TelegramBot(CONFIG.botToken, {
  polling: { autoStart: false, interval: 1000, params: { timeout: 15, limit: 100 } },
  request: { timeout: 35000, forever: true, agentOptions: { keepAlive: true, keepAliveMsecs: 10000, maxSockets: 25, maxFreeSockets: 10, family: 4 } },
});

// Heartbeat polling: dicatat dari getUpdates agar watchdog tahu koneksi Telegram
// benar-benar hidup, bukan hanya flag isPolling().
let telegramLastPollOkAt = 0;
let telegramLastPollErrorAt = 0;
let telegramPollErrorStreak = 0;
// Bukti klik tombol benar-benar diterima (bukan hanya diasumsikan).
let _callbackCount = 0;
let telegramLastCallbackAt = 0;
// true saat kita sengaja membatalkan long-poll (recovery/shutdown). Error yang
// muncul karena pembatalan ini bukan kegagalan jaringan.
let pollingStopping = false;

// ─────────────────────────────────────────────────────────────────────────────
// POLLER MANDIRI (native https, hard-timeout)
// ─────────────────────────────────────────────────────────────────────────────
// Library memakai @cypress/request + forever:true. Di jaringan flaky, socket
// half-open membuat promise getUpdates MENGGANTUNG SELAMANYA: request.timeout
// tidak pernah menyala, bot tidak pernah menerima update, dan watchdog cuma
// melihat "polling=true" (padahal tidak ada long-poll aktif). Probe getUpdates
// dari proses lain mengembalikan 200 (bukan 409) = bukti tidak ada long-poll.
//
// Poller ini memakai https.get dengan timeout keras pada socket + timer
// keseluruhan, jadi kegagalan SELALU terdeteksi dan di-retry dengan backoff.
const https = require('https');
const TELEGRAM_HOST = 'api.telegram.org';
const POLL_TIMEOUT_SEC = 25;           // long-poll Telegram (detik)
// Batas keras satu request HARUS lebih besar dari long-poll + margin jaringan.
// Dulu 40 dtk (margin hanya 15 dtk). Jaringan di sini butuh 350-1100 ms per
// request, dan saat host sibuk/paging margin itu habis -> "timeout keras"
// padahal Telegram sehat, lalu poller dianggap macet dan bot di-restart.
// Dengan 55 dtk, long-poll 25 dtk tetap punya margin 30 dtk.
const POLL_REQUEST_TIMEOUT_MS = 55000;
// Jaring pengaman terakhir di atas batas request (bukan hanya +5 dtk).
const POLL_HARD_GUARD_MS = POLL_REQUEST_TIMEOUT_MS + 15000;
let _pollerActive = null;              // { req }
let _pollerRunning = false;
let _pollerLoop = null;
let _pollOffset = 0;
let _pollOffsetLoaded = false;
// Ikut CONFIG.paths.storage agar tidak mengabaikan STORAGE_DIR saat dipindah
// ke volume. Nilai default tetap <root>/storage.
const POLL_OFFSET_FILE = path.join(CONFIG.paths.storage, 'polling_offset.json');

// Agent keep-alive khusus getUpdates.
// Dulu setiap request memakai header `Connection: close`, sehingga tiap poll
// (~140x/jam) harus membuka TCP + handshake TLS baru. Di jaringan yang tidak
// stabil itu memunculkan ETIMEDOUT/ECONNRESET berulang dan membuang CPU.
// Dengan agent keep-alive, socket dipakai ulang. `maxSockets: 1` memastikan
// hanya SATU long-poll berjalan pada satu waktu (dua getUpdates paralel akan
// saling membatalkan dan memicu 409).
const _pollAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 30000,
  maxSockets: 1,
  maxFreeSockets: 1,
  timeout: POLL_REQUEST_TIMEOUT_MS + 15000,
});

function muatPollOffset() {
  if (_pollOffsetLoaded) return;
  _pollOffsetLoaded = true;
  try {
    if (fs.existsSync(POLL_OFFSET_FILE)) {
      const j = JSON.parse(fs.readFileSync(POLL_OFFSET_FILE, 'utf8'));
      if (j && Number.isFinite(Number(j.offset))) _pollOffset = Number(j.offset);
    }
  } catch (e) { /* abaikan, mulai dari 0 */ }
}
function simpanPollOffset() {
  try {
    fs.writeFileSync(POLL_OFFSET_FILE, JSON.stringify({ offset: _pollOffset, at: Date.now() }));
  } catch (e) { /* abaikan */ }
}

// ════════════════════════════════════════════════════════════════
//   BUG NYATA (2026-11-14): TOMBOL INLINE TIDAK MERESPON
//   getUpdates dipanggil TANPA allowed_updates. Menurut dokumentasi resmi
//   Telegram: "If not specified, the previous setting will be used."
//   Server menyimpan setelan lama dari suatu saat, dan di bot ini isinya
//   HANYA ["message"]. Akibatnya SEMUA callback_query (klik tombol menu)
//   difilter di sisi Telegram dan tidak pernah sampai ke bot, sementara
//   pesan teks tetap masuk. Bukti: getWebhookInfo -> allowed_updates
//   ["message"]; tabel messages berisi 0 callback baru selama 15+ jam
//   padahal teks terus masuk.
//   Perbaikan: kirim allowed_updates EKSPLISIT setiap poll agar setelan
//   basi di server ditimpa permanen. Daftar ini harus mencakup semua
//   handler yang didaftarkan bot (message/photo/voice/document/
//   callback_query); tipe lain (chat_member, message_reaction) sengaja
//   tidak diminta agar antrean tidak dipenuhi update yang tidak dipakai.
// ════════════════════════════════════════════════════════════════
const POLL_ALLOWED_UPDATES = ['message', 'edited_message', 'callback_query'];
const POLL_ALLOWED_QS = '&allowed_updates=' + encodeURIComponent(JSON.stringify(POLL_ALLOWED_UPDATES));

// Satu getUpdates dengan batas waktu keras. Selalu resolve (tidak menggantung):
// { ok, updates } atau { error }.
function telegramGetUpdates() {
  return new Promise((resolve) => {
    const qs = `?offset=${_pollOffset}&timeout=${POLL_TIMEOUT_SEC}&limit=100${POLL_ALLOWED_QS}`;
    let selesai = false;
    let timer = null;
    let req = null;
    const finish = (hasil) => {
      if (selesai) return;
      selesai = true;
      if (timer) clearTimeout(timer);
      if (_pollerActive && _pollerActive.req === req) _pollerActive = null;
      resolve(hasil);
    };
    req = https.get({
      host: TELEGRAM_HOST,
      path: `/bot${CONFIG.botToken}/getUpdates${qs}`,
      family: 4,
      agent: _pollAgent,
      timeout: POLL_REQUEST_TIMEOUT_MS,
      // JANGAN set `Connection: close`: dengan agent keep-alive, header itu
      // mematikan reuse socket dan memaksa handshake TLS baru setiap poll.
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { body += d; });
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(body); } catch (e) {
          return finish({ error: { message: 'Respons getUpdates bukan JSON', code: 'EPARSE' } });
        }
        if (j && j.ok) return finish({ ok: true, updates: Array.isArray(j.result) ? j.result : [] });
        const err = new Error((j && j.description) || 'getUpdates gagal');
        err.code = (j && j.error_code === 409) ? 'ECONFLICT' : 'EAPI';
        err.statusCode = (j && j.error_code) || res.statusCode;
        err.retryAfter = j && j.parameters && j.parameters.retry_after;
        finish({ error: err });
      });
      res.on('error', (e) => finish({ error: e }));
    });
    _pollerActive = { req };
    req.on('timeout', () => {
      const e = new Error('getUpdates timeout keras');
      e.code = 'ETIMEDOUT';
      try { req.destroy(e); } catch (e2) {}
      finish({ error: e });
    });
    req.on('error', (e) => finish({ error: e }));
    // Jaring pengaman terakhir: loop tidak boleh macet walau event apa pun hilang.
    timer = setTimeout(() => {
      const e = new Error('getUpdates melewati batas waktu total');
      e.code = 'ETIMEDOUT';
      try { req.destroy(e); } catch (e2) {}
      finish({ error: e });
    }, POLL_HARD_GUARD_MS);
    if (timer.unref) timer.unref();
  });
}

function tidur(ms) {
  return new Promise((r) => {
    const t = setTimeout(r, ms);
    if (t.unref) t.unref();
  });
}

async function pollerLoop() {
  muatPollOffset();
  let conflictStreak = 0;
  while (_pollerRunning && !isShuttingDown) {
    const hasil = await telegramGetUpdates();
    if (!_pollerRunning || isShuttingDown) break;

    if (hasil.ok) {
      conflictStreak = 0;
      telegramLastPollOkAt = Date.now();
      telegramPollErrorStreak = 0;
      let adaUpdate = false;
      for (const u of (hasil.updates || [])) {
        if (!u || typeof u.update_id !== 'number') continue;
        adaUpdate = true;
        _pollOffset = u.update_id + 1;
        try { bot.processUpdate(u); }
        catch (e) { log.error('BOT', 'processUpdate: ' + (e && e.message ? e.message : String(e))); }
      }
      if (adaUpdate) simpanPollOffset();
      continue; // sukses: langsung long-poll berikutnya
    }

    const err = hasil.error || {};
    const msg = err.message || String(err);
    if (pollingStopping || !_pollerRunning) break;

    if (err.code === 'ECONFLICT') {
      // 409: poller lain masih memegang long-poll; beri waktu melepas.
      conflictStreak += 1;
      telegramLastPollErrorAt = Date.now();
      telegramPollErrorStreak += 1;
      if (conflictStreak === 1 || conflictStreak % 5 === 0) {
        log.warn('POLLING', `409 Conflict (${conflictStreak}x) - tunggu 30 dtk agar poller lama lepas`);
      }
      await tidur(30000);
      continue;
    }

    telegramLastPollErrorAt = Date.now();
    telegramPollErrorStreak += 1;
    const wait = Math.min(30000, 2000 * Math.max(1, telegramPollErrorStreak));
    const line = `Network error (${telegramPollErrorStreak}x): ${msg.slice(0, 100)} - retry ${wait}ms`;
    if (telegramPollErrorStreak >= 3) log.warn('POLLING', line);
    else log.info('POLLING', line);
    await tidur(wait);
  }
  _pollerRunning = false;
}

async function mulaiPollingMandiri() {
  if (_pollerRunning) return;
  // Jaring pengaman kedua: poller hanya boleh hidup pada proses yang benar-
  // benar memegang port dashboard. Tanpa ini, instance bayangan yang gagal
  // bind port tetap memanggil getUpdates dan memicu 409 Conflict.
  if (!webServerListening) {
    log.warn('POLLING', 'Poller tidak dimulai: web server belum memegang port ' + PORT + ' (bukan instance utama)');
    return;
  }
  _pollerRunning = true;
  telegramPollingStartedAt = Date.now();
  _pollerLoop = pollerLoop();
}

async function hentikanPollingMandiri(reason = 'Polling stop') {
  pollingStopping = true;
  _pollerRunning = false;
  const aktif = _pollerActive;
  if (aktif && aktif.req) {
    try { aktif.req.destroy(new Error(reason)); } catch (e) {}
  }
  _pollerActive = null;
  try { if (_pollerLoop) await _pollerLoop; } catch (e) {}
  _pollerLoop = null;
  pollingStopping = false;
}

// Kompatibilitas: bot.isPolling()/bot.stopPolling() dipakai watchdog & shutdown.
bot.isPolling = () => _pollerRunning;
bot.stopPolling = hentikanPollingMandiri;
bot.startPolling = mulaiPollingMandiri;
console.log(`🤖 AI: ${[CONFIG.geminiKey && 'Gemini', CONFIG.groqKey && 'Groq', CONFIG.openrouterKey && 'OpenRouter'].filter(Boolean).join(', ') || 'None'}`);
console.log('═'.repeat(60));
console.log('✅ Bot READY!\n');

// ════════════════════════════════════════════════════════════════
//   22. INLINE KEYBOARD BUILDERS
// ════════════════════════════════════════════════════════════════

function kbMainMenu(userId) {
  const buttons = [];
  
  if (bisaAksesLaporan(userId)) {
    buttons.push([
      { text: '📊 Laporan Penjualan', callback_data: 'menu:1' },
      { text: '🏷️ Laporan Harga', callback_data: 'menu:2' },
    ]);
    buttons.push([
      { text: '🛒 Laporan Marketplace', callback_data: 'menu:3' },
      { text: '📦 Stock Opname', callback_data: 'menu:5' },
    ]);
    buttons.push([
      { text: '📋 Berita Acara', callback_data: 'menu:6' },
      { text: '🔍 Cari Barang', callback_data: 'menu:4' },
    ]);
        buttons.push([
      { text: '🏠 Input Homebase', callback_data: 'menu:7' },
      { text: '📸 Simpan Nota', callback_data: 'menu:10' },
    ]);
    buttons.push([
      { text: '🧾 Penjualan Kasir CP', callback_data: 'jualkasir:' + ymdLokal(0) },
      { text: '🛋️ HOMMY & KIREI', callback_data: 'hk:mulai' },
    ]);
    buttons.push([
      { text: '🧾 Penjualan Kasir NK', callback_data: 'jualkasirnk:' + ymdLokal(0) },
      { text: '🛋️ HOMMY & KIREI NK', callback_data: 'hknk:mulai' },
    ]);
    buttons.push([
      { text: '🧾 Penjualan Kasir KEFA', callback_data: 'jualkasirkefa:' + ymdLokal(0) },
      { text: '🛋️ HOMMY & KIREI KEFA', callback_data: 'hkkefa:mulai' },
    ]);
    buttons.push([
      { text: '🛒 Marketplace KEFA', callback_data: 'mpkefa:tanggal' },
    ]);
  } else if (isMember(userId)) {
    buttons.push([
      { text: '🔍 Cari Barang', callback_data: 'menu:4' },
      { text: '🤖 AI Chat', callback_data: 'menu:ai' },
    ]);
  }
  
  if (isAdmin(userId)) {
    buttons.push([
      { text: '👑 Menu Admin', callback_data: 'menu:9' },
    ]);
  }
  
  buttons.push([
    { text: 'ℹ️ Info', callback_data: 'menu:info' },
    { text: '❓ Bantuan', callback_data: 'menu:help' },
  ]);
  
  return { inline_keyboard: buttons };
}

function kbPilihToko(menuType, excludeCp = false) {
  const buttons = [];
  TOKO_LIST.forEach((t) => {
    if (excludeCp && t.kode === 'cp') return;
    buttons.push([{ text: `${t.icon} ${t.nama}`, callback_data: `toko:${menuType}:${t.kode}` }]);
  });
  buttons.push([{ text: '🔙 Menu Utama', callback_data: 'menu:main' }]);
  return { inline_keyboard: buttons };
}

function kbPilihHari(menuType, tokoKode) {
  return {
    inline_keyboard: [
      [
        { text: `📅 HARI INI (${getTanggal(false)})`, callback_data: `hari:${menuType}:${tokoKode}:0` },
      ],
      [
        { text: `📅 KEMARIN (${getTanggal(true)})`, callback_data: `hari:${menuType}:${tokoKode}:1` },
      ],
      [
        { text: '🔙 Pilih Toko', callback_data: `menu:${menuType}` },
      ]
    ]
  };
}

function kbAdminMenu() {
  return {
    inline_keyboard: [
      [
        { text: '👥 List Members', callback_data: 'admin:listmember' },
        { text: '📒 List Kontak', callback_data: 'admin:listkontak' },
      ],
      [
        { text: '🔔 Pending Approval', callback_data: 'admin:pending' },
        { text: '📊 Statistics', callback_data: 'admin:stats' },
      ],
      [
        { text: '🔄 Reload Excel', callback_data: 'admin:reload' },
        { text: 'ℹ️ Info Sistem', callback_data: 'admin:info' },
      ],
      [
        { text: '📢 Broadcast', callback_data: 'admin:broadcast' },
        { text: '🔙 Menu Utama', callback_data: 'menu:main' },
      ]
    ]
  };
}

function kbBaSection(baData) {
  const c = {
    s1: (baData.penambahanKasir || []).length,
    s2a: (baData.penyesuaianTambah || []).length,
    s2b: (baData.penyesuaianKurang || []).length,
    s3: (baData.salahKetikRetur || []).length,
    s4: (baData.barangMasuk || []).length,
    s5: (baData.dicoretGudang || []).length,
  };
  
  return {
    inline_keyboard: [
      [{ text: `1️⃣ Penambahan Stok Kasir (${c.s1})`, callback_data: 'ba:section:1' }],
      [{ text: `2️⃣ Penyesuaian Tambah (${c.s2a})`, callback_data: 'ba:section:2' }],
      [{ text: `3️⃣ Penyesuaian Kurangi (${c.s2b})`, callback_data: 'ba:section:3' }],
      [{ text: `4️⃣ Salah Ketik/Retur (${c.s3})`, callback_data: 'ba:section:4' }],
      [{ text: `5️⃣ Barang Masuk Fisik (${c.s4})`, callback_data: 'ba:section:5' }],
      [{ text: `6️⃣ Dicoret Gudang (${c.s5})`, callback_data: 'ba:section:6' }],
      [
        { text: '📊 Review', callback_data: 'ba:review' },
        { text: '✅ Selesai', callback_data: 'ba:selesai' },
      ],
      [{ text: '🔙 Batal', callback_data: 'menu:main' }],
    ]
  };
}

// ════════════════════════════════════════════════════════════════
//   23. UTILITY KIRIM PESAN (AUTO-SPLIT PESAN PANJANG)
// ════════════════════════════════════════════════════════════════

function splitMessage(text, maxLength = 4000) {
  if (!text) return [];
  if (text.length <= maxLength) return [text];
  
  const chunks = [];
  const lines = text.split('\n');
  let currentChunk = '';
  
  for (const line of lines) {
    if (line.length > maxLength) {
      if (currentChunk) {
        chunks.push(currentChunk);
        currentChunk = '';
      }
      for (let i = 0; i < line.length; i += maxLength) {
        chunks.push(line.substring(i, i + maxLength));
      }
      continue;
    }
    
    if (currentChunk.length + line.length + 1 > maxLength) {
      chunks.push(currentChunk);
      currentChunk = line;
    } else {
      currentChunk += (currentChunk ? '\n' : '') + line;
    }
  }
  
  if (currentChunk) chunks.push(currentChunk);
  return chunks;
}

const { sendTelegramMessage, sendTelegramWithRetry } = require('./telegram-send-error');

function safeFileName(name) {
  const s = String(name || 'file')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')
    .slice(0, 150);
  return s || 'file';
}

function sha256File(filePath) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  } catch(e) { return null; }
}

function tanggalFolder(ts) {
  return new Date(ts || Date.now()).toISOString().slice(0, 10);
}

async function arsipkanFileKeluar(chatId, file, kind, result, fileOptions = {}) {
  try {
    let localPath = null;
    let fileName = fileOptions.filename || fileOptions.fileName || null;
    if (typeof file === 'string' && fs.existsSync(file)) {
      localPath = file;
      if (!fileName) fileName = path.basename(file);
    } else if (Buffer.isBuffer(file)) {
      fileName = fileName || `${kind}_${Date.now()}.bin`;
    }
    if (!localPath && !Buffer.isBuffer(file)) {
      // file_id/stream: simpan metadata saja, tidak bisa disalin tanpa mengonsumsi stream.
      const sent = kind === 'photo'
        ? (Array.isArray(result && result.photo) ? result.photo[result.photo.length - 1] : null)
        : (result && result.document);
      botDb.recordFile({
        chat_id: chatId, direction: 'out', kind,
        file_id: sent && sent.file_id,
        file_unique_id: sent && sent.file_unique_id,
        file_name: fileName || (sent && sent.file_name),
        mime_type: sent && sent.mime_type,
        size: sent && sent.file_size,
        status: 'metadata-only',
      });
      return null;
    }
    const dir = path.join(botDb.FILES_DIR, 'out', String(chatId), tanggalFolder());
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, `${Date.now()}_${safeFileName(fileName || `${kind}.bin`)}`);
    if (localPath) fs.copyFileSync(localPath, target);
    else fs.writeFileSync(target, file);
    const hash = sha256File(target);
    const stat = fs.statSync(target);
    const sent = kind === 'photo'
      ? (Array.isArray(result && result.photo) ? result.photo[result.photo.length - 1] : null)
      : (result && result.document);
    botDb.recordFile({
      chat_id: chatId, direction: 'out', kind,
      file_id: sent && sent.file_id,
      file_unique_id: sent && sent.file_unique_id,
      file_name: fileName || path.basename(target),
      mime_type: sent && sent.mime_type,
      size: stat.size,
      local_path: target,
      sha256: hash,
      status: 'saved',
    });
    return target;
  } catch(e) {
    log.warn('ARSIP', 'Gagal arsip file keluar: ' + e.message);
    return null;
  }
}

function extractAttachment(msg) {
  if (!msg) return null;
  if (msg.document) return { kind: 'document', file: msg.document, name: msg.document.file_name || `document_${msg.message_id}` };
  if (msg.photo && msg.photo.length) {
    const p = msg.photo[msg.photo.length - 1];
    return { kind: 'photo', file: p, name: `photo_${msg.message_id}.jpg` };
  }
  if (msg.voice) return { kind: 'voice', file: msg.voice, name: `voice_${msg.message_id}.ogg` };
  if (msg.audio) return { kind: 'audio', file: msg.audio, name: msg.audio.file_name || `audio_${msg.message_id}.mp3` };
  if (msg.video) return { kind: 'video', file: msg.video, name: msg.video.file_name || `video_${msg.message_id}.mp4` };
  if (msg.video_note) return { kind: 'video_note', file: msg.video_note, name: `video_note_${msg.message_id}.mp4` };
  if (msg.animation) return { kind: 'animation', file: msg.animation, name: msg.animation.file_name || `animation_${msg.message_id}.mp4` };
  if (msg.sticker) return { kind: 'sticker', file: msg.sticker, name: `sticker_${msg.message_id}.webp` };
  return null;
}

async function arsipkanLampiranMasuk(msg) {
  const att = extractAttachment(msg);
  if (!att || !att.file || !att.file.file_id || !msg.chat) return;
  const unique = att.file.file_unique_id || null;
  if (unique && botDb.fileExistsByUniqueId(unique)) return;
  if (Number(att.file.file_size || 0) > 20 * 1024 * 1024) {
    botDb.recordFile({
      chat_id: msg.chat.id, user_id: msg.from && msg.from.id,
      direction: 'in', kind: att.kind,
      file_id: att.file.file_id, file_unique_id: unique,
      file_name: att.name, mime_type: att.file.mime_type,
      size: att.file.file_size, status: 'too-large',
    });
    return;
  }
  const dir = path.join(botDb.FILES_DIR, 'in', String(msg.chat.id), tanggalFolder((msg.date || Date.now() / 1000) * 1000));
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, `${msg.message_id}_${safeFileName(att.name)}`);
  try {
    if (fs.existsSync(target)) return;
    const downloaded = await bot.downloadFile(att.file.file_id, dir);
    if (!downloaded || !fs.existsSync(downloaded)) throw new Error('downloadFile tidak menghasilkan file');
    if (path.resolve(downloaded) !== path.resolve(target)) {
      try { fs.renameSync(downloaded, target); }
      catch(e) { fs.copyFileSync(downloaded, target); try { fs.unlinkSync(downloaded); } catch(e2) {} }
    }
    const hash = sha256File(target);
    const stat = fs.statSync(target);
    botDb.recordFile({
      chat_id: msg.chat.id, user_id: msg.from && msg.from.id,
      direction: 'in', kind: att.kind,
      file_id: att.file.file_id, file_unique_id: unique,
      file_name: att.name, mime_type: att.file.mime_type,
      size: stat.size, local_path: target, sha256: hash, status: 'saved',
    });
  } catch(e) {
    log.warn('ARSIP', `Gagal simpan lampiran ${att.kind}: ${e.message}`);
    botDb.recordFile({
      chat_id: msg.chat.id, user_id: msg.from && msg.from.id,
      direction: 'in', kind: att.kind,
      file_id: att.file.file_id, file_unique_id: unique,
      file_name: att.name, mime_type: att.file.mime_type,
      size: att.file.file_size, status: 'error', meta: { error: e.message },
    });
  }
}

// Arsipkan semua lampiran masuk (foto, dokumen, voice, video, sticker).
// Listener ini didaftarkan lebih dulu agar tetap jalan walau handler utama return.
bot.on('message', (msg) => {
  arsipkanLampiranMasuk(msg).catch((e) => log.warn('ARSIP', e.message));
});

// Semua pengiriman teks dicatat; wrapper tidak mengubah hasil/retry.
const _rawSendMessage = bot.sendMessage.bind(bot);
bot.sendMessage = async (...args) => {
  const result = await _rawSendMessage(...args);
  try { botDb.recordOutgoingMessage(args[0], args[1], args[2], result); } catch(e) {}
  return result;
};

// Semua pengiriman file (backup/laporan/foto) ikut retry saat jaringan putus.
// Buffer/path/file_id aman dikirim ulang; tidak ada stream sekali-pakai di sini.
const _rawSendDocument = bot.sendDocument.bind(bot);
bot.sendDocument = async (...args) => {
  const result = await sendTelegramWithRetry(_rawSendDocument, ...args);
  try { await arsipkanFileKeluar(args[0], args[1], 'document', result, args[3] || {}); } catch(e) {}
  return result;
};
const _rawSendPhoto = bot.sendPhoto.bind(bot);
bot.sendPhoto = async (...args) => {
  const result = await sendTelegramWithRetry(_rawSendPhoto, ...args);
  try { await arsipkanFileKeluar(args[0], args[1], 'photo', result, args[3] || {}); } catch(e) {}
  return result;
};

async function kirim(chatId, text, opts = {}) {
  const MAX_LENGTH = 4000;
  
  try {
    if (!text || text.length <= MAX_LENGTH) {
      const options = { parse_mode: 'Markdown', ...opts };
      const outboxId = botDb.enqueueOutbox(chatId, 'text', { text, options });
      try {
        const result = await sendTelegramMessage(bot.sendMessage.bind(bot), chatId, text, options);
        botDb.markOutbox(outboxId, 'sent');
        return result;
      } catch(err) {
        botDb.markOutbox(outboxId, 'failed', err.message);
        log.error('SEND', err.message);
        return null;
      }
    }
    
    const chunks = splitMessage(text, MAX_LENGTH);
    const total = chunks.length;
    log.info('SEND', `Pesan panjang (${text.length} char) dipecah jadi ${total} bagian`);
    
    let lastResult = null;
    for (let i = 0; i < total; i++) {
      let chunkText = chunks[i];
      const isLast = i === total - 1;
      
      if (total > 1) {
        chunkText = `📄 _Bagian ${i + 1}/${total}_\n──────────────────\n\n` + chunkText;
      }
      
      const chunkOpts = isLast 
        ? { parse_mode: 'Markdown', ...opts }
        : { parse_mode: 'Markdown' };
      
      const outboxId = botDb.enqueueOutbox(chatId, 'text', { text: chunkText, options: chunkOpts });
      try {
        lastResult = await sendTelegramMessage(bot.sendMessage.bind(bot), chatId, chunkText, chunkOpts);
        botDb.markOutbox(outboxId, 'sent');
        if (!isLast) await tunggu(400);
      } catch(err) {
        botDb.markOutbox(outboxId, 'failed', err.message);
        log.error('SEND-CHUNK', `Gagal chunk ${i + 1}/${total}: ${err.message}`);
        break;
      }
    }
    return lastResult;
    
  } catch(err) {
    log.error('SEND', 'Error utama: ' + err.message);
    return null;
  }
}

async function kirimDokumen(chatId, filePath, fileName) {
  try {
    return await bot.sendDocument(chatId, filePath, {}, { filename: fileName });
  } catch(err) {
    log.error('SEND-DOC', err.message);
    return null;
  }
}

// Kirim ulang pesan teks yang sudah masuk outbox tetapi belum sempat
// ditandai terkirim saat proses mati. Batasi agar tidak membanjiri chat.
async function resumeOutbox() {
  try {
    const rows = botDb.pendingOutbox(20);
    const batas = Date.now() - 6 * 60 * 60 * 1000;
    let terkirim = 0;
    for (const row of rows) {
      if (Number(row.created_at) < batas) {
        botDb.markOutbox(row.id, 'expired', 'terlalu lama, tidak dikirim ulang');
        continue;
      }
      let payload;
      try { payload = JSON.parse(row.payload); } catch(e) { botDb.markOutbox(row.id, 'failed', 'payload rusak'); continue; }
      if (!payload || !payload.text) { botDb.markOutbox(row.id, 'failed', 'payload kosong'); continue; }
      try {
        await sendTelegramMessage(bot.sendMessage.bind(bot), row.chat_id, payload.text, payload.options || {});
        botDb.markOutbox(row.id, 'sent');
        terkirim++;
        await tunggu(300);
      } catch(e) {
        botDb.markOutbox(row.id, 'retry', e.message);
      }
    }
    if (terkirim > 0) log.info('OUTBOX', `Pesan tertunda dikirim ulang: ${terkirim}`);
  } catch(e) { log.warn('OUTBOX', 'Gagal resume outbox: ' + e.message); }
}

function backupEnvSecaraAman() {
  try {
    const envPath = path.join(__dirname, '.env');
    const { klasifikasiBackupEnv, diPlatformEnv } = require('./boot/env-backup');
    const putusan = klasifikasiBackupEnv({
      adaFileEnv: fs.existsSync(envPath),
      envPlatform: diPlatformEnv(),
    });
    if (putusan.aksi !== 'backup') {
      if (putusan.level === 'error') log.error('SECURE', putusan.pesan);
      else log.info('SECURE', putusan.pesan);
      return;
    }
    const target = path.join(botDb.SECURE_DIR, 'env.backup');
    fs.mkdirSync(botDb.SECURE_DIR, { recursive: true });
    fs.copyFileSync(envPath, target);
    // Batasi akses: hanya user bot, SYSTEM, dan Administrators.
    const user = process.env.USERNAME || 'rdpadmin';
    try {
      execFileSync('icacls', [botDb.SECURE_DIR, '/inheritance:r', '/grant:r', `${user}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'], { stdio: 'ignore' });
      execFileSync('icacls', [target, '/inheritance:r', '/grant:r', `${user}:F`, '*S-1-5-18:F', '*S-1-5-32-544:F'], { stdio: 'ignore' });
    } catch(e) { log.warn('SECURE', 'ACL backup .env gagal: ' + e.message); }
    const st = fs.statSync(target);
    botDb.recordCredentialMeta({
      name: 'env',
      source_path: envPath,
      backup_path: target,
      size: st.size,
      last_write: st.mtimeMs,
      note: 'Salinan .env dengan ACL ketat; isi mentah TIDAK dimasukkan ke SQLite.',
    });
    log.info('SECURE', 'Backup .env terenkripsi-ACL tersedia di data\\secure (isi tidak dibaca/ditampilkan).');
  } catch(e) { log.warn('SECURE', 'Gagal backup .env: ' + e.message); }
}

function backupDataLokal() {
  try {
    const hasil = botDb.backupDatabase(30);
    if (hasil) log.info('DB', 'Backup database: ' + hasil);
  } catch(e) { log.warn('DB', 'Backup database gagal: ' + e.message); }
}

function imporLogLama() {
  try {
    const files = [
      CONFIG.paths.logs,
      path.join(LOGS_DIR, 'service-out.log'),
      path.join(LOGS_DIR, 'boot-events.log'),
      path.join(LOGS_DIR, 'watchdog-boot.log'),
    ];
    let total = 0;
    for (const f of files) {
      try { total += botDb.importLogFile(f, 'log-import'); } catch(e) {}
    }
    const duplikat = botDb.dedupeEvents();
    if (total > 0) log.info('DB', `Log lama diimpor ke database: ${total} baris` + (duplikat ? `, ${duplikat} duplikat dibersihkan` : ''));
  } catch(e) { log.warn('DB', 'Impor log lama gagal: ' + e.message); }
}

// ════════════════════════════════════════════════════════════════
//   24. UI MESSAGES
// ════════════════════════════════════════════════════════════════

function buildWelcome(userId, userName) {
  const waktu = getWaktu();
  const role = getUserRole(userId);
  
  return `┌─────────────────────────┐
│  🏪 *BOT TOKO PERABOT*
│  ${waktu}, bo'i!
└─────────────────────────┘

👋 Halo *${escapeMd(userName)}* e!
${role}

✨ *Beta bisa bantu apa:*
🔍 Cari barang & harga (5 toko)
🤖 AI Chat pintar
🎙️ Voice note recognition
📸 Scan foto AI
📊 Stock Opname & Laporan
📋 Berita Acara

⚡ *Cara capat:*
Langsung ketik nama barang sa!

📝 *Contoh:*
\`dandang eagle 20\`
\`harga panci di cp\`
\`grosir kompor\`

👇 Pi pilih menu di bawah ni e:`;
}

function buildGuestWelcome(userName, userId) {
  return `🔐 *AKSES TERBATAS*\n${GARIS_TEBAL}\n\n` +
    `👋 Halo *${escapeMd(userName)}* e!\n\n` +
    `Lu balom terverifikasi jadi member e.\n\n` +
    `📝 *Cara minta akses:*\n` +
    `Ketik: \`/request Nama Lengkap\`\n\n` +
    `*Contoh:* \`/request Pak Budi\`\n\n` +
    `🆔 Lu pung Telegram ID: \`${userId}\`\n\n` +
    `Nanti admin yang review lu pung permintaan e.`;
}

// STEMPEL KESEGARAN — satu baris jujur tentang seberapa baru angka harga/stok
// yang sedang ditampilkan. Dipakai di detail barang & daftar hasil pencarian.
// Tujuannya: user TIDAK PERNAH dikelabui — kalau angkanya bukan realtime,
// dia tahu persis berapa umurnya.
function stempelKesegaran(tokoKode) {
  try {
    const b = (tokoKode === 'nk' || tokoKode === 'kefa') ? jembatanToko(tokoKode) : iposBridge;
    if (!b || !b.status) return '';
    const s = b.status();
    if (s.itemSegar) return ''; // realtime → tidak perlu disclaimer
    // Pakai kalimat yang sama dengan /health supaya sebabnya jelas: toko
    // tidak terjangkau vs data berhenti mengalir. Tanpa ini pengguna tidak
    // bisa membedakan "toko tutup" dari "angka kemarin".
    let alasan = null;
    try { alasan = require('./boot/status-jujur').alasanTidakSegar(s); } catch (e) {}
    if (alasan) return '⚠️ _' + alasan + '_\n';
    if (s.umurItemDetik === null || s.umurItemDetik === undefined) return '';
    const u = s.umurItemDetik;
    const teks = u < 120 ? `${u} dtk` : u < 3600 ? `${Math.round(u / 60)} mnt` : `${Math.round(u / 3600)} jam`;
    return `⚠️ _Angka di atas data terakhir ${teks} lalu — sedang disegarkan dari iPos._\n`;
  } catch (e) { return ''; }
}

function buildDetailBarang(item, tokoKode, tipeHarga = 'semua') {
  let msg = `📦 *DETAIL BARANG*\n${GARIS_TEBAL}\n`;
  msg += `🔖 *Kode:* \`${item.kode}\`\n`;
  msg += `📦 *Nama:* ${escapeMd(item.nama)}\n`;
  msg += `🏷️ *Jenis:* ${escapeMd(item.jenis || '-')}\n`;
  msg += `🏗️ *Merek:* ${escapeMd(item.merek || '-')}\n`;
  msg += `📏 *Satuan:* ${escapeMd(item.satuan)}\n`;
  msg += `${GARIS_TEBAL}\n\n`;
  
  if (tokoKode && tokoKode !== 'all') {
    const t = TOKO_LIST.find(x => x.kode === tokoKode);
    item.harga = item.harga || {};
    const h = item.harga[tokoKode];
    // BACKUP-HARGA: bila API toko ini mati, tampilkan stempel data terakhir
    // (harga di bawah = cache terakhir, BUKAN realtime — jangan disangka fresh).
    const mati = (typeof iposMatiSejak === 'function') ? iposMatiSejak(tokoKode) : null;
    if (mati) {
      const b = ambilBackupHarga(tokoKode);
      if (b) msg = headerBackup(b.diambil, String(tokoKode).toUpperCase()) + msg;
      else msg = headerBackup(mati.sejak, String(tokoKode).toUpperCase()) + msg;
    }
    msg += `${t.icon} *${t.nama}*\n`;
    if (!h) {
      // Toko iPos (NK/KEFA): harga nol/missing harus terlihat sebagai "-".
      if (tokoKode === 'nk' || tokoKode === 'kefa') {
        msg += `💵 Ecer: ${formatRp(0)}\n📦 Ambil: ${formatRp(0)}\n📊 Stok: 0 ⚠️\n`;
      } else {
        msg += `⚪ _Tidak ada data harga di toko ini_\n`;
      }
    } else {
      if (tipeHarga === 'grosir') {
        msg += `📦 Ambil (6+): ${formatRp(h.ambil)}\n`;
      } else if (tipeHarga === 'ecer') {
        msg += `💵 Ecer (1-5): ${formatRp(h.ecer)}\n`;
      } else {
        msg += `💵 Ecer: ${formatRp(h.ecer)}\n📦 Ambil: ${formatRp(h.ambil)}\n`;
      }
      msg += `📊 Stok: ${h.stok} ${h.stok > 0 ? '✅' : '⚠️'}`;
      const tglT = (item.lastUpdatedPerToko && item.lastUpdatedPerToko[tokoKode]) || item.lastUpdated || '';
      if (tglT) msg += ` 📅 ${tglT}`;
      msg += `\n`;
      // Jangan pernah tampilkan angka harga/stok tanpa keterangan umurnya
      // ketika datanya bukan realtime.
      msg += stempelKesegaran(tokoKode);
      msg += '\n';
    }
  } else {
    msg += `💰 *HARGA 5 TOKO:*\n\n`;
    let adaToko = false;
    TOKO_LIST.forEach(t => {
      const h = item.harga[t.kode];
      if (!h) return; // barang tidak dijual di toko ini (mis. item baru dari iPos)
      adaToko = true;
      const stokIcon = h.stok > 0 ? '🟢' : '🔴';
      msg += `${stokIcon} *${t.nama}*\n`;
      if (tipeHarga === 'grosir') {
        msg += `   📦 Ambil: ${formatRp(h.ambil)}\n`;
      } else if (tipeHarga === 'ecer') {
        msg += `   💵 Ecer: ${formatRp(h.ecer)}\n`;
      } else {
        msg += `   💵 Ecer: ${formatRp(h.ecer)} | 📦 Ambil: ${formatRp(h.ambil)}\n`;
      }
      const tglP = (item.lastUpdatedPerToko && item.lastUpdatedPerToko[t.kode]) || '';
      msg += `   📊 Stok: ${h.stok} ${item.satuan}${tglP ? ` 📅 ${tglP}` : ''}\n`;
      });
    if (!adaToko) msg += `⚪ _Belum ada data harga_\n`;
  }
  return msg;
}
// ════════════════════════════════════════════════════════════════
//   25. PROSES CARI BARANG (dengan Pagination)
// ════════════════════════════════════════════════════════════════

const HASIL_PER_HALAMAN = 15; // ★ Item per halaman (bisa disesuaikan)

async function segarkanHargaHasil(items, tokoKode) {
  if (!Array.isArray(items) || !tokoKode || tokoKode === 'all') return;
  // GERBANG-HARGA-CARI: toko offline → skip fetch massal (cache + backup
  // yang tampil); toko online → fetch realtime seperti biasa.
  const jaga = (typeof STATUS_TOKO !== 'undefined' && STATUS_TOKO[tokoKode]) ? STATUS_TOKO[tokoKode] : null;
  if (jaga && jaga.online === false) return;
  await Promise.all(items.map((item) => segarkanItemRealtime(tokoKode, item.kode)));
}

async function prosesCari(chatId, userId, keyword, tokoFilter, page = 0) {
  trackSearch(keyword);
  const loading = await kirim(chatId, '🔍 _Sedang mencari di database..._');
  
  const tokoDisebut = deteksiTokoDariTeks(keyword);
  const tipeHarga = detectTipeHarga(keyword);
  const cleanKeyword = bersihkanKeywordDariToko(keyword);
  
  const tokoKode = tokoFilter || (tokoDisebut.length > 0 ? tokoDisebut[0].kode : null);
  
  const results = cariBarang(cleanKeyword);
  await segarkanHargaHasil(results.hasil.length ? results.hasil.slice(0, HASIL_PER_HALAMAN) : (results.saran || []), tokoKode);
  
  try { if (loading) await bot.deleteMessage(chatId, loading.message_id); } catch(e) {}
  
  // === TIDAK ADA HASIL ===
  if (results.hasil.length === 0) {
    if (results.saran && results.saran.length > 0) {
      let msg = `🤔 *Tidak Ditemukan Persis*\n${GARIS_TEBAL}\n\n`;
      msg += `Pencarian: _"${escapeMd(keyword)}"_\n\n`;
      msg += `💡 *Mungkin yang kamu maksud:*\n\n`;
      
      const buttons = [];
      results.saran.forEach((d, i) => {
        msg += `*${i+1}. ${escapeMd(d.nama)}*\n   🔖 \`${d.kode}\`\n\n`;
        buttons.push([{
          text: `${i+1}. ${d.nama}`,
          callback_data: `detail:${d.kode}:${tokoKode || 'all'}`
        }]);
      });
      
      buttons.push([{ text: '🔄 Cari Lagi', callback_data: 'menu:4' }]);
      buttons.push([{ text: '🔙 Menu Utama', callback_data: 'menu:main' }]);
      
      await kirim(chatId, msg, { reply_markup: { inline_keyboard: buttons }});
    } else {
      await kirim(chatId,
        `❌ *Barang tidak ditemukan*\n${GARIS_TEBAL}\n\n` +
        `Pencarian: _${escapeMd(keyword)}_\n\n` +
        `💡 *Tips:*\n• Coba nama lebih spesifik\n• Atau pakai kode barang`,
        { reply_markup: { inline_keyboard: [
          [{ text: '🔄 Cari Lagi', callback_data: 'menu:4' }],
          [{ text: '🔙 Menu Utama', callback_data: 'menu:main' }],
        ]}}
      );
    }
    return;
  }
  
  // === SINGLE RESULT (1 item saja) ===
  if (results.hasil.length === 1) {
    const item = results.hasil[0];
    const buttons = [];
    
    if (!tokoKode) {
      TOKO_LIST.forEach(t => {
        buttons.push([{ text: `${t.icon} Lihat di ${t.nama}`, callback_data: `detail:${item.kode}:${t.kode}` }]);
      });
    }
    buttons.push([{ text: '🔙 Menu Utama', callback_data: 'menu:main' }]);
    
    await kirim(chatId, buildDetailBarang(item, tokoKode || 'all', tipeHarga), {
      reply_markup: { inline_keyboard: buttons }
    });
    return;
  }
  
  // === MULTIPLE RESULTS - dengan PAGINATION ===
  
  // Sort abjad
  const sortedResults = [...results.hasil].sort((a, b) => a.nama.localeCompare(b.nama, 'id'));
  
  // Pagination
  const totalPages = Math.ceil(sortedResults.length / HASIL_PER_HALAMAN);
  const currentPage = Math.max(0, Math.min(page, totalPages - 1));
  const startIdx = currentPage * HASIL_PER_HALAMAN;
  const endIdx = Math.min(startIdx + HASIL_PER_HALAMAN, sortedResults.length);
  const pageItems = sortedResults.slice(startIdx, endIdx);
  
  // Simpan hasil pencarian di session untuk pagination
  updateSesi(userId, {
    lastSearch: {
      keyword: keyword,
      tokoFilter: tokoFilter,
      tokoKode: tokoKode,
      tipeHarga: tipeHarga,
      totalResults: sortedResults.length,
      totalPages: totalPages,
      currentPage: currentPage,
    }
  });
  
  // Build header pesan
  let msg = `🔍 *Ditemukan ${sortedResults.length} barang (A-Z)*\n`;
  if (tokoKode) {
    const t = TOKO_LIST.find(x => x.kode === tokoKode);
    msg += `🏪 ${t.nama}\n`;
  }
  if (totalPages > 1) {
    msg += `📄 Halaman ${currentPage + 1}/${totalPages} (item ${startIdx + 1}-${endIdx})\n`;
  }
  msg += `${GARIS_TEBAL}\n\n`;
  
  // Build list item
  const buttons = [];
  pageItems.forEach((item, i) => {
    const globalIdx = startIdx + i + 1;
    msg += `*${globalIdx}. ${escapeMd(item.nama)}*\n   🔖 \`${item.kode}\`\n`;
    if (tokoKode) {
      const h = item.harga[tokoKode];
      if (h) {
        const harga = tipeHarga === 'grosir' ? h.ambil : h.ecer;
        const tglT = (item.lastUpdatedPerToko && item.lastUpdatedPerToko[tokoKode]) || '';
        const lastUpd = tglT ? ` 📅 ${tglT}` : '';
        msg += `   💰 ${formatRp(harga)} | 📊 ${h.stok} ${h.stok > 0 ? '✅' : '⚠️'}${lastUpd}\n`;
      } else if (tokoKode === 'nk' || tokoKode === 'kefa') {
        msg += `   💰 ${formatRp(0)} | 📊 0 ⚠️\n`;
      } else {
        msg += `   ⚪ _Tidak ada di toko ini_\n`;
      }
    }
    msg += '\n';
    buttons.push([{ 
      text: `${globalIdx}. ${item.nama}`, 
      callback_data: `detail:${item.kode}:${tokoKode || 'all'}` 
    }]);
  });
  
  // ═══ TOMBOL PAGINATION ═══
  if (totalPages > 1) {
    const navRow = [];
    
    // Previous
    if (currentPage > 0) {
      navRow.push({ text: '⬅️ Sebelumnya', callback_data: `caripage:${currentPage - 1}` });
    }
    
    // Info halaman (info only)
    navRow.push({ 
      text: `📄 ${currentPage + 1}/${totalPages}`, 
      callback_data: `caripageinfo` 
    });
    
    // Next
    if (currentPage < totalPages - 1) {
      navRow.push({ text: 'Berikutnya ➡️', callback_data: `caripage:${currentPage + 1}` });
    }
    
    buttons.push(navRow);
    
    // Quick jump (kalau lebih dari 3 halaman)
    if (totalPages > 3) {
      const jumpRow = [];
      if (currentPage > 1) {
        jumpRow.push({ text: '⏮️ Awal', callback_data: `caripage:0` });
      }
      if (currentPage < totalPages - 2) {
        jumpRow.push({ text: 'Akhir ⏭️', callback_data: `caripage:${totalPages - 1}` });
      }
      if (jumpRow.length > 0) buttons.push(jumpRow);
    }
  }
  
  // Tombol aksi
  buttons.push([{ text: '🔄 Cari Lagi', callback_data: 'menu:4' }]);
  buttons.push([{ text: '🔙 Menu Utama', callback_data: 'menu:main' }]);
  
  await kirim(chatId, msg, { reply_markup: { inline_keyboard: buttons }});
}

// ════════════════════════════════════════════════════════════════
//   26. AI CHAT HANDLER - SMART ROUTING (Anti Halusinasi)
// ════════════════════════════════════════════════════════════════

// Deteksi intent: apakah ini pertanyaan barang/harga/stok?
function deteksiIntentBarang(text) {
  const low = text.toLowerCase().trim();
  
  // ★ FILTER DULU: Kalau jelas-jelas pertanyaan NON-PRODUK, skip
  const nonProductPatterns = [
    /\b(siapa|kapan|dimana|apa itu|apa sih|mengapa|kenapa|bagaimana)\b/i,
    /\b(presiden|menteri|gubernur|walikota|bupati|raja|ratu|pemimpin)\b/i,
    /\b(kurs|dolar|dollar|euro|yen|rupiah|mata uang|exchange)\b/i,
    /\b(cuaca|hujan|cerah|mendung|gempa|tsunami)\b/i,
    /\b(berita|news|terkini|terbaru|update|informasi)\b/i,
    /\b(jokowi|prabowo|gibran|megawati|sby)\b/i,
    /\b(pemilu|pilkada|pilpres|politik|partai)\b/i,
    /\b(piala dunia|olimpiade|liga|sepak bola)\b/i,
    /\b(film|musik|lagu|artis|aktor|aktris|drakor|anime)\b/i,
    /\b(covid|vaksin|pandemi|virus|penyakit)\b/i,
    /\b(blockchain|crypto|bitcoin|ethereum|saham|ihsg)\b/i,
    /\b(saya capek|aku capek|sedih|galau|stres|happy|senang)\b/i,
    /\b(cerita|curhat|sharing|dengerin)\b/i,
    /\b(makan apa|minum apa|lagi ngapain|sedang apa)\b/i,
    /\b(siang|malam|pagi|sore) (kak|sis|bro)\b/i,
    /^(halo|hai|hi|hello|hey|p)\b/i,
  ];
  
  for (const pattern of nonProductPatterns) {
    if (pattern.test(low)) {
      return { isProduct: false, confidence: 'high', reason: 'pertanyaan umum/sapaan' };
    }
  }
  
  // 1. Ada kode barang? (NN00001, KS00456, dll)
  if (/\b[a-z]{2,5}\d{2,6}\b/i.test(low)) {
    return { isProduct: true, confidence: 'high', reason: 'kode barang' };
  }
  
  // 2. ★ NEW: Pattern generik "SINGKATAN + ANGKA" (contoh: DLP 21, LP 15, GK 200)
  // Ini pattern umum untuk nama produk dengan singkatan
  if (/\b[a-z]{2,4}\s*\d{1,4}\b/i.test(low) && low.length <= 30) {
    // Cek panjang total pesan (kalau pendek, kemungkinan besar nama barang)
    const wordCount = low.split(/\s+/).length;
    if (wordCount <= 5) {
      return { isProduct: true, confidence: 'high', reason: 'pattern singkatan+angka' };
    }
  }
  
  // 3. Kata kunci EXPLISIT cek harga/stok BARANG
  const eksplisitProduk = [
    'cek harga', 'cek stok', 'stok', 'harga',
    'cari barang', 'cari produk',
    'harga ecer', 'harga grosir',
    'ada barang', 'ada produk',
  ];
  
  for (const kw of eksplisitProduk) {
    if (low.includes(kw)) {
      return { isProduct: true, confidence: 'high', reason: 'eksplisit: ' + kw };
    }
  }
  
  // 4. Cek harga grosir/ecer
  if (/\b(grosir|ecer)\b/i.test(low)) {
    return { isProduct: true, confidence: 'high', reason: 'tipe harga' };
  }
  
  // 5. Nama brand + angka (eagle 20, cosmos 200, dll)
  const brands = [
    'eagle', 'cosmos', 'niko', 'miyako', 'maxim', 'philips', 'sharp', 
    'panasonic', 'sanken', 'sony', 'toshiba', 'tefal', 'oxone', 'maspion',
    'sunflask', 'elephant', 'amazon', 'apolly', 'flamboyan', 'ferona',
    'hock', 'rinnai', 'quantum', 'todachi', 'yamaha', 'polytron',
    'signora', 'lock&lock', 'tupperware', 'oneida', 'stanley',
    'kirin', 'denpoo', 'aqua', 'modena', 'electrolux', 'lg',
    'samsung', 'daikin', 'artugo', 'kris', 'kenwood',
  ];
  for (const brand of brands) {
    if (low.includes(brand)) {
      return { isProduct: true, confidence: 'high', reason: 'merek: ' + brand };
    }
  }
  
  // 6. Nama kategori barang
  const kategoriBarang = [
    'panci', 'dandang', 'wajan', 'kompor', 'rice cooker', 'magic com', 'magic',
    'dispenser', 'setrika', 'kipas', 'kasur', 'bed set', 'lemari', 'meja',
    'rak', 'piring', 'gelas', 'sendok', 'garpu', 'teko', 'termos', 'blender',
    'mixer', 'oven', 'microwave', 'kulkas', 'pisau', 'talenan',
    'baskom', 'ember', 'galon', 'tempat sampah', 'sapu', 'pel', 'sikat',
    'kursi', 'meja makan', 'lemari', 'karpet', 'tikar', 'handuk',
    'kompor gas', 'kompor listrik', 'water heater', 'exhaust', 'blower',
    'tempat kue', 'tempat sampah', 'tempat sendok', 'rak piring',
    'sendok makan', 'garpu makan', 'pisau dapur',
  ];
  
  for (const kat of kategoriBarang) {
    if (low.includes(kat)) {
      if (/\d+/.test(low)) {
        return { isProduct: true, confidence: 'high', reason: 'barang + ukuran: ' + kat };
      }
      if (/\b(harga|stok|cek|cari|ada|berapa)\b/.test(low)) {
        return { isProduct: true, confidence: 'high', reason: 'barang + tanya: ' + kat };
      }
      return { isProduct: true, confidence: 'medium', reason: 'nama barang: ' + kat };
    }
  }
  
  // 7. ★ NEW: Kata pendek yang bukan sapaan/kata umum → kemungkinan nama barang
  const wordCount = low.split(/\s+/).length;
  const isPendek = low.length <= 20 && wordCount <= 3;
  const bukanKalimat = !/\b(saya|aku|kamu|dia|mereka|kita|adalah|itu|ini|dan|atau|tapi|karena|jika)\b/i.test(low);
  const adaHuruf = /[a-z]/i.test(low);
  const adaAngkaAtauKode = /\d|[A-Z]{2,}/.test(text);
  
  if (isPendek && bukanKalimat && adaHuruf && adaAngkaAtauKode) {
    return { isProduct: true, confidence: 'medium', reason: 'pattern nama barang pendek' };
  }
  
  return { isProduct: false, confidence: 'high', reason: 'bukan produk' };
}

// Deteksi: apakah ini lanjutan dari pertanyaan barang sebelumnya?
function deteksiLanjutanBarang(text, memory) {
  if (!memory || memory.length === 0) return null;
  
  const low = text.toLowerCase().trim();
  
  // Pesan terakhir bot
  const lastBotMsg = [...memory].reverse().find(m => m.role === 'assistant');
  // Pesan user sebelum sekarang
  const userMessages = memory.filter(m => m.role === 'user');
  const lastUserMsg = userMessages[userMessages.length - 1];
  
  if (!lastUserMsg) return null;
  
  // Pattern lanjutan:
  // "cek harganya" / "harganya berapa" / "stoknya gimana" / "ada di toko lain?"
  const lanjutanPatterns = [
    'harga', 'harganya', 'stok', 'stoknya', 'berapa', 'ada di',
    'ditemukan', 'mau pesan', 'beli', 'order', 'cek toko lain',
    'di toko lain', 'cabang lain', 'grosir', 'ecer', 'ambil'
  ];
  
  const adaPatternLanjutan = lanjutanPatterns.some(p => low.includes(p));
  
  if (adaPatternLanjutan) {
    // Cek apakah pesan user sebelumnya tentang barang
    const sebelumProduct = deteksiIntentBarang(lastUserMsg.content);
    if (sebelumProduct.isProduct) {
      // Ambil nama barang dari pesan sebelumnya
      return {
        isLanjutan: true,
        contextBarang: lastUserMsg.content,
      };
    }
  }
  
  return null;
}

async function prosesAI(chatId, userId, pertanyaan) {
  trackChat(userId, pertanyaan, 'ai');
  
  try { await bot.sendChatAction(chatId, 'typing'); } catch(e) {}
  
  const nama = getNama(userId) || 'Kakak';
  const low = pertanyaan.toLowerCase().trim();
  
  // ═══ COMMAND KHUSUS ═══
  if (low === 'reset chat' || low === 'lupakan' || low === 'mulai lagi' || low === 'clear memory') {
    clearMemory(userId);
    await kirim(chatId, 
      `Oke kak ${escapeMd(nama)}, aku reset memori ngobrol kita ya 🔄\n\nMulai dari awal lagi nih! Mau ngobrol apa? 😊`
    );
    return;
  }
  
  if (low === 'lihat memory' || low === 'show memory') {
    const memory = getChatMemory(userId);
    if (memory.length === 0) {
      await kirim(chatId, `Belum ada percakapan tersimpan kak 😊`);
      return;
    }
    let m = `🧠 *Memori Percakapan*\n${GARIS_TIPIS}\n\n`;
    memory.slice(-5).forEach((msg) => {
      const role = msg.role === 'user' ? '👤 Kamu' : '🤖 Aku';
      m += `${role}: _${msg.content.substring(0, 80)}${msg.content.length > 80 ? '...' : ''}_\n\n`;
    });
    m += `\nTotal: ${memory.length} pesan tersimpan`;
    await kirim(chatId, m);
    return;
  }
  
  // ═══ ROUTER PINTAR ═══
  
  // 1. Cek lanjutan dari pertanyaan barang sebelumnya
  const memory = getChatMemory(userId);
  const lanjutan = deteksiLanjutanBarang(pertanyaan, memory);
  
  if (lanjutan && lanjutan.isLanjutan) {
    log.info('AI-ROUTER', `Lanjutan dari: "${lanjutan.contextBarang.substring(0, 30)}"`);
    const queryGabungan = `${lanjutan.contextBarang} ${pertanyaan}`;
    await prosesCari(chatId, userId, queryGabungan, null);
    addToMemory(userId, 'user', pertanyaan);
    addToMemory(userId, 'assistant', `[Sistem mencari: ${queryGabungan}]`);
    return;
  }
  
  // 2. Deteksi intent barang (yang sudah diperbaiki)
  const intent = deteksiIntentBarang(pertanyaan);
  log.info('AI-ROUTER', `Intent: ${intent.isProduct ? 'PRODUK' : 'NON-PRODUK'} (${intent.confidence}) - ${intent.reason}`);
  
  // 3. Confidence HIGH untuk PRODUK → langsung cari
  if (intent.isProduct && intent.confidence === 'high') {
    await prosesCari(chatId, userId, pertanyaan, null);
    addToMemory(userId, 'user', pertanyaan);
    addToMemory(userId, 'assistant', `[Sistem mencari barang: ${pertanyaan}]`);
    return;
  }
  
   // 4. Confidence MEDIUM → LANGSUNG CARI (tidak perlu tanya)
  // Karena user kasih input singkat, kemungkinan besar itu memang nama barang
  if (intent.isProduct && intent.confidence === 'medium') {
    log.info('AI-ROUTER', `Medium confidence → langsung cari: "${pertanyaan}"`);
    await prosesCari(chatId, userId, pertanyaan, null);
    addToMemory(userId, 'user', pertanyaan);
    addToMemory(userId, 'assistant', `[Sistem mencari barang: ${pertanyaan}]`);
    return;
  }
  
  // 5. NON-PRODUK → ngobrol natural dengan AI (with web search jika perlu)

  const result = await chatAINatural(userId, pertanyaan, nama);
  
  if (result?.jawaban) {
    const delay = Math.min(result.jawaban.length * 25, 2000);
    await tunggu(delay);
    
    let finalResponse = result.jawaban;
    
    if (result.webUsed) {
      finalResponse += `\n\n_💡 Info dari internet_`;
    }
    
    // Cek apakah AI bilang "bentar aku cek" → berarti AI kira ini produk
    const aiTriggersSearch = /\b(bentar|sebentar|tunggu|wait)\b.*(cek|cari|carikan|check|lihat).*(database|sistem|data|stok|toko)/i.test(result.jawaban) 
      || /(cek|cari|carikan|check|lihat).*(database|sistem|data|stok|toko).*(ya|dulu)/i.test(result.jawaban)
      || /\bbentar\b.*(kak|ya|dulu)/i.test(result.jawaban.toLowerCase().substring(0, 100));
    
    await kirim(chatId, finalResponse);
    
    // ★ Kalau AI bilang mau cek, LANGSUNG trigger pencarian
    if (aiTriggersSearch) {
      log.info('AI-TRIGGER', `AI meminta cari: "${pertanyaan}"`);
      await tunggu(800);
      await prosesCari(chatId, userId, pertanyaan, null);
    }
  } else {
    const fallbackResponses = [
      `Hmm, aku lagi blank nih kak 😅 Coba tanya lagi?`,
      `Aduh maaf, lagi loading 🤖💭 Coba lagi ya?`,
      `Lho, kok aku gak bisa mikir 😆 Coba ulang kak`,
    ];
    const random = fallbackResponses[Math.floor(Math.random() * fallbackResponses.length)];
    await kirim(chatId, random);
  }
}

// ════════════════════════════════════════════════════════════════
//   27. STOCK OPNAME HANDLER (Lengkap + Tambah Barang Baru + Foto)
// ════════════════════════════════════════════════════════════════

function kbSOAktif() {
  return { inline_keyboard: [
    [
      { text: '👥 User Lain', callback_data: 'so:userlain' },
      { text: '📊 Review', callback_data: 'so:review' },
    ],
    [
      { text: '📦 Pindah Rak', callback_data: 'so:pindahrak' },
      { text: '✏️ Edit Rak', callback_data: 'so:editrak' },
    ],
    [
      { text: '➕ Tambah Barang Baru', callback_data: 'so:tambahbaru' },
    ],
    [
      { text: '📊 Export Gabungan', callback_data: 'so:exportgabungan' },
      { text: '✅ Selesai', callback_data: 'so:selesai' },
    ],
    [
      { text: '🔙 Kembali', callback_data: 'so:kembali' },
    ],
  ]};
}

// Tombol batal standar untuk pesan SO yang tidak pakai kbSOAktif()
const KB_KEMBALI_SO = { inline_keyboard: [[{ text: '🔙 Kembali', callback_data: 'so:kembali' }]] };

function tampilkanBarangPilihan(item, tokoKode, userId, rakAktif, namaPetugasSaya) {
  const h = item.harga[tokoKode] || { stok: 0 }; // barang baru dari iPos bisa tak ada di toko ini
  
  let m = `📦 *Barang ditemukan!*\n${GARIS_TEBAL}\n`;
  m += `🔖 ${item.kode}\n📦 ${escapeMd(item.nama)}\n📏 ${item.satuan}\n💻 Stok Sistem: ${h.stok}\n`;
  
  if (userId || namaPetugasSaya) {
    const infoLain = formatInfoBarangDiRakLain(tokoKode, item.kode, rakAktif, userId, namaPetugasSaya);
    if (infoLain) m += infoLain;
  }
  
  const totalAll = getTotalBarangSemuaRak(tokoKode, item.kode);
  if (totalAll.total > 0) {
    m += `\n📊 *Total semua rak:*\n`;
    if (totalAll.totalFisik > 0) m += `   🏪 Fisik: ${totalAll.totalFisik}\n`;
    if (totalAll.totalGudang > 0) m += `   🏭 Gudang: ${totalAll.totalGudang}\n`;
    m += `   📦 TOTAL: ${totalAll.total}\n`;
    
    const selisih = totalAll.total - h.stok;
    const icon = selisih === 0 ? '✅' : selisih > 0 ? '➕' : '➖';
    m += `   ${icon} Selisih: ${selisih}\n`;
  }
  
  m += `${GARIS_TEBAL}\n\n💬 *Ketik:*\n• \`TOKO 15\` — stok fisik toko\n• \`GUDANG 20\` — stok gudang`;
  return m;
}

// SO realtime: fetch 1 item dari API iPos toko tsb (cp/nk/kefa) → terapkan ke DATA_BARANG.
// null = API mati/tidak ada → caller pakai stok cache terakhir. CP dibungkus {data}, lain telanjang (ditangani bridge).
// BACKUP-HARGA: tiap sukses catat waktu + snapshot harga toko tsb (dipakai
// sebagai "data terakhir" saat API mati — TIDAK menimpa data fresh).
const WAKTU_SUKSES_IPOS = { cp: 0, nk: 0, kefa: 0 };
// GERBANG-HARGA: cek STATUS_TOKO (hasil penjaga 30-detik) dulu.
// Offline = SKIP fetch (pasti gagal & lambat) → langsung null agar caller
// pakai cache + backup lokal. Online/null = fetch API realtime instant.
// Backup offline TIDAK PERNAH mengganggu toko yang sedang online: gerbang
// ini per-tokoKode, tidak menyentuh toko lain.
async function segarkanItemRealtime(tokoKode, kode) {
  const bridge = (tokoKode === 'nk' || tokoKode === 'kefa') ? jembatanToko(tokoKode) : iposBridge;
  if (!bridge?.ambilItem) return null;
  try {
    const jaga = (typeof STATUS_TOKO !== 'undefined' && STATUS_TOKO[tokoKode]) ? STATUS_TOKO[tokoKode] : null;
    if (jaga && jaga.online === false) return null; // toko mati → cache + backup
    const live = await bridge.ambilItem(kode);
    if (!live) return null;
    bridge.terapkan(DATA_BARANG, live);
    // catat momen sukses (murah, tanpa I/O) — snapshot file dilakukan timer
    // 10-menit agar tidak membebani request user.
    WAKTU_SUKSES_IPOS[tokoKode] = Date.now();
    return DATA_BARANG.find((d) => String(d.kode).toUpperCase() === String(kode).toUpperCase()) || null;
  } catch (e) { return null; }
}
// API toko dianggap MATI bila penjaga 30-detik menandainya offline
// (= fetch laporan gagal = API atau DB-nya mati), atau tidak ada fetch
// sukses > 3 menit (atau bridge offline).
function iposMatiSejak(tokoKode) {
  const bridge = (tokoKode === 'nk' || tokoKode === 'kefa') ? jembatanToko(tokoKode) : iposBridge;
  try {
    const jaga = (typeof STATUS_TOKO !== 'undefined' && STATUS_TOKO[tokoKode]) ? STATUS_TOKO[tokoKode] : null;
    const st = bridge && bridge.status ? bridge.status() : null;
    const suksesTerakhir = WAKTU_SUKSES_IPOS[tokoKode] || 0;
    const sinkronTerakhir = (st && st.lastSync) || 0;
    const terakhir = Math.max(suksesTerakhir, sinkronTerakhir, (jaga && jaga.terakhirOk) || 0);
    if (jaga && jaga.online === false && terakhir) {
      return { sejak: terakhir, diamMs: Date.now() - terakhir, err: jaga.err || (st && st.lastError) };
    }
    if (!terakhir) return null; // belum pernah sukses — belum bisa vonis mati
    const diam = Date.now() - terakhir;
    if (diam > 3 * 60 * 1000) return { sejak: terakhir, diamMs: diam, err: st && st.lastError };
    if (st && st.online === false && diam > 60 * 1000) return { sejak: terakhir, diamMs: diam, err: st && st.lastError };
    return null;
  } catch (e) { return null; }
}

async function tampilkanBarangPilihanLive(item, tokoKode, userId, rakAktif, namaPetugasSaya) {
  const fresh = await segarkanItemRealtime(tokoKode, item.kode);
  return tampilkanBarangPilihan(fresh || item, tokoKode, userId, rakAktif, namaPetugasSaya);
}

async function handleStockOpnameMode(chatId, userId, message, session) {
  const low = (message || '').toLowerCase().trim();
  const tokoKode = session.tokoKode;
  const namaToko = NAMA_TOKO[tokoKode];
  
  if (!session.soInfo) {
    session.soInfo = { petugas: [], rakHistory: [], rakAktif: null, jamMulaiAktif: null };
    updateSesi(userId, { soInfo: session.soInfo });
  }
  if (!session.soData) {
    session.soData = { fisik: {}, gudang: {} };
    updateSesi(userId, { soData: session.soData });
  }
  const soInfo = session.soInfo;
  const soData = session.soData;
  
  if (low === 'batal' || low === '/batal') {
    if (typeof leaveSesiSO === 'function') leaveSesiSO(tokoKode, userId);
    resetSesi(userId);
    await kirim(chatId, '✅ Stock opname dibatalkan.', { reply_markup: kbMainMenu(userId) });
    return;
  }
  
  // ════════ WIZARD SETUP ════════
  
  if (session.soSetupStep === 'petugas') {
    if (!message || message.length < 2) return kirim(chatId, '⚠️ Minimal 2 karakter.');
    // Samakan ejaan ke nama yang sudah pernah ada: "dimas" -> "Dimas".
    // Tanpa ini laporan Excel memecah satu orang jadi dua baris petugas.
    const daftarAda = getDaftarPetugasSO(tokoKode);
    const petugas = message.split(',')
      .map(n => samakanNamaPetugas(n, daftarAda))
      .filter(n => n.length >= 2);
    if (!petugas.length) return kirim(chatId, '⚠️ Contoh: `Budi` atau `Budi, Sari`');
    
    soInfo.petugas = petugas;
    updateSesi(userId, { soInfo, soSetupStep: 'rak' });
    
    const existingRacks = Object.keys(getAllRacks(tokoKode));
    let rakMsg = `✅ *Petugas:* ${petugas.join(', ')}\n${GARIS_TIPIS}\n\n📦 *STEP 2/3: Pilih/Buat Rak*\n\n`;
    
    if (existingRacks.length > 0) {
      rakMsg += `📚 *Rak yang sudah ada:*\n`;
      const buttons = [];
      existingRacks.forEach((rak, i) => {
        const items = Object.keys(getBarangDiRak(tokoKode, rak)).length;
        rakMsg += `${i+1}. ${rak} (${items} barang)\n`;
        buttons.push([{ text: `📦 ${rak} (${items} barang)`, callback_data: `so:pilihrak:${rak}` }]);
      });
      buttons.push([{ text: '🆕 Buat Rak Baru', callback_data: 'so:rakbaru' }]);
      buttons.push([{ text: '🔙 Kembali', callback_data: 'so:kembali' }]);
      rakMsg += `\n💡 *3 cara input rak:*\n   1. Pilih dari tombol\n   2. 📸 Kirim FOTO barcode rak\n   3. Ketik nama manual`;
      await kirim(chatId, rakMsg, { reply_markup: { inline_keyboard: buttons }});
    } else {
      rakMsg += `💡 *2 cara input rak:*\n   1. 📸 Kirim FOTO barcode rak\n   2. Ketik manual\n\n*Contoh:* \`Rak A1\``;
      await kirim(chatId, rakMsg, { reply_markup: KB_KEMBALI_SO });
    }
    return;
  }
  
  if (session.soSetupStep === 'rak' || session.soSetupStep === 'rak_input') {
    if (!message || message.length < 2) return kirim(chatId, '⚠️ Nama rak minimal 2 karakter.');
    soInfo.rakAktif = message.trim();
    updateSesi(userId, { soInfo, soSetupStep: 'jam' });
    
    const jamSekarang = getJamSekarang();
    await kirim(chatId,
      `✅ *Rak:* ${escapeMd(soInfo.rakAktif)}\n${GARIS_TIPIS}\n\n` +
      `⏰ *STEP 3/3: Jam Mulai*\n\nFormat: \`HH:MM\`\n\n💡 Atau ketik *sekarang* (${jamSekarang})`,
      { reply_markup: KB_KEMBALI_SO }
    );
    return;
  }
  
  if (session.soSetupStep === 'jam') {
    let jamMulai = '';
    if (low === 'sekarang' || low === 'now') {
      jamMulai = getJamSekarang();
    } else {
      const match = message.trim().match(/^(\d{1,2})[:.](\d{2})$/);
      if (!match) return kirim(chatId, '⚠️ Contoh: `08:30` atau `sekarang`');
      const jam = parseInt(match[1]), menit = parseInt(match[2]);
      if (jam < 0 || jam > 23 || menit < 0 || menit > 59) return kirim(chatId, '⚠️ Jam 0-23, menit 0-59.');
      jamMulai = `${String(jam).padStart(2,'0')}:${String(menit).padStart(2,'0')}`;
    }
    
    soInfo.jamMulaiAktif = jamMulai;
    updateSesi(userId, { soInfo, soSetupStep: null });
    
    const namaPetugas = soInfo.petugas[0] || getNama(userId) || 'User';
    joinSesiSO(tokoKode, userId, namaPetugas, soInfo.petugas, soInfo.rakAktif, jamMulai);
    
    const usersLain = Object.entries(getAllUsersAktif(tokoKode))
      .filter(([uid]) => String(uid) !== String(userId));
    
    let infoLain = '';
    if (usersLain.length > 0) {
      infoLain = `\n\n👥 *USER LAIN SEDANG SO:*\n──────────────────\n`;
      usersLain.forEach(([, info], i) => {
        infoLain += `${i+1}. *${info.nama}* di *${info.rakAktif}* (mulai ${info.jamMulai})\n`;
      });
    }
    
    const existingItems = Object.keys(getBarangDiRak(tokoKode, soInfo.rakAktif)).length;
    let infoRak = '';
    if (existingItems > 0) {
      infoRak = `\n📊 Rak ini sudah punya *${existingItems}* jenis barang (dari user lain/sebelumnya).\n`;
    }
    
    await kirim(chatId,
      `🎉 *SETUP SELESAI!*\n${GARIS_TEBAL}\n\n` +
      `🏦 ${namaToko}\n👥 ${soInfo.petugas.join(', ')}\n` +
      `📦 Rak: *${escapeMd(soInfo.rakAktif)}*\n` +
      `⏰ Mulai: *${jamMulai}*\n` +
      infoRak + infoLain +
      `\n${GARIS_TEBAL}\n\n📝 *INPUT BARANG:*\nKetik nama/kode → pilih → \`TOKO 15\` / \`GUDANG 20\`\n\n` +
      `*Perintah:* review | userlain | pindahrak | editrak | tambahbaru | selesai | batal`,
      { reply_markup: kbSOAktif() }
    );
    return;
  }
  
  // ════════ PINDAH RAK ════════
  
  if (session.soSetupStep === 'pindahrak_namabaru' || session.soSetupStep === 'rak_input_pindah') {
    if (!message || message.length < 2) return kirim(chatId, '⚠️ Nama rak minimal 2 karakter.');
    soInfo.rakAktif = message.trim();
    updateSesi(userId, { soInfo, soSetupStep: null });
    updateUserRakSO(tokoKode, userId, soInfo.rakAktif);
    
    const existingItems = Object.keys(getBarangDiRak(tokoKode, soInfo.rakAktif)).length;
    await kirim(chatId,
      `✅ *Pindah ke: ${escapeMd(soInfo.rakAktif)}*\n${GARIS_TIPIS}\n` +
      (existingItems > 0 ? `📊 Rak ini sudah punya ${existingItems} jenis barang.\n` : '🆕 Rak baru, kosong.\n') +
      `\n📝 Lanjutkan input barang...`,
      { reply_markup: kbSOAktif() }
    );
    return;
  }
  
  // ════════ EDIT ITEM QTY ════════
  
  if (session.soEditMode) {
    const editInfo = session.soEditInfo;
    
    if (low === 'hapus' || low === 'delete') {
      hapusItemSO(tokoKode, editInfo.rak, editInfo.kode);
      updateSesi(userId, { soEditMode: false, soEditInfo: null });
      await kirim(chatId, `🗑️ *Barang dihapus dari ${editInfo.rak}!*`, { reply_markup: kbSOAktif() });
      return;
    }
    
    const match = message.trim().match(/^([+-]?)(\d+)$/);
    if (!match) {
      await kirim(chatId,
        `⚠️ Ketik angka baru, atau:\n• \`+5\` untuk tambah 5\n• \`-3\` untuk kurangi 3\n• \`0\` atau \`hapus\` untuk hapus`
      );
      return;
    }
    
    const sign = match[1];
    const angka = parseInt(match[2]);
    
    const entries = getBarangDiRak(tokoKode, editInfo.rak)[editInfo.kode]?.entries || [];
    const entryIdx = editInfo.entryIndex || 0;
    
    if (entryIdx >= entries.length) {
      updateSesi(userId, { soEditMode: false, soEditInfo: null });
      await kirim(chatId, '⚠️ Entry tidak ditemukan.', { reply_markup: kbSOAktif() });
      return;
    }
    
    let newQty;
    if (sign === '+') newQty = entries[entryIdx].qty + angka;
    else if (sign === '-') newQty = Math.max(0, entries[entryIdx].qty - angka);
    else newQty = angka;
    
    editQtyItemSO(tokoKode, editInfo.rak, editInfo.kode, entryIdx, newQty);
    updateSesi(userId, { soEditMode: false, soEditInfo: null });
    
    const item = DATA_BARANG.find(d => d.kode === editInfo.kode);
    let namaBarang = item?.nama || editInfo.kode;
    if (editInfo.kode.startsWith('NEW_')) {
      const baru = getBarangBaruSO(tokoKode).find(b => b.kode === editInfo.kode);
      if (baru) namaBarang = baru.nama;
    }
    
    if (newQty <= 0) {
      await kirim(chatId, `🗑️ *${escapeMd(namaBarang)}* dihapus dari ${editInfo.rak}!`, { reply_markup: kbSOAktif() });
    } else {
      const totalAll = getTotalBarangSemuaRak(tokoKode, editInfo.kode);
      await kirim(chatId,
        `✅ *Qty diubah!*\n${GARIS_TIPIS}\n` +
        `📦 ${escapeMd(namaBarang)}\n📍 ${editInfo.rak}\n` +
        `📊 Qty baru: *${newQty}*\n📊 Total semua rak: *${totalAll.total}*`,
        { reply_markup: kbSOAktif() }
      );
    }
    return;
  }
  
  // ════════ TAMBAH BARANG BARU (Tidak Ada di Database) ════════
  
  if (low === 'tambahbaru' || low === 'tambah barang' || low === 'barang baru' || low === 'add item') {
    updateSesi(userId, { soTambahBaruStep: 'nama' });
    await kirim(chatId,
      `➕ *TAMBAH BARANG BARU*\n${GARIS_TEBAL}\n\n` +
      `📦 Rak: *${soInfo.rakAktif}*\n\n` +
      `Barang ini TIDAK ADA di database/Excel.\n` +
      `Data akan dicatat sebagai barang baru di laporan SO.\n\n` +
      `📝 *STEP 1/3: Nama Barang*\n\n` +
      `Ketik nama barang lengkap:\n\n` +
      `*Contoh:*\n` +
      `• \`RAK PIRING STAINLESS 3 SUSUN\`\n` +
      `• \`TEMPAT BUMBU KACA SET 6\`\n\n` +
      `Ketik *batal* untuk keluar.`,
      { reply_markup: KB_KEMBALI_SO }
    );
    return;
  }
  
  if (session.soTambahBaruStep === 'nama') {
    if (low === 'batal' || low === '/batal') {
      updateSesi(userId, { soTambahBaruStep: null, soBaruNama: null });
      await kirim(chatId, '✅ Dibatalkan.', { reply_markup: kbSOAktif() });
      return;
    }
    
    if (!message || message.length < 3) {
      await kirim(chatId, '⚠️ Nama barang minimal 3 karakter.');
      return;
    }
    
    const namaBarang = message.trim().toUpperCase();
    
    const existing = DATA_BARANG.find(d => 
      d.nama === namaBarang || d.nama.includes(namaBarang) || namaBarang.includes(d.nama)
    );
    
    if (existing) {
      await kirim(chatId,
        `⚠️ *Barang mirip ditemukan di database:*\n\n` +
        `📦 ${escapeMd(existing.nama)}\n🔖 \`${existing.kode}\`\n\n` +
        `Mau pakai barang ini atau tetap tambah baru?`,
        { reply_markup: { inline_keyboard: [
          [{ text: `✅ Pakai "${existing.nama.substring(0, 30)}"`, callback_data: `so:pick:${existing.kode}` }],
          [{ text: '➕ Tetap Tambah Baru', callback_data: 'so:konfirmtambahbaru' }],
          [{ text: '🔙 Kembali', callback_data: 'so:kembali' }],
        ]}}
      );
      
      updateSesi(userId, { soBaruNama: namaBarang });
      return;
    }
    
    updateSesi(userId, { soBaruNama: namaBarang, soTambahBaruStep: 'qty' });
    
    await kirim(chatId,
      `✅ *Nama: ${escapeMd(namaBarang)}*\n${GARIS_TIPIS}\n\n` +
      `📝 *STEP 2/3: Jumlah Barang*\n\n` +
      `Ketik seperti biasa:\n` +
      `• \`TOKO 15\` — stok di toko/rak\n` +
      `• \`GUDANG 20\` — stok di gudang\n\n` +
      `📍 Rak: ${soInfo.rakAktif}`,
      { reply_markup: KB_KEMBALI_SO }
    );
    return;
  }
  
  if (session.soTambahBaruStep === 'qty') {
    if (low === 'batal' || low === '/batal') {
      updateSesi(userId, { soTambahBaruStep: null, soBaruNama: null });
      await kirim(chatId, '✅ Dibatalkan.', { reply_markup: kbSOAktif() });
      return;
    }
    
    const parsedQty = parseInputJenisQty(message);
    if (!parsedQty) {
      const angka = message.replace(/[^0-9]/g, '');
      if (angka) {
        await kirim(chatId, `⚠️ Ketik:\n• \`TOKO ${angka}\`\n• \`GUDANG ${angka}\``);
        return;
      }
      await kirim(chatId, '⚠️ Format: `TOKO 15` atau `GUDANG 20`');
      return;
    }
    
    const jumlah = parsedQty.qty;
    const jenisKey = parsedQty.jenis;
    const namaBarang = session.soBaruNama;
    const namaPetugas = soInfo.petugas[0] || getNama(userId) || 'User';
    
    const kodeBaru = `NEW_${Date.now().toString(36).toUpperCase()}`;
    
    // Simpan ke shared items (agar muncul di semua sheet Excel)
    tambahInputSO(tokoKode, soInfo.rakAktif, kodeBaru, userId, namaPetugas, jumlah, jenisKey);
    
    // Simpan info barang baru ke shared data (untuk sheet Barang Baru + Excel)
    tambahBarangBaruSO(tokoKode, {
      kode: kodeBaru,
      nama: namaBarang,
      rak: soInfo.rakAktif,
      jenis: jenisKey,
      qty: jumlah,
      petugas: namaPetugas,
      jam: getJamSekarang(),
      fotoFileId: null,
    });
    
    updateSesi(userId, { 
      soTambahBaruStep: 'foto',
      soBaruKode: kodeBaru,
      soBaruQty: jumlah,
      soBaruJenis: jenisKey,
    });
    
    await kirim(chatId,
      `✅ *Barang baru tersimpan!*\n${GARIS_TEBAL}\n\n` +
      `📦 *${escapeMd(namaBarang)}*\n` +
      `🔖 Kode: \`${kodeBaru}\` _(temporary)_\n` +
      `📍 Rak: ${soInfo.rakAktif}\n` +
      `${jenisKey === 'fisik' ? '🏪' : '🏭'} ${jenisKey.toUpperCase()}: ${jumlah}\n` +
      `👤 ${namaPetugas}\n\n` +
      `${GARIS_TIPIS}\n\n` +
      `📸 *STEP 3/3: Foto Barang (Opsional)*\n\n` +
      `Kirim FOTO barang untuk dokumentasi.\n` +
      `Foto akan MUNCUL di Excel!\n\n` +
      `Atau ketik *skip* untuk lewati.`,
      { reply_markup: { inline_keyboard: [
        [{ text: '⏭️ Skip Foto', callback_data: 'so:skipfoto' }],
        [{ text: '🔙 Kembali Input', callback_data: 'so:kembali' }],
      ]}}
    );
    return;
  }
  
  if (session.soTambahBaruStep === 'foto') {
    if (low === 'skip' || low === 'lewat' || low === 'lanjut') {
      updateSesi(userId, { soTambahBaruStep: null, soBaruNama: null, soBaruKode: null });
      const totalBaru = getBarangBaruSO(tokoKode).length;
      await kirim(chatId,
        `✅ *Barang baru ditambahkan tanpa foto*\n\n📦 Total barang baru di SO: *${totalBaru}*\n\n💬 Lanjutkan input barang atau pilih:`,
        { reply_markup: kbSOAktif() }
      );
      return;
    }
    
    await kirim(chatId, '📸 Kirim foto barang, atau ketik *skip* untuk lewati.', { reply_markup: KB_KEMBALI_SO });
    return;
  }
  
  // ════════ COMMANDS ════════
  
  if (low === 'userlain' || low === 'lihatuser') {
    const usersAktif = getAllUsersAktif(tokoKode);
    const userLainList = Object.entries(usersAktif).filter(([uid]) => String(uid) !== String(userId));
    
    if (!userLainList.length) {
      return kirim(chatId, `👥 Hanya kamu yang SO di ${namaToko} saat ini.`, { reply_markup: KB_KEMBALI_SO });
    }
    
    let m = `👥 *USER AKTIF SO DI ${namaToko}*\n${GARIS_TEBAL}\n\n`;
    userLainList.forEach(([, info], i) => {
      const lastMin = Math.floor((Date.now() - info.lastActive) / 60000);
      const st = lastMin < 5 ? '🟢' : lastMin < 15 ? '🟡' : '🔴';
      m += `${i+1}. ${st} *${info.nama}* di *${info.rakAktif}*\n   ⏰ Mulai: ${info.jamMulai} | Aktif ${lastMin < 1 ? 'baru saja' : lastMin + 'm lalu'}\n\n`;
    });
    
    await kirim(chatId, m, { reply_markup: kbSOAktif() });
    return;
  }
  
  if (low === 'pindahrak' || low === 'pindah rak' || low === 'ganti rak') {
    const existingRacks = Object.keys(getAllRacks(tokoKode));
    const buttons = [];
    existingRacks.forEach(rak => {
      if (rak === soInfo.rakAktif) return;
      const items = Object.keys(getBarangDiRak(tokoKode, rak)).length;
      buttons.push([{ text: `📦 ${rak} (${items} barang)`, callback_data: `so:pilihrak:${rak}` }]);
    });
    buttons.push([{ text: '🆕 Buat Rak Baru', callback_data: 'so:rakbaru' }]);
    buttons.push([{ text: '🔙 Kembali', callback_data: 'so:kembali' }]);
    
    await kirim(chatId,
      `📦 *PINDAH RAK*\n${GARIS_TEBAL}\n\nRak aktif: *${escapeMd(soInfo.rakAktif)}*\n\n💡 *3 cara pindah:*\n   1. Pilih tombol\n   2. 📸 Kirim FOTO barcode rak\n   3. Buat rak baru + ketik`,
      { reply_markup: { inline_keyboard: buttons }}
    );
    return;
  }
  
  if (low === 'editrak' || low === 'edit rak') {
    const existingRacks = Object.keys(getAllRacks(tokoKode));
    if (!existingRacks.length) return kirim(chatId, '⚠️ Belum ada rak.');
    
    const buttons = [];
    existingRacks.forEach(rak => {
      const items = Object.keys(getBarangDiRak(tokoKode, rak)).length;
      buttons.push([{ text: `✏️ ${rak} (${items} barang)`, callback_data: `so:editrak:${rak}:0` }]);
    });
    buttons.push([{ text: '🔙 Kembali', callback_data: 'so:kembali' }]);
    
    await kirim(chatId, `✏️ *EDIT RAK*\nPilih rak yang ingin diedit:`, { reply_markup: { inline_keyboard: buttons }});
    return;
  }
  
  if (low === 'review') {
    const gabungan = getSOGabunganData(tokoKode);
    const allRacks = getAllRacks(tokoKode);
    const allKodes = new Set([...Object.keys(gabungan.fisik), ...Object.keys(gabungan.gudang)]);
    const barangBaru = getBarangBaruSO(tokoKode);
    
    let m = `👁️ *REVIEW SO - ${namaToko}*\n${GARIS_TEBAL}\n\n`;
    m += `📦 Rak aktif: *${soInfo.rakAktif}*\n`;
    m += `📚 Total rak: ${Object.keys(allRacks).length}\n\n`;
    
    Object.entries(allRacks).forEach(([rakName, rackData], i) => {
      const itemCount = Object.keys(rackData.items || {}).length;
      const isAktif = rakName === soInfo.rakAktif;
      m += `${i+1}. ${isAktif ? '📍' : '📦'} *${rakName}* — ${itemCount} barang ${isAktif ? '(AKTIF)' : ''}\n`;
    });
    
    m += `\n${GARIS_TIPIS}\n`;
    
    if (allKodes.size > 0) {
      const allItems = [];
      // Peta sekali saja - hindari find berulang yang memblokir event loop
      const petaReview = new Map(DATA_BARANG.map(d => [String(d.kode).toUpperCase(), d]));
      allKodes.forEach(kode => {
        if (kode.startsWith('NEW_')) return; // Skip barang baru, tampilkan terpisah
        const item = petaReview.get(String(kode).toUpperCase());
        const nama = item?.nama || kode;
        const satuan = item?.satuan || '';
        const sistem = item?.harga[tokoKode]?.stok || 0;
        const fisik = gabungan.fisik[kode] || 0;
        const gudang = gabungan.gudang[kode] || 0;
        const total = fisik + gudang;
        const selisih = total - sistem;
        allItems.push({ kode, nama, satuan, sistem, fisik, gudang, total, selisih });
      });
      
      allItems.sort((a, b) => a.nama.localeCompare(b.nama, 'id'));

      // SO realtime: segarkan stok sistem 20 item tampil dari API iPos toko tsb (paralel).
      // Gagal/API mati → pakai stok cache terakhir (sync ≤30 dtk). ponytail: batched penuh kalau perlu.
      const tampil = allItems.slice(0, 20);
      try {
        const segar = await Promise.all(tampil.map((d) => segarkanItemRealtime(tokoKode, d.kode)));
        segar.forEach((it, i) => {
          if (!it) return;
          const s = Number(it.harga?.[tokoKode]?.stok) || 0;
          tampil[i].sistem = s;
          tampil[i].selisih = tampil[i].total - s;
        });
      } catch (e) {}

      if (allItems.length > 0) {
        m += `📋 *DAFTAR BARANG (A-Z):*\n${GARIS_TIPIS}\n\n`;
        tampil.forEach((d, i) => {
          const statusIcon = d.selisih === 0 ? '✅' : d.selisih > 0 ? '➕' : '➖';
          m += `*${i+1}. ${escapeMd(d.nama)}*\n   🔖 \`${d.kode}\`\n`;
          m += `   💻 Sistem: ${d.sistem}`;
          if (d.fisik > 0) m += ` | 🏪 ${d.fisik}`;
          if (d.gudang > 0) m += ` | 🏭 ${d.gudang}`;
          m += ` | 📦 Total: ${d.total} ${statusIcon} ${d.selisih === 0 ? '' : (d.selisih > 0 ? '+' : '') + d.selisih}\n\n`;
        });
        if (allItems.length > 20) m += `_... +${allItems.length - 20} lainnya_\n\n`;
        
        const kurang = allItems.filter(d => d.selisih < 0).length;
        const lebih = allItems.filter(d => d.selisih > 0).length;
        const sesuai = allItems.filter(d => d.selisih === 0).length;
        
        m += `${GARIS_TEBAL}\n📊 *RINGKASAN:*\n`;
        m += `   📦 Total: ${allItems.length} barang\n`;
        m += `   ✅ Sesuai: ${sesuai} | ➕ Lebih: ${lebih} | ➖ Kurang: ${kurang}\n`;
      }
    } else {
      m += `\n_Belum ada barang diinput._\n`;
    }
    
    // Barang baru
    if (barangBaru.length > 0) {
      m += `\n🆕 *BARANG BARU (${barangBaru.length} item):*\n${GARIS_TIPIS}\n`;
      m += `_(Tidak ada di database Excel)_\n\n`;
      barangBaru.forEach((b, i) => {
        m += `${i+1}. *${escapeMd(b.nama)}*\n`;
        m += `   📍 ${b.rak} | ${b.jenis === 'fisik' ? '🏪' : '🏭'} ${b.jenis}: ${b.qty}\n`;
        m += `   👤 ${b.petugas} | ⏰ ${b.jam}\n`;
        m += `   📸 ${b.fotoFileId ? 'Ada foto ✅' : 'Tanpa foto'}\n\n`;
      });
    }
    
    await kirim(chatId, m, {
      reply_markup: { inline_keyboard: [
        [{ text: '📊 Export Excel Gabungan', callback_data: 'so:exportgabungan' }],
        [{ text: '✏️ Edit Rak', callback_data: 'so:editrak' }],
        [{ text: '➕ Tambah Barang Baru', callback_data: 'so:tambahbaru' }],
        [{ text: '✅ Selesai SO', callback_data: 'so:selesai' }],
        [{ text: '🔙 Lanjut Input', callback_data: 'so:kembali' }],
      ]}
    });
    return;
  }
  
  if (low === 'selesai' || low === 'done') {
    await kirim(chatId,
      `🤔 *Selesai Stock Opname?*\n${GARIS_TEBAL}\n\nPilih:`,
      { reply_markup: { inline_keyboard: [
        [{ text: '📊 Export & Keluar (Saya Saja)', callback_data: 'so:selesaisaya' }],
        [{ text: '📊 Export Gabungan Semua User', callback_data: 'so:exportgabungan' }],
        [{ text: '🔙 Kembali Input', callback_data: 'so:kembali' }],
      ]}}
    );
    return;
  }
  
  // ════════ INPUT QTY BARANG BIASA ════════
  
  if (session.pendingBarangKode) {
    const kode = session.pendingBarangKode;
    const itemCache = DATA_BARANG.find(d => d.kode === kode);
    if (!itemCache) { updateSesi(userId, { pendingBarangKode: null }); return; }
    const item = await segarkanItemRealtime(tokoKode, kode) || itemCache;
    
    const parsedQty = parseInputJenisQty(message);
    if (!parsedQty) {
      const angka = message.replace(/[^0-9]/g, '');
      if (angka) return kirim(chatId, `⚠️ Ketik:\n• \`TOKO ${angka}\`\n• \`GUDANG ${angka}\``);
      return;
    }
    
    const jumlah = parsedQty.qty;
    const jenisKey = parsedQty.jenis;
    const namaPetugas = soInfo.petugas[0] || getNama(userId) || 'User';
    
    tambahQtyItemSO(tokoKode, soInfo.rakAktif, kode, userId, namaPetugas, jumlah, jenisKey);
    updateSesi(userId, { pendingBarangKode: null });
    
    const totalAll = getTotalBarangSemuaRak(tokoKode, kode);
    const stockSistem = item.harga[tokoKode]?.stok || 0;
    const selisih = totalAll.total - stockSistem;
    const statusIcon = selisih === 0 ? '✅' : selisih > 0 ? '➕' : '➖';
    
    let msgK = `✅ *Tersimpan!*\n${GARIS_TEBAL}\n`;
    msgK += `📦 ${escapeMd(item.nama)}\n📍 ${soInfo.rakAktif} | ${jenisKey === 'fisik' ? '🏪' : '🏭'} ${jenisKey} +${jumlah}\n`;
    msgK += `👤 ${namaPetugas} ⏰ ${getJamSekarang()}\n\n`;
    
    if (totalAll.raks.length > 1) {
      msgK += `📊 *Per rak:*\n`;
      totalAll.raks.forEach(r => {
        msgK += `   📦 ${r.rak}: 🏪 ${r.totalFisik} 🏭 ${r.totalGudang} = ${r.total}\n`;
      });
      msgK += '\n';
    }
    
    msgK += `💻 Sistem: ${stockSistem}\n📊 Total Opname: ${totalAll.total}\n${statusIcon} Selisih: ${selisih}\n`;
    
    await kirim(chatId, msgK, { reply_markup: kbSOAktif() });
    return;
  }
  
  // ════════ CARI BARANG ════════
  
  if (message && message.length >= 2) {
    const exactItem = DATA_BARANG.find(d => d.kode === message.trim().toUpperCase());
    if (exactItem) {
      updateSesi(userId, { pendingBarangKode: exactItem.kode });
      await kirim(chatId, await tampilkanBarangPilihanLive(exactItem, tokoKode, userId, soInfo.rakAktif, soInfo.petugas?.[0] || getNama(userId)), { reply_markup: KB_KEMBALI_SO });
      return;
    }

    const hasil = cariBarang(message);
    if (hasil.hasil.length === 1) {
      updateSesi(userId, { pendingBarangKode: hasil.hasil[0].kode });
      await kirim(chatId, await tampilkanBarangPilihanLive(hasil.hasil[0], tokoKode, userId, soInfo.rakAktif, soInfo.petugas?.[0] || getNama(userId)), { reply_markup: KB_KEMBALI_SO });
      return;
    }
    
    if (hasil.hasil.length > 0) {
      const sortedHasil = [...hasil.hasil].sort((a, b) => a.nama.localeCompare(b.nama, 'id'));
      let m = `🔍 *${sortedHasil.length} ditemukan (A-Z):*\n${GARIS_TEBAL}\n\n`;
      const buttons = [];
      sortedHasil.slice(0, 10).forEach((d, i) => {
        const totalAll = getTotalBarangSemuaRak(tokoKode, d.kode);
        const adaDiTempatlain = totalAll.total > 0;
        m += `*${i+1}. ${escapeMd(d.nama)}*\n   🔖 \`${d.kode}\` | Sistem: ${d.harga[tokoKode]?.stok || 0}`;
        if (adaDiTempatlain) m += ` | SO: ${totalAll.total}`;
        m += '\n\n';
        buttons.push([{
          text: `${adaDiTempatlain ? '⚠️ ' : ''}${i+1}. ${d.nama}`,
          callback_data: `so:pick:${d.kode}`
        }]);
      });
      buttons.push([{ text: '➕ Tambah Barang Baru (Tidak Ada di List)', callback_data: 'so:tambahbaru' }]);
      buttons.push([{ text: '🔙 Kembali', callback_data: 'so:kembali' }]);
      await kirim(chatId, m, { reply_markup: { inline_keyboard: buttons }});
      return;
    }
    
    // Tidak ada hasil sama sekali → tawarkan tambah baru
    await kirim(chatId, 
      `❌ "${message}" tidak ditemukan di database.\n\n💡 Mau tambah sebagai *barang baru*?`,
      { reply_markup: { inline_keyboard: [
        [{ text: '➕ Ya, Tambah Barang Baru', callback_data: 'so:tambahbaru' }],
        [{ text: '🔍 Cari Lagi', callback_data: 'so:kembali' }],
      ]}}
    );
  }
}
// ════════════════════════════════════════════════════════════════
//   28. BERITA ACARA HANDLER
// ════════════════════════════════════════════════════════════════

function parseBAInput(sectionNo, text) {
  const parts = text.split('|').map(p => p.trim());
  if (sectionNo === 1 || sectionNo === 2 || sectionNo === 3) {
    if (parts.length < 2) return null;
    if (!parts[0] || !parts[1]) return null;
    return { nama: parts[0], qty: parts[1], keterangan: parts[2] || '' };
  }
  if (sectionNo === 4) {
    if (parts.length < 5) return null;
    return { noNota: parts[0], namaBarang: parts[1], qty: parts[2], namaBarangTukar: parts[3], qtyTukar: parts[4], keterangan: parts[5] || '' };
  }
  if (sectionNo === 5) {
    if (parts.length < 4) return null;
    return { namaBarang: parts[0], qtyNota: parts[1], fisikMasuk: parts[2], qtyMasuk: parts[3], keterangan: parts[4] || '' };
  }
  if (sectionNo === 6) {
    if (parts.length < 4) return null;
    return { namaBarang: parts[0], qtyAwal: parts[1], rubahKoreksi: parts[2], qtyKoreksi: parts[3], keterangan: parts[4] || '' };
  }
  return null;
}

async function handleBeritaAcaraMode(chatId, userId, message, session) {
  const low = (message || '').toLowerCase().trim();
  const tokoKode = session.tokoKode;
  const namaToko = NAMA_TOKO[tokoKode];
  const baData = session.baData;
  
  if (low === 'batal' || low === '/batal') {
    resetSesi(userId);
    await kirim(chatId, '✅ Berita Acara dibatalkan.', { reply_markup: kbMainMenu(userId) });
    return;
  }
  
  if (low === 'kembali' || low === 'menu') {
    updateSesi(userId, { baSection: null });
    await kirim(chatId, 
      `📋 *MENU BERITA ACARA*\n🏦 ${namaToko}\n🆔 ${baData.nomorBA}`,
      { reply_markup: kbBaSection(baData) }
    );
    return;
  }
  
  if (low === 'review') {
    const sections = [
      { no: 1, title: '📥 PENAMBAHAN STOK KASIR', field: 'penambahanKasir' },
      { no: 2, title: '➕ PENYESUAIAN TAMBAH', field: 'penyesuaianTambah' },
      { no: 3, title: '➖ PENYESUAIAN KURANGI', field: 'penyesuaianKurang' },
      { no: 4, title: '🔄 SALAH KETIK/RETUR', field: 'salahKetikRetur' },
      { no: 5, title: '📦 BARANG MASUK', field: 'barangMasuk' },
      { no: 6, title: '✏️ DICORET GUDANG', field: 'dicoretGudang' },
    ];
    
    let m = `📊 *REVIEW BERITA ACARA*\n🏦 ${namaToko}\n🆔 ${baData.nomorBA}\n${GARIS_TEBAL}\n\n`;
    let total = 0;
    sections.forEach(s => {
      const items = baData[s.field] || [];
      if (items.length === 0) return;
      total += items.length;
      m += `${s.title} (${items.length})\n`;
      items.slice(0, 3).forEach((item, i) => {
        const nama = item.nama || item.namaBarang || '-';
        m += `${i+1}. ${escapeMd(nama.substring(0, 35))}\n`;
      });
      if (items.length > 3) m += `_... +${items.length - 3}_\n`;
      m += '\n';
    });
    if (total === 0) m += '_Belum ada data_';
    else m += `${GARIS_TEBAL}\n📊 TOTAL: ${total} item`;
    
    await kirim(chatId, m, {
      reply_markup: { inline_keyboard: [[
        { text: '✅ Selesai', callback_data: 'ba:selesai' },
        { text: '🔙 Menu BA', callback_data: 'ba:menu' },
      ]]}
    });
    return;
  }
  
  if (low === 'selesai' || low === 'export') {
    const total = ['penambahanKasir','penyesuaianTambah','penyesuaianKurang','salahKetikRetur','barangMasuk','dicoretGudang']
      .reduce((sum, f) => sum + (baData[f]?.length || 0), 0);
    
    if (total === 0) {
      await kirim(chatId, '⚠️ Belum ada data. Input dulu!');
      return;
    }
    
    await kirim(chatId, '📊 _Membuat Excel..._');
    try {
      const excelPath = await generateExcelBA(baData, tokoKode, namaToko);
      await bot.sendDocument(chatId, excelPath, {}, {
        filename: `${baData.nomorBA}_${tokoKode.toUpperCase()}.xlsx`,
      });
      simpanBeritaAcara(tokoKode, baData);
      try { fs.unlinkSync(excelPath); } catch(e) {}
      resetSesi(userId);
      await kirim(chatId, `✅ *Berita Acara selesai!*\n🆔 ${baData.nomorBA}\n📥 File Excel terkirim.`, { reply_markup: kbMainMenu(userId) });
    } catch(err) {
      log.error('BA-EXCEL', err.message);
      await kirim(chatId, '❌ Gagal buat Excel: ' + err.message);
    }
    return;
  }
  
  // BA Scan Keterangan Input
  if (session.baInputKeterangan && session.baScanPending) {
    const sectionField = {
      1: 'penambahanKasir', 2: 'penyesuaianTambah', 3: 'penyesuaianKurang',
    }[session.baSection];
    
    if (!sectionField) return;
    
    const idx = session.baScanIndex;
    const item = session.baScanPending[idx];
    const keterangan = message.toLowerCase().trim() === 'skip' ? '' : message.trim();
    
    if (!session.baData[sectionField]) session.baData[sectionField] = [];
    session.baData[sectionField].push({
      nama: item.nama,
      qty: `${item.qty} ${item.satuan}`,
      keterangan: keterangan,
    });
    
    const nextIdx = idx + 1;
    
    if (nextIdx < session.baScanPending.length) {
      const nextItem = session.baScanPending[nextIdx];
      updateSesi(userId, { baData: session.baData, baScanIndex: nextIdx });
      
      await kirim(chatId,
        `✅ Tersimpan: ${escapeMd(item.nama.substring(0, 30))}\n${GARIS_TIPIS}\n\n` +
        `📝 *Item ${nextIdx + 1} dari ${session.baScanPending.length}:*\n` +
        `📦 ${escapeMd(nextItem.nama)}\n📊 ${nextItem.qty} ${nextItem.satuan}\n\n` +
        `💬 Ketik keterangan atau *skip*`
      );
      return;
    }
    
    const totalScan = session.baScanPending.length;
    updateSesi(userId, {
      baData: session.baData,
      baScanPending: null,
      baScanIndex: 0,
      baInputKeterangan: null,
    });
    
    await kirim(chatId,
      `🎉 *Selesai input keterangan!*\n${GARIS_TEBAL}\n\n` +
      `✅ ${totalScan} item tersimpan ke section ${session.baSection}\n` +
      `📊 Total section: *${session.baData[sectionField].length} item*`,
      { reply_markup: { inline_keyboard: [[
        { text: '🔙 Menu BA', callback_data: 'ba:menu' },
        { text: '📊 Review', callback_data: 'ba:review' },
      ]]}}
    );
    return;
  }
  
  // Input data section manual
  if (session.baSection && message) {
    const sectionField = {
      1: 'penambahanKasir', 2: 'penyesuaianTambah', 3: 'penyesuaianKurang',
      4: 'salahKetikRetur', 5: 'barangMasuk', 6: 'dicoretGudang',
    }[session.baSection];
    
    const parsed = parseBAInput(session.baSection, message);
    if (!parsed) {
      await kirim(chatId, `⚠️ *Format salah*\n\nGunakan \`|\` sebagai pemisah.\nLihat format dengan klik tombol section.`);
      return;
    }
    
    if (!baData[sectionField]) baData[sectionField] = [];
    baData[sectionField].push(parsed);
    updateSesi(userId, { baData });
    
    let k = `✅ *Item tersimpan!*\n${GARIS_TIPIS}\n`;
    Object.entries(parsed).forEach(([key, val]) => { if (val) k += `${key}: ${val}\n`; });
    k += `${GARIS_TIPIS}\n📊 Total section: *${baData[sectionField].length}*`;
    
    await kirim(chatId, k, {
      reply_markup: { inline_keyboard: [[
        { text: '🔙 Menu BA', callback_data: 'ba:menu' },
        { text: '📊 Review', callback_data: 'ba:review' },
      ]]}
    });
  }
}

// ════════════════════════════════════════════════════════════════
//   29. WIZARD HARGA HANDLER
// ════════════════════════════════════════════════════════════════

async function kirimMintaFotoHarga(chatId, stepIdx, namaToko, hargaData) {
  const KATEGORI = [
    { key: 'baru', label: 'BARANG BARU', icon: '🆕' },
    { key: 'naik', label: 'BARANG NAIK HARGA', icon: '📈' },
    { key: 'turun', label: 'BARANG TURUN HARGA', icon: '📉' },
  ];
  const cat = KATEGORI[stepIdx];
  if (!cat) return;
  
  const currentList = hargaData[cat.key] || [];
  let m = `🤖 *INPUT LAPORAN HARGA*\n🏦 ${namaToko}\n${GARIS_TEBAL}\n`;
  m += `📊 Step ${stepIdx + 1}/3\n\n${cat.icon} *${cat.label}*\n\n`;
  m += `📸 Kirim FOTO atau ketik manual (1 nama per baris)\n`;
  if (currentList.length > 0) {
    m += `\n✅ Sudah terisi (${currentList.length}):\n`;
    currentList.slice(0, 5).forEach(item => m += `• ${toTitleCase(item)}\n`);
  }
  
  await kirim(chatId, m, {
    reply_markup: { inline_keyboard: [
      [{ text: '⏭️ Skip Kategori', callback_data: 'harga:lanjut' }],
      [{ text: '✅ Selesai Sekarang', callback_data: 'harga:selesai' }],
      [{ text: '🔙 Batal', callback_data: 'menu:main' }],
    ]}
  });
}

async function finalisasiLaporanHarga(chatId, userId, hargaData, namaToko, kemarin) {
  const total = (hargaData.baru?.length || 0) + (hargaData.naik?.length || 0) + (hargaData.turun?.length || 0);
  if (total === 0) {
    await kirim(chatId, '⚠️ Tidak ada data!');
    resetSesi(userId);
    return;
  }
  
  if (!namaToko || namaToko === 'undefined') {
    const session = getSesi(userId);
    namaToko = NAMA_TOKO[session.toko] || NAMA_TOKO[session.tokoKode] || 'Toko';
  }
  
  const laporan = genLapHargaDariData(hargaData, namaToko, kemarin);
  
  await kirim(chatId, 
    `📄 *Laporan siap!*\n${GARIS_TEBAL}\n\n` +
    `🏪 ${namaToko}\n` +
    `📦 Baru: ${hargaData.baru?.length || 0}\n` +
    `📈 Naik: ${hargaData.naik?.length || 0}\n` +
    `📉 Turun: ${hargaData.turun?.length || 0}`
  );
  
  await kirim(chatId, laporan);
  resetSesi(userId);
  await tunggu(1500);
  await kirim(chatId, '✅ *Laporan harga selesai!*', { reply_markup: kbMainMenu(userId) });
}

async function handleHargaMode(chatId, userId, message, imageBuffer, session) {
  const low = (message || '').toLowerCase().trim();
  let namaToko = NAMA_TOKO[session.toko] || NAMA_TOKO[session.tokoKode];
  
  if (!namaToko) {
    await kirim(chatId, '⚠️ Session error. Mulai ulang.', { reply_markup: kbMainMenu(userId) });
    resetSesi(userId);
    return;
  }
  
  const kemarin = session.kemarin || false;
  const hargaData = session.hargaData || { baru: [], naik: [], turun: [] };
  
  if (low === 'batal' || low === '/batal') {
    resetSesi(userId);
    await kirim(chatId, '✅ Dibatalkan.', { reply_markup: kbMainMenu(userId) });
    return;
  }
  
  // MODE GABUNG
  if (session.hargaMode === 'GABUNG') {
    if (low === 'selesai') {
      await finalisasiLaporanHarga(chatId, userId, hargaData, namaToko, kemarin);
      return;
    }
    
    if (!imageBuffer) {
      await kirim(chatId, `📸 Kirim 1 foto berisi semua kategori barang.\n\n🏪 ${namaToko}\n\nKetik *batal* untuk keluar.`);
      return;
    }
    
    await kirim(chatId, '🤖 _Sedang scan semua kategori (bisa 30-60 detik)..._');
    
    try {
      const promptGabung = `Kamu AI yang ahli baca foto laporan toko perabot.

⚠️ INSTRUKSI WAJIB:
- Baca SEMUA barang di foto dengan TELITI
- JANGAN TERPOTONG! Kalau ada 50 barang, tulis SEMUA 50 barang
- JANGAN tulis "dan lain-lain" atau "dst"

Kelompokkan barang menjadi 3 kategori:

---baru---
- Nama Barang 1
- (tulis SEMUA barang baru)

---naik---
- Nama Barang 1
- (tulis SEMUA barang naik)

---turun---
- Nama Barang 1
- (tulis SEMUA barang turun)

ATURAN:
- Hanya tulis NAMA BARANG (tanpa harga)
- Awali "- " (dash spasi)
- Kategori kosong tetap tulis header
- Title Case nama barang
- Singkatan/kode HURUF BESAR

Sekarang baca SEMUA isi foto:`;
      
      const aiText = await analisaGambarBuffer(imageBuffer, promptGabung);
      
      const hasilParse = { baru: [], naik: [], turun: [] };
      let mode = null;
      aiText.split('\n').forEach(line => {
        const tr = line.trim();
        const lo = tr.toLowerCase();
        if (lo.includes('---baru---') || lo === 'baru' || lo === 'baru:') { mode = 'baru'; return; }
        if (lo.includes('---naik---') || lo === 'naik' || lo === 'naik:') { mode = 'naik'; return; }
        if (lo.includes('---turun---') || lo === 'turun' || lo === 'turun:') { mode = 'turun'; return; }
        if (mode && tr) {
          const item = tr.replace(/^[-*•]\s*/, '').trim();
          if (item && item.length > 2 && !item.toLowerCase().includes('dst') && !item.toLowerCase().includes('dan lain')) {
            hasilParse[mode].push(item);
          }
        }
      });
      
      const totalItem = hasilParse.baru.length + hasilParse.naik.length + hasilParse.turun.length;
      if (totalItem === 0) {
        await kirim(chatId, '⚠️ Tidak ada barang terdeteksi. Coba foto lebih jelas.');
        return;
      }
      
      updateSesi(userId, { hargaData: hasilParse });
      
      await kirim(chatId,
        `✅ *Scan selesai!*\n🏪 ${namaToko}\n🆕 Baru: ${hasilParse.baru.length}\n📈 Naik: ${hasilParse.naik.length}\n📉 Turun: ${hasilParse.turun.length}\n📦 Total: ${totalItem} item`
      );
      
      const rekap = genLapHargaDariData(hasilParse, namaToko, kemarin);
      await kirim(chatId, rekap);
      
      await kirim(chatId, '💡 Ketik *selesai* untuk simpan atau kirim foto lagi.',
        { reply_markup: { inline_keyboard: [[
          { text: '✅ Selesai & Simpan', callback_data: 'harga:selesai' },
          { text: '🔙 Batal', callback_data: 'menu:main' },
        ]]}}
      );
    } catch(err) {
      log.error('HARGA_GABUNG', err.message);
      await kirim(chatId, '❌ Gagal scan: ' + err.message);
    }
    return;
  }
  
  // MODE PER KATEGORI
  const KATEGORI = ['baru', 'naik', 'turun'];
  const NAMA_KAT = { baru: 'BARANG BARU', naik: 'BARANG NAIK HARGA', turun: 'BARANG TURUN HARGA' };
  const hargaStepIdx = session.hargaStepIdx || 0;
  
  if (hargaStepIdx >= KATEGORI.length) {
    await finalisasiLaporanHarga(chatId, userId, hargaData, namaToko, kemarin);
    return;
  }
  
  const currentKat = KATEGORI[hargaStepIdx];
  
  if (low === 'selesai') {
    await finalisasiLaporanHarga(chatId, userId, hargaData, namaToko, kemarin);
    return;
  }
  
  if (low === 'lanjut' || low === 'skip') {
    const nextIdx = hargaStepIdx + 1;
    updateSesi(userId, { hargaStepIdx: nextIdx });
    if (nextIdx >= KATEGORI.length) {
      await finalisasiLaporanHarga(chatId, userId, hargaData, namaToko, kemarin);
    } else {
      await kirimMintaFotoHarga(chatId, nextIdx, namaToko, hargaData);
    }
    return;
  }
  
  // Proses foto per kategori
  if (imageBuffer) {
    await kirim(chatId, `📸 _Sedang scan ${NAMA_KAT[currentKat]} (bisa 30-60 detik)..._\n🏪 ${namaToko}`);
    try {
      const prompt = SCAN_PROMPTS[`barang_${currentKat}_only`];
      const aiText = await analisaGambarBuffer(imageBuffer, prompt);
      const listBaru = parseListBarang(aiText);
      
      if (listBaru.length === 0) {
        await kirim(chatId, '⚠️ Tidak ada barang terdeteksi. Coba foto lebih jelas atau ketik *lanjut*.');
        return;
      }
      
      const listLama = hargaData[currentKat] || [];
      const itemBaru = [];
      listBaru.forEach(item => {
        if (!listLama.some(x => x.toLowerCase() === item.toLowerCase())) {
          listLama.push(item);
          itemBaru.push(item);
        }
      });
      hargaData[currentKat] = listLama;
      updateSesi(userId, { hargaData });
      
      let m = `✅ *Berhasil Scan!*\n🏪 ${namaToko}\n${NAMA_KAT[currentKat]}\n📦 Baru: ${itemBaru.length} | Total: ${listLama.length}\n\n`;
      m += `*Sampel ${Math.min(itemBaru.length, 10)} item baru:*\n`;
      itemBaru.slice(0, 10).forEach(item => m += `• ${toTitleCase(item)}\n`);
      if (itemBaru.length > 10) m += `_... +${itemBaru.length - 10} item lainnya_\n`;
      
      await kirim(chatId, m, {
        reply_markup: { inline_keyboard: [
          [{ text: '📸 Tambah Foto Lagi (kategori ini)', callback_data: 'harga:samekat' }],
          [{ text: '⏭️ Lanjut Kategori Berikutnya', callback_data: 'harga:lanjut' }],
          [{ text: '✅ Selesai Semua', callback_data: 'harga:selesai' }],
        ]}
      });
    } catch(err) {
      await kirim(chatId, '❌ Gagal scan: ' + err.message);
    }
    return;
  }
  
  // Input manual
  if (message && message.length > 2) {
    const listLama = hargaData[currentKat] || [];
    const itemBaru = [];
    message.split('\n').forEach(line => {
      const item = line.trim().replace(/^[-*•]\s*/, '').trim();
      if (item && item.length > 2 && !listLama.some(x => x.toLowerCase() === item.toLowerCase())) {
        listLama.push(item);
        itemBaru.push(item);
      }
    });
    
    if (itemBaru.length === 0) {
      await kirim(chatId, '⚠️ Tidak ada item baru.');
      return;
    }
    
    hargaData[currentKat] = listLama;
    updateSesi(userId, { hargaData });
    await kirim(chatId, `✅ *${itemBaru.length} item ditambahkan!*\n🏪 ${namaToko}\nTotal ${NAMA_KAT[currentKat]}: ${listLama.length}`, {
      reply_markup: { inline_keyboard: [[
        { text: '⏭️ Lanjut Kategori', callback_data: 'harga:lanjut' },
        { text: '✅ Selesai Semua', callback_data: 'harga:selesai' },
      ]]}
    });
  }
}

// ════════════════════════════════════════════════════════════════
//   30. WIZARD LAPORAN PENJUALAN (SCAN FOTO MULTI-STEP)
// ════════════════════════════════════════════════════════════════

function formatKonfirmasiScan(hasilScan) {
  let m = '✅ *Data tersimpan:*\n';
  Object.keys(hasilScan).forEach(k => {
    const v = hasilScan[k] || 0;
    m += `   • ${k}: ${v === 0 ? 'Rp. -' : 'Rp. ' + v.toLocaleString('id-ID')}\n`;
  });
  return m.trim();
}

function msgMintaFotoLaporan(tokoKode, stepIdx, namaToko, dataWizard) {
  const steps = SCAN_STEPS[tokoKode];
  if (!steps || stepIdx >= steps.length) return null;
  const si = steps[stepIdx];
  const total = steps.length;
  const no = stepIdx + 1;
  
  let m = `🤖 *INPUT LAPORAN*\n🏦 ${namaToko}\n${GARIS_TEBAL}\n`;
  m += `📊 *Step ${no} dari ${total}*\n[`;
  const prog = Math.floor((no / total) * 10);
  for (let i = 0; i < 10; i++) m += i < prog ? '█' : '░';
  m += `] ${Math.round((no / total) * 100)}%\n${GARIS_TEBAL}\n\n`;
  
  let icon = '📋';
  if (si.scanField === 'ecer_only') icon = '🛒';
  else if (si.scanField === 'grosir_only') icon = '📦';
  else if (si.scanField === 'parkir_komputer') icon = '🅿️';
  else if (si.scanField === 'parkir_luar') icon = '🚗';
  else if (si.scanField === 'multi_promo') icon = '🎁';
  else if (si.scanField === 'multi') icon = '💰';
  else if (si.scanField === 'total_transaksi') icon = '💵';
  
  m += `${icon} *${si.label}*\n\n`;
  m += `📸 *Kirim FOTO* bagian ini\n   → Bot akan scan otomatis ✨\n\n`;
  m += `⌨️ Atau ketik angka manual\n`;
  
  if (si.fields.length > 1) {
    const subIdx = dataWizard._subField || 0;
    const fn = si.fields[subIdx];
    m += `   Field aktif: *${fn.toUpperCase()}*\n`;
    m += `   Sub-step: ${subIdx + 1}/${si.fields.length}\n`;
  }
  
  return m;
}

async function selesaikanLaporanPenjualan(chatId, userId, scanData, tokoKode, namaToko, kemarin) {
  const fields = ['k1','k2','k3','k4','total','tunai','debit','kredit','ecer','grosir','promo','promotunai','promodebit','promokredit','parkirkomputer','parkirluar'];
  fields.forEach(f => { if (scanData[f] === undefined) scanData[f] = 0; });
  
  const laporan = genLapPenjualan(scanData, kemarin, tokoKode);
  await kirim(chatId, laporan);
  resetSesi(userId);
  await tunggu(1500);
  await kirim(chatId, '✅ *Laporan berhasil dibuat!* 😊', { reply_markup: kbMainMenu(userId) });
}

async function simpanDanLanjutScan(chatId, userId, scanData, stepIdx, tokoKode, namaToko, kemarin, hasilScan) {
  Object.assign(scanData, hasilScan);
  delete scanData._subField;
  
  const nextIdx = stepIdx + 1;
  const steps = SCAN_STEPS[tokoKode] || [];
  
  updateSesi(userId, { scanData, scanStepIdx: nextIdx });
  
  const konfirm = formatKonfirmasiScan(hasilScan);
  
  if (nextIdx >= steps.length) {
    await kirim(chatId, konfirm + '\n\n🎉 *Semua bagian sudah lengkap!*\nMembuat laporan...');
    await tunggu(1000);
    await selesaikanLaporanPenjualan(chatId, userId, scanData, tokoKode, namaToko, kemarin);
  } else {
    const pesanBerikut = msgMintaFotoLaporan(tokoKode, nextIdx, namaToko, scanData);
    await kirim(chatId, konfirm + '\n\n' + pesanBerikut);
  }
}

async function handleScanModeLaporan(chatId, userId, message, imageBuffer, session) {
  const scanData = session.scanData || {};
  const scanStepIdx = session.scanStepIdx || 0;
  const toko = session.toko;
  const kemarin = session.kemarin;
  const namaToko = NAMA_TOKO[toko] || toko;
  const steps = SCAN_STEPS[toko] || [];
  const si = steps[scanStepIdx] || null;
  const low = (message || '').toLowerCase().trim();
  
  if (!si) {
    await selesaikanLaporanPenjualan(chatId, userId, scanData, toko, namaToko, kemarin);
    return;
  }
  
  if (low === 'batal' || low === '/batal') {
    resetSesi(userId);
    await kirim(chatId, '✅ Dibatalkan.', { reply_markup: kbMainMenu(userId) });
    return;
  }
  
  // PROSES FOTO
  if (imageBuffer && imageBuffer.length > 0) {
    await kirim(chatId, `📸 _Sedang membaca foto step ${scanStepIdx + 1}..._`);
    
    try {
      const prompt = SCAN_PROMPTS[si.scanField];
      if (!prompt) throw new Error('Prompt tidak ditemukan');
      
      const aiText = await analisaGambarBuffer(imageBuffer, prompt);
      log.info('SCAN', `Step ${scanStepIdx + 1}: ${aiText.substring(0, 100)}`);
      
      let hasilScan = {};
      const SINGLE_FIELDS = ['total_transaksi','ecer_only','grosir_only','parkir_komputer','parkir_luar'];
      
      if (SINGLE_FIELDS.includes(si.scanField)) {
        const nilai = parseScanSingle(aiText);
        hasilScan[si.fields[0]] = nilai;
      } else {
        hasilScan = parseScanFlexible(aiText, si.fields);
      }
      
      const adaNilai = Object.values(hasilScan).some(v => v > 0);
      if (!adaNilai && aiText.length > 5) {
        const fallback = ambilAngka(aiText);
        if (fallback > 0 && si.fields.length === 1) {
          hasilScan[si.fields[0]] = fallback;
        }
      }
      
      await simpanDanLanjutScan(chatId, userId, scanData, scanStepIdx, toko, namaToko, kemarin, hasilScan);
    } catch(err) {
      log.error('SCAN_FOTO', err.message);
      await kirim(chatId,
        `❌ *Gagal membaca foto*\n${GARIS_TEBAL}\n\n` +
        `Penyebab: ${err.message}\n\n` +
        `*Solusi:*\n📸 Kirim ulang foto lebih jelas\n⌨️ Atau ketik angka manual\n\n` +
        `_Step ${scanStepIdx + 1}: ${si.label}_`
      );
    }
    return;
  }
  
  // INPUT MANUAL
  const isMulti = si.fields.length > 1;
  
  if (isMulti) {
    const subIdx = scanData._subField || 0;
    const currentField = si.fields[subIdx];
    
    let nominal = 0;
    if (message === '-' || low === 'kosong' || low === '0') {
      nominal = 0;
    } else {
      const angka = message.replace(/[^0-9]/g, '');
      if (!angka) {
        await kirim(chatId,
          `⚠️ Masukkan angka saja\nContoh: _15741500_\nAtau ketik *-* untuk nol\n📸 Atau kirim *foto*`
        );
        return;
      }
      nominal = parseInt(angka, 10);
    }
    
    scanData[currentField] = nominal;
    const fmtNom = nominal === 0 ? 'Rp. -' : 'Rp. ' + nominal.toLocaleString('id-ID');
    const nextSubIdx = subIdx + 1;
    
    if (nextSubIdx < si.fields.length) {
      scanData._subField = nextSubIdx;
      updateSesi(userId, { scanData });
      const nextField = si.fields[nextSubIdx];
      await kirim(chatId,
        `✅ _${currentField}: ${fmtNom}_\n\n` +
        `💰 Masukkan angka *${nextField.toUpperCase()}*\n   (angka atau *-* jika kosong)\n\n` +
        `📸 Atau kirim *foto*\n📊 Sub-step: ${nextSubIdx + 1}/${si.fields.length}`
      );
      return;
    }
    
    const hasilManual = {};
    si.fields.forEach(f => { hasilManual[f] = scanData[f] || 0; });
    delete scanData._subField;
    await simpanDanLanjutScan(chatId, userId, scanData, scanStepIdx, toko, namaToko, kemarin, hasilManual);
  } else {
    let nominal = 0;
    if (message === '-' || low === 'kosong' || low === '0') {
      nominal = 0;
    } else {
      const angka = message.replace(/[^0-9]/g, '');
      if (!angka) {
        await kirim(chatId, `⚠️ Masukkan angka saja\nContoh: _15741500_\n📸 Atau kirim *foto*`);
        return;
      }
      nominal = parseInt(angka, 10);
    }
    
    const hasilSingle = { [si.fields[0]]: nominal };
    await simpanDanLanjutScan(chatId, userId, scanData, scanStepIdx, toko, namaToko, kemarin, hasilSingle);
  }
}

// ════════════════════════════════════════════════════════════════
//   31. BERITA ACARA SCAN FOTO
// ════════════════════════════════════════════════════════════════

async function handleBaScanFoto(chatId, userId, imageBuffer, session) {
  const sectionNo = session.baSection;
  
  if (![1, 2, 3].includes(sectionNo)) {
    await kirim(chatId, '⚠️ Scan foto hanya untuk section 1, 2, atau 3.\nSection lain harus input manual.');
    return;
  }
  
  await kirim(chatId, '📸 _Sedang scan tabel iPos..._');
  
  try {
    const aiText = await analisaGambarBuffer(imageBuffer, SCAN_PROMPTS.ba_tabel);
    const items = parseBAJsonScan(aiText);
    
    if (items.length === 0) {
      await kirim(chatId,
        `⚠️ *Tidak ada data terdeteksi*\n${GARIS_TEBAL}\n\nPastikan foto jelas.\n\n📸 Kirim ulang atau ⌨️ ketik manual`
      );
      return;
    }
    
    updateSesi(userId, { baScanPending: items, baScanIndex: 0 });
    
    let m = `✅ *Berhasil Scan ${items.length} barang!*\n${GARIS_TEBAL}\n\n`;
    items.slice(0, 10).forEach((item, i) => {
      m += `${i+1}. ${escapeMd(item.nama)}\n   📦 ${item.qty} ${item.satuan}\n`;
    });
    if (items.length > 10) m += `\n_... +${items.length - 10} lainnya_\n`;
    m += `\n${GARIS_TEBAL}\n💬 *Pilihan:*`;
    
    await kirim(chatId, m, {
      reply_markup: { inline_keyboard: [
        [{ text: '📝 Isi Keterangan Satu-satu', callback_data: 'ba:scan:keterangan' }],
        [{ text: '⚡ Simpan Semua (Tanpa Keterangan)', callback_data: 'ba:scan:simpansemua' }],
        [{ text: '❌ Batal Scan', callback_data: 'ba:scan:batal' }],
      ]}
    });
  } catch(err) {
    log.error('BA_SCAN', err.message);
    await kirim(chatId, '❌ Gagal scan: ' + err.message);
  }
}
// ════════════════════════════════════════════════════════════════
//   31B. HOMEBASE - SCAN NOTA & BANDINGKAN HARGA SUPPLIER
//        (Multi-pass + Deep Match + Konversi + Pembulatan Cerdas)
// ════════════════════════════════════════════════════════════════

// ═══ PROMPT AI SUPER DETAIL ═══

const SCAN_PROMPT_HOMEBASE = `Kamu WAJIB baca tabel nota supplier dengan SANGAT DETAIL dan AKURAT.

⚠️ ATURAN MUTLAK:
- Setiap BARIS = 1 barang. Baca SATU PER SATU dari kiri ke kanan.
- JANGAN SKIP kolom apapun.
- JANGAN MENGARANG atau MENEBAK angka. Kalau tidak terbaca tulis 0.
- SETIAP ANGKA HARUS PERSIS seperti di gambar.
- BACA SAMPAI BARIS TERAKHIR.

CARA BACA PER BARIS (kiri ke kanan):
1. NAMA BARANG → Teks paling kiri, paling panjang. Tulis PERSIS seperti tertulis.
2. COL/ISI → Angka kecil setelah nama. ABAIKAN.
3. SAT (SATUAN) → PERHATIKAN BAIK-BAIK! Biasanya tertulis:
   - "pcs" = PCS (per buah)
   - "dz" = DZ (per lusin/dozen = 12 pcs)
   - "set" = SET
   - "lsn" = LSN (lusin)
   - BACA HURUFNYA TELITI! "dz" berbeda dengan "dx"!
   - "dx" BUKAN satuan! "DX" biasanya bagian dari NAMA barang.
4. SPOS → Simbol # atau -. ABAIKAN.
5. HPP → Angka PERTAMA setelah simbol #. Format: 326.470 → tulis 326470
6. Kolom A → Angka KEDUA. ABAIKAN.
7. Kolom B → Angka KETIGA. AMBIL INI! Tulis persis.
8. Kolom C → Angka KEEMPAT. ABAIKAN.
9. Kolom D → Angka TERAKHIR/PALING KANAN. AMBIL INI! Tulis persis.

⚠️ TIPS BACA ANGKA:
- Format Indonesia: 326.470 = 326470 (hapus titik)
- Kalau ada "N" atau "M" sebelum angka, abaikan huruf itu.
- Kalau ada coretan merah di atas angka hitam, baca yang PALING JELAS.

⚠️ TIPS BACA SATUAN:
- "pcs"/"dz"/"set"/"lsn" SELALU di kolom SAT
- JANGAN bingung dengan "DX" atau "LCS" yang merupakan bagian NAMA BARANG!
- Kolom SAT sempit (3-4 huruf saja)

CONTOH BENAR:
"Blender Cosmos CB 282 G Glass | 48 | pcs | # | - | 326.470 | 350.000 | 361.000 | 364.000 | 399.000"
→ {"nama":"BLENDER COSMOS CB 282 G GLASS","satuan":"PCS","hpp":326470,"hargaB":361000,"hargaD":399000}

"Eskan Pst Rivera M Putih 2246 P LCS | 12 | dz | # | # | 147.000 | 168.000 | 172.000 | 175.000 | 192.000"
→ {"nama":"ESKAN PST RIVERA M PUTIH 2246 P LCS","satuan":"DZ","hpp":147000,"hargaB":172000,"hargaD":192000}

"Meishing G 1199 Piring 9 Dalam Ulir Warna | ### | 8 | dz | # | # | 74.000 | 83.000 | 85.000 | 87.000 | 97.000"
→ {"nama":"MEISHING G 1199 PIRING 9 DALAM ULIR WARNA","satuan":"DZ","hpp":74000,"hargaB":85000,"hargaD":97000}

SEKARANG BACA GAMBAR. Output HANYA JSON array, tanpa penjelasan:
[{"nama":"...","satuan":"...","hpp":...,"hargaB":...,"hargaD":...}]`;

const SCAN_PROMPT_HOMEBASE_SIMPLE = `Baca tabel nota supplier. Setiap baris = 1 barang.

PER BARIS ambil:
1. Nama barang LENGKAP (teks paling kiri)
2. Satuan: BACA KOLOM SAT (pcs/dz/set/lsn). BUKAN DX/LCS!
3. HPP: angka PERTAMA setelah simbol #
4. Harga B: kolom ke-3 dari harga (kolom B)
5. Harga D: PALING KANAN (kolom D)

⚠️ PENTING:
- pcs/dz/set/lsn → BUKAN DX/LCS (itu nama barang)
- Angka HAPUS TITIK: 326.470 → 326470
- BACA SEMUA BARIS

Output JSON array:
[{"nama":"NAMA","satuan":"PCS","hpp":100000,"hargaB":120000,"hargaD":150000}]`;

// ═══ PROMPT AI KHUSUS NK (Nasional Kitchen) ═══
// ATURAN NK: ambil HANYA kolom A, bandingkan vs HPP iPos NK. HPP/B/C/D di nota tidak diambil.

const SCAN_PROMPT_HOMEBASE_NK = `Kamu WAJIB baca tabel nota supplier dengan SANGAT DETAIL dan AKURAT.

⚠️ ATURAN MUTLAK:
- Hitung dulu TOTAL SEMUA baris barang di nota (termasuk yang blur/sulit) -> jumlahBaris.
- Setiap BARIS = 1 barang. Baca SATU PER SATU dari kiri ke kanan.
- JANGAN SKIP baris apapun. BACA SAMPAI BARIS TERAKHIR.
- 2 baris (atau lebih) dengan NAMA SAMA PERSIS = tetap 2 item TERPISAH. Tulis semua, JANGAN PERNAH digabung/dihapus karena dianggap kembar. Duplikat = wajar di nota supplier.
- JANGAN MENGARANG atau MENEBAK. Kalau tidak terbaca tulis 0.
- SETIAP ANGKA HARUS PERSIS seperti di gambar.

CARA BACA PER BARIS (kiri ke kanan):
1. NAMA BARANG -> teks paling kiri, paling panjang. Tulis PERSIS seperti tertulis.
2. COL/ISI -> angka kecil setelah nama. ABAIKAN.
3. SAT (SATUAN) -> pcs/dz/set/lsn di kolom sempit (3-4 huruf). "dx"/"lcs" BUKAN satuan (itu nama barang).
4. SPOS -> simbol # atau -. ABAIKAN.
5. HPP -> angka PERTAMA setelah simbol #. ABAIKAN.
6. Kolom A -> angka KEDUA. AMBIL INI sebagai "hargaA". HANYA INI yang diambil!
7. Kolom B, C, D -> ABAIKAN SEMUA.

⚠️ TIPS ANGKA: format Indonesia 326.470 -> 326470 (hapus titik). Abaikan huruf "N"/"M" sebelum angka.

CONTOH BENAR:
"Blender Cosmos CB 282 G Glass | 48 | pcs | # | - | 326.470 | 350.000 | 361.000 | 364.000 | 399.000"
-> {"nama":"BLENDER COSMOS CB 282 G GLASS","satuan":"PCS","hargaA":350000}

"Eskan Pst Rivera M Putih 2246 P LCS | 12 | dz | # | # | 147.000 | 168.000 | 172.000 | 175.000 | 192.000"
-> {"nama":"ESKAN PST RIVERA M PUTIH 2246 P LCS","satuan":"DZ","hargaA":168000}

SEKARANG BACA GAMBAR. Output HANYA JSON, tanpa penjelasan:
{"jumlahBaris":N,"items":[{"nama":"...","satuan":"...","hargaA":...}]}
Array items BOLEH berisi nama yang sama lebih dari satu kali — JANGAN dibuat unik.`;

const SCAN_PROMPT_HOMEBASE_NK_SIMPLE = `Baca tabel nota supplier. Setiap baris = 1 barang.

PER BARIS ambil:
1. Nama barang LENGKAP (teks paling kiri)
2. Satuan: kolom SAT (pcs/dz/set/lsn). BUKAN DX/LCS!
3. Harga A: angka KEDUA setelah simbol # (HPP, kolom B, C, D ABAIKAN)

⚠️ PENTING:
- Hitung TOTAL baris barang di nota -> jumlahBaris. BACA SEMUA BARIS.
- Nama sama persis di 2 baris = 2 item TERPISAH. Tulis semua, JANGAN digabung/dihapus.
- Angka HAPUS TITIK: 326.470 -> 326470

Output JSON (items BOLEH berisi nama kembar):
{"jumlahBaris":N,"items":[{"nama":"NAMA","satuan":"PCS","hargaA":100000}]}`;

// Prompt tambahan utk melengkapi baris yang belum terbaca (aturan NK: wajib semua)
function promptLengkapiNk(sudahAda, jumlahBaris) {
  const daftar = sudahAda.map((n, i) => `${i + 1}. ${n}`).join('\n');
  return `Nota di gambar ini punya ${jumlahBaris} baris barang. Baris berikut SUDAH terbaca:
${daftar}

Baca gambar ULANG dari baris pertama sampai terakhir. Tulis HANYA baris yang BELUM ada di daftar di atas.
PERHATIAN KEMBAR: kalau di gambar ada nama yang sama persis muncul BERAPA KALI, hitung jumlahnya — yang sudah tercatat di daftar hanya sebagian. Tulis SISANYA sebagai item terpisah. Jangan anggap "sudah ada" hanya karena NAMANYA sama!
Per baris ambil: nama (persis), satuan (kolom SAT), hargaA (angka KEDUA setelah simbol #).
HPP, kolom B, C, D ABAIKAN. Angka hapus titik.
Output HANYA JSON (items BOLEH berisi nama kembar):
{"items":[{"nama":"...","satuan":"...","hargaA":...}]}`;
}

// ═══ PARSER dengan VALIDASI SATUAN & HARGA ═══

function parseHomebaseScan(aiText) {
  if (!aiText) return [];
  try {
    let cleaned = aiText.trim()
      .replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();
    
    const jsonMatch = cleaned.match(/\[[\s\S]*\]/);
    if (!jsonMatch) { log.warn('HB-PARSE', 'No JSON. Raw: ' + cleaned.substring(0, 200)); return []; }
    
    let parsed;
    try { parsed = JSON.parse(jsonMatch[0]); }
    catch(e) {
      let fixed = jsonMatch[0].replace(/,\s*}/g, '}').replace(/,\s*\]/g, ']').replace(/'/g, '"');
      try { parsed = JSON.parse(fixed); }
      catch(e2) {
        const objects = jsonMatch[0].match(/\{[^{}]+\}/g) || [];
        parsed = [];
        objects.forEach(obj => { try { parsed.push(JSON.parse(obj)); } catch(ex) {} });
        if (!parsed.length) return [];
      }
    }
    
    if (!Array.isArray(parsed)) parsed = [parsed];
    
    const VALID_SATUAN = ['PCS','PC','DZ','DUZ','SET','LSN','LUSIN','BOX','PACK','PAK','UNIT','EA','BUAH','BIJI','GROSS','GRS','KODI','RIM'];
    
    return parsed.filter(i => i && (i.nama || i.name)).map(i => {
      let nama = String(i.nama || i.name || '').trim().toUpperCase();
      let satuan = String(i.satuan || i.sat || 'PCS').trim().toUpperCase();
      
      // Fix satuan salah baca
      const SATUAN_FIX = {
        'DY':'DZ','DS':'DZ','D2':'DZ','OZ':'DZ',
        'LN':'LSN','SFT':'SET','SEI':'SET',
        'PLCS':'PCS','PDCS':'PCS','DZLCS':'DZ',
      };
      if (SATUAN_FIX[satuan]) satuan = SATUAN_FIX[satuan];
      
      // Kalau satuan invalid, cek mungkin bagian nama
      if (!VALID_SATUAN.includes(satuan)) {
        log.warn('HB-PARSE', `Invalid satuan "${satuan}" for "${nama.substring(0, 30)}"`);
        if (['DX','LCS','NB','RG','WBS','WRG','BC','SSV','TCK'].includes(satuan)) {
          nama = nama + ' ' + satuan;
          satuan = 'PCS';
        } else {
          satuan = 'PCS';
        }
      }
      
      const hpp = parseInt(String(i.hpp || i.HPP || '0').replace(/[^0-9]/g, '')) || 0;
      let hargaB = parseInt(String(i.hargaB || i.harga_b || i.B || '0').replace(/[^0-9]/g, '')) || 0;
      let hargaD = parseInt(String(i.hargaD || i.harga_d || i.D || '0').replace(/[^0-9]/g, '')) || 0;
      
      // Validasi: D >= B (auto swap kalau terbalik)
      if (hargaB > 0 && hargaD > 0 && hargaB > hargaD) {
        log.warn('HB-PARSE', `B(${hargaB}) > D(${hargaD}) for ${nama.substring(0, 30)}, swap`);
        [hargaB, hargaD] = [hargaD, hargaB];
      }
      
      nama = nama.replace(/^[\s\-\/\\]+/, '').replace(/[\s\-\/\\]+$/, '').trim();
      
      return { nama, satuan, hpp, hargaB, hargaD };
    }).filter(i => i.nama.length >= 3);
  } catch(err) { log.error('HB-PARSE', err.message); return []; }
}

// ═══ PREPROCESS GAMBAR ═══

async function enhanceImageForOCR(imageBuffer) {
  try {
    const image = await Jimp.read(imageBuffer);
    const w = image.bitmap.width;
    if (w < 1500) image.resize(1500, Jimp.AUTO);
    else if (w > 3000) image.resize(2400, Jimp.AUTO);
    image.normalize().contrast(0.2);
    return await image.getBufferAsync(Jimp.MIME_JPEG);
  } catch(err) { return imageBuffer; }
}

// ═══ MULTI-PASS SCAN ═══

async function scanHomebaseMultiPass(imageBuffer) {
  let allItems = [];
  
  try {
    log.info('HB-SCAN', 'Attempt 1: Enhanced + Full');
    const enh = await enhanceImageForOCR(imageBuffer);
    const r1 = await analisaGambarBuffer(enh, SCAN_PROMPT_HOMEBASE);
    const i1 = parseHomebaseScan(r1);
    log.info('HB-SCAN', `A1: ${i1.length} items`);
    if (i1.length > allItems.length) allItems = i1;
  } catch(e) { log.warn('HB-SCAN', 'A1: ' + e.message); }
  
  if (allItems.length < 5) {
    try {
      log.info('HB-SCAN', 'Attempt 2: Original + Simple');
      const r2 = await analisaGambarBuffer(imageBuffer, SCAN_PROMPT_HOMEBASE_SIMPLE);
      const i2 = parseHomebaseScan(r2);
      log.info('HB-SCAN', `A2: ${i2.length} items`);
      if (i2.length > allItems.length) allItems = i2;
    } catch(e) { log.warn('HB-SCAN', 'A2: ' + e.message); }
  }
  
  if (allItems.length < 5) {
    try {
      log.info('HB-SCAN', 'Attempt 3: Enhanced + Simple');
      const enh = await enhanceImageForOCR(imageBuffer);
      const r3 = await analisaGambarBuffer(enh, SCAN_PROMPT_HOMEBASE_SIMPLE);
      const i3 = parseHomebaseScan(r3);
      log.info('HB-SCAN', `A3: ${i3.length} items`);
      if (i3.length > allItems.length) allItems = i3;
    } catch(e) { log.warn('HB-SCAN', 'A3: ' + e.message); }
  }
  
  log.info('HB-SCAN', `Final: ${allItems.length} items`);
  return allItems;
}

// ═══ SCAN & PARSER KHUSUS NK (kolom A saja + cek kelengkapan baris) ═══

const VALID_SATUAN_HB = ['PCS','PC','DZ','DUZ','SET','LSN','LUSIN','BOX','PACK','PAK','UNIT','EA','BUAH','BIJI','GROSS','GRS','KODI','RIM'];
const SATUAN_FIX_HB = { 'DY':'DZ','DS':'DZ','D2':'DZ','OZ':'DZ', 'LN':'LSN','SFT':'SET','SEI':'SET', 'PLCS':'PCS','PDCS':'PCS','DZLCS':'DZ' };

function normNamaSatuanHB(namaRaw, satuanRaw) {
  let nama = String(namaRaw || '').trim().toUpperCase();
  let satuan = String(satuanRaw || 'PCS').trim().toUpperCase();
  if (SATUAN_FIX_HB[satuan]) satuan = SATUAN_FIX_HB[satuan];
  if (!VALID_SATUAN_HB.includes(satuan)) {
    if (['DX','LCS','NB','RG','WBS','WRG','BC','SSV','TCK'].includes(satuan)) { nama = nama + ' ' + satuan; satuan = 'PCS'; }
    else satuan = 'PCS';
  }
  nama = nama.replace(/^[\s\-\/\\]+/, '').replace(/[\s\-\/\\]+$/, '').trim();
  return { nama, satuan };
}

// Hasil: { items: [{nama, satuan, hargaA}], jumlahBaris: number }
function parseHomebaseScanNk(aiText) {
  const kosong = { items: [], jumlahBaris: 0 };
  if (!aiText) return kosong;
  try {
    const cleaned = aiText.trim().replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();
    let rawItems = [], jumlahBaris = 0;

    const objMatch = cleaned.match(/\{[\s\S]*\}/);
    if (objMatch) {
      try {
        const o = JSON.parse(objMatch[0]);
        if (Array.isArray(o.items)) rawItems = o.items;
        jumlahBaris = parseInt(String(o.jumlahBaris ?? o.jumlah ?? o.total ?? '0').replace(/[^0-9]/g, '')) || 0;
      } catch(e) {}
    }
    if (!rawItems.length) {
      const arrMatch = cleaned.match(/\[[\s\S]*\]/);
      if (arrMatch) {
        try { rawItems = JSON.parse(arrMatch[0]); }
        catch(e) {
          rawItems = (arrMatch[0].match(/\{[^{}]+\}/g) || [])
            .map(s => { try { return JSON.parse(s); } catch(_) { return null; } })
            .filter(Boolean);
        }
      }
    }
    if (!Array.isArray(rawItems)) rawItems = [rawItems];

    // Harga A HANYA dari kolom A (jangan fallback ke hpp/B/D - aturan NK)
    const items = rawItems.filter(i => i && (i.nama || i.name)).map(i => {
      const { nama, satuan } = normNamaSatuanHB(i.nama || i.name, i.satuan || i.sat);
      const hargaA = parseInt(String(i.hargaA ?? i.harga_a ?? i.kolomA ?? i.A ?? '0').replace(/[^0-9]/g, '')) || 0;
      return { nama, satuan, hargaA };
    }).filter(i => i.nama.length >= 3);

    if (!jumlahBaris) jumlahBaris = items.length;
    return { items, jumlahBaris };
  } catch(err) { log.error('HB-NK-PARSE', err.message); return kosong; }
}

function gabungItemNk(a, b) {
  // 2 baris dengan nama SAMA PERSIS = 2 baris nyata di nota (aturan NK: sesuai adanya).
  // Jangan dedupe per nama — sejajarkan per kemunculan ke-n: "GULA" ke-2 dari pass baru
  // hanya dianggap sudah ada kalau "GULA" ke-2 juga sudah ada di kumpulan lama.
  const out = [...a];
  const keyOf = it => normalizeForMatch(it.nama);
  const sudah = new Map();
  for (const it of a) sudah.set(keyOf(it), (sudah.get(keyOf(it)) || 0) + 1);
  const n = new Map();
  for (const it of b) {
    const k = keyOf(it);
    n.set(k, (n.get(k) || 0) + 1);
    if (n.get(k) > (sudah.get(k) || 0)) out.push(it);
  }
  return out;
}

// Multi-pass NK: full -> simple (merge) -> lengkapi baris kurang.
// Aturan NK: 1 nota = semua baris wajib terbaca, kalau tidak => laporkan.
async function scanHomebaseMultiPassNk(imageBuffer) {
  let items = [], jumlahBaris = 0;
  const enh = await enhanceImageForOCR(imageBuffer);

  try {
    log.info('HB-NK', 'A1: Enhanced + Full');
    const p = parseHomebaseScanNk(await analisaGambarBuffer(enh, SCAN_PROMPT_HOMEBASE_NK));
    log.info('HB-NK', `A1: ${p.items.length}/${p.jumlahBaris}`);
    if (p.items.length > items.length) items = p.items;
    jumlahBaris = Math.max(jumlahBaris, p.jumlahBaris);
  } catch(e) { log.warn('HB-NK', 'A1: ' + e.message); }

  if (items.length < jumlahBaris || items.length < 5) {
    try {
      log.info('HB-NK', 'A2: Original + Simple (merge)');
      const p = parseHomebaseScanNk(await analisaGambarBuffer(imageBuffer, SCAN_PROMPT_HOMEBASE_NK_SIMPLE));
      log.info('HB-NK', `A2: +${p.items.length}/${p.jumlahBaris}`);
      items = gabungItemNk(items, p.items);
      jumlahBaris = Math.max(jumlahBaris, p.jumlahBaris);
    } catch(e) { log.warn('HB-NK', 'A2: ' + e.message); }
  }

  if (jumlahBaris > items.length) {
    try {
      log.info('HB-NK', `A3: lengkapi ${jumlahBaris - items.length} baris kurang`);
      const p = parseHomebaseScanNk(await analisaGambarBuffer(enh, promptLengkapiNk(items.map(i => i.nama), jumlahBaris)));
      log.info('HB-NK', `A3: +${p.items.length}`);
      items = gabungItemNk(items, p.items);
    } catch(e) { log.warn('HB-NK', 'A3: ' + e.message); }
  }

  const kurang = Math.max(0, jumlahBaris - items.length);
  log.info('HB-NK', `Final: ${items.length}/${jumlahBaris} (kurang ${kurang})`);
  return { items, jumlahBaris, kurang };
}

// ═══ KONVERSI SATUAN + PEMBULATAN CERDAS ═══

function getFaktorKonversi(satuan) {
  const sat = String(satuan || '').toUpperCase().trim();
  const k = {
    'DZ':12,'DUZ':12,'DUS':12,'LSN':12,'LUSIN':12,
    'GROSS':144,'GRS':144,'KODI':20,'RIM':500,
    'SET':1,'BOX':1,'PACK':1,'PAK':1,
    'PCS':1,'PC':1,'BUAH':1,'BIJI':1,'UNIT':1,'EA':1,
  };
  return k[sat] || 1;
}

function konversiHargaKePcs(item) {
  const f = getFaktorKonversi(item.satuan);
  
  if (f === 1) {
    return {
      ...item,
      hppPcs: item.hpp,
      hargaBPcs: item.hargaB,
      hargaDPcs: item.hargaD,
      hargaBPcsBulat: item.hargaB,
      hargaDPcsBulat: item.hargaD,
      faktorKonversi: 1,
      dikonversi: false,
    };
  }
  
  // Step 1: Bagi dan FLOOR (buang koma)
  const hppRaw = Math.floor(item.hpp / f);
  const hargaBRaw = Math.floor(item.hargaB / f);
  const hargaDRaw = Math.floor(item.hargaD / f);
  
  // Step 2: Bulatkan Harga D (Ecer) ke kelipatan 1000 KE ATAS
  const hargaDBulat = hargaDRaw > 0 ? Math.ceil(hargaDRaw / 1000) * 1000 : 0;
  
  // Step 3: Bulatkan Harga B (Grosir) ke kelipatan 500 KE ATAS
  const hargaBBulat = hargaBRaw > 0 ? Math.ceil(hargaBRaw / 500) * 500 : 0;
  
  return {
    ...item,
    hppPcs: hppRaw,
    hargaBPcs: hargaBRaw,
    hargaDPcs: hargaDRaw,
    hargaBPcsBulat: hargaBBulat,
    hargaDPcsBulat: hargaDBulat,
    faktorKonversi: f,
    dikonversi: true,
  };
}

// Konversi kolom A ke per-PCS utk NK, lalu dibulatkan KE ATAS kelipatan 500
// (aturan baru: harga genap 500). Nilai bulat yang dipakai utk tampilan & selisih.
function konversiHargaAKePcs(item) {
  const f = getFaktorKonversi(item.satuan);
  const pcs = Math.floor((item.hargaA || 0) / f);
  const bulat = pcs > 0 ? Math.ceil(pcs / 500) * 500 : 0;
  return {
    faktorKonversi: f,
    dikonversi: f > 1,
    hargaAPcs: pcs,
    hargaABulat: bulat,
  };
}

// ═══ ULTRA DEEP MATCHING ═══

let DB_INDEX_CACHE = null;
let DB_INDEX_TIMESTAMP = 0;
// Cache terpisah utk index NK (item yang punya harga.nk)
let DB_INDEX_NK_CACHE = null;
let DB_INDEX_NK_TS = 0;

function normalizeForMatch(str) {
  return String(str || '').toUpperCase()
    .replace(/[\\""''`]/g, ' ')
    .replace(/[.,;:!?()[\]{}]/g, ' ')
    .replace(/([A-Z0-9])[\-\/]([A-Z0-9])/g, '$1 $2')
    .replace(/\+/g, ' + ')
    .replace(/\s+/g, ' ').trim();
}

function extractAllNumbers(str) {
  const nums = new Set();
  // Desimal DIPERTAHANKAN ("3,3" ≠ "33" dan ≠ "3,9") — titik ribuan jadi koma biar seragam
  const matches = String(str).replace(/(\d)\.(\d)/g, '$1,$2').match(/\d+(?:,\d+)?/g) || [];
  matches.forEach(n => nums.add(n));
  return nums;
}

// Sinonim satuan supaya "LT" = "L", "GR" = "G"
const SINONIM_SATUAN = { LT: 'L', LTR: 'L', LITRE: 'L', LITER: 'L', GR: 'G', GRAM: 'G', KGS: 'KG' };

function extractAllWords(str) {
  const words = new Set();
  const tokens = normalizeForMatch(str).split(/\s+/);
  tokens.forEach(t => {
    const w = SINONIM_SATUAN[t] || t;
    if (/^[A-Z]+$/.test(w) && (w.length >= 2 || w === 'L' || w === 'G')) words.add(w);
  });
  return words;
}

function extractAllCodes(str) {
  const codes = new Set();
  const normalized = normalizeForMatch(str);
  const patterns = [
    /\b[A-Z]{2,5}\s*\d{2,6}\b/g,
    /\b[A-Z]+\d+[A-Z]*\b/g,
    /\b\d+[\-\/]\d+\b/g,
  ];
  patterns.forEach(p => {
    const matches = normalized.match(p) || [];
    matches.forEach(m => { codes.add(m.replace(/\s+/g, '')); codes.add(m); });
  });
  return codes;
}

function buildDatabaseIndex() {
  const now = Date.now();
  if (DB_INDEX_CACHE && (now - DB_INDEX_TIMESTAMP) < 300000) return DB_INDEX_CACHE;
  
  DB_INDEX_CACHE = DATA_BARANG.map(item => {
    const normalized = normalizeForMatch(item.nama);
    return {
      item, normalized,
      allNumbers: extractAllNumbers(item.nama),
      allWords: extractAllWords(item.nama),
      allCodes: extractAllCodes(item.nama),
      sortedString: normalized.split(/\s+/).sort().join(' '),
      compactString: normalized.replace(/\s+/g, ''),
    };
  });
  DB_INDEX_TIMESTAMP = now;
  return DB_INDEX_CACHE;
}

function resetDBIndex() { DB_INDEX_CACHE = null; DB_INDEX_NK_CACHE = null; }

// Index khusus NK: HANYA item yang punya harga.nk (sumber HPP iPos NK)
function buildDatabaseIndexNk() {
  const now = Date.now();
  if (DB_INDEX_NK_CACHE && (now - DB_INDEX_NK_TS) < 300000) return DB_INDEX_NK_CACHE;

  DB_INDEX_NK_CACHE = DATA_BARANG
    .filter(item => item && item.harga && item.harga.nk)
    .map(item => {
      const normalized = normalizeForMatch(item.nama);
      return {
        item, normalized,
        allNumbers: extractAllNumbers(item.nama),
        allWords: extractAllWords(item.nama),
        allCodes: extractAllCodes(item.nama),
        sortedString: normalized.split(/\s+/).sort().join(' '),
        compactString: normalized.replace(/\s+/g, ''),
      };
    });
  DB_INDEX_NK_TS = now;
  return DB_INDEX_NK_CACHE;
}

function extractDeepSignature(str) {
  const normalized = normalizeForMatch(str);
  const tokens = normalized.split(/\s+/).filter(t => t);
  
  const sig = {
    raw: normalized,
    compact: normalized.replace(/\s+/g, ''),
    sorted: [...tokens].sort().join(' '),
    numbers: extractAllNumbers(str),
    words: extractAllWords(str),
    codes: extractAllCodes(str),
    plainWords: [], numericTokens: [], alphaNumeric: [],
    shortCodes: [], units: [], symbols: [],
  };
  
  tokens.forEach(t => {
    if (/^[+\/\-]+$/.test(t)) { sig.symbols.push(t); return; }
    if (/^\d+(L|CM|MM|ML|KG|G|INCH|W|WATT|LTR|PCS|M)$/i.test(t)) { sig.units.push(t); return; }
    if (/^\d+$/.test(t)) { sig.numericTokens.push(t); return; }
    if (/^\d+[\-\/]\d+$/.test(t)) { sig.numericTokens.push(t); return; }
    if (/^[A-Z]+\d+[A-Z]*$/.test(t)) { sig.alphaNumeric.push(t); return; }
    if (t.length <= 4 && /^[A-Z]+([\/][A-Z]+)*$/.test(t)) {
      sig.shortCodes.push(t);
      t.split('/').forEach(p => { if (p) sig.shortCodes.push(p); });
      return;
    }
    if (t.length >= 2 && /^[A-Z]+$/.test(t)) sig.plainWords.push(t);
  });
  
  return sig;
}

function scoreNumberMatch(notaNums, dbNums) {
  if (notaNums.size === 0 && dbNums.size === 0) return { score: 100, matched: 0, total: 0, hasNumberDiff: false };
  if (notaNums.size === 0) return { score: 50, matched: 0, total: dbNums.size, hasNumberDiff: false };
  
  let matched = 0;
  notaNums.forEach(n => { if (dbNums.has(n)) matched++; });
  const missing = notaNums.size - matched;
  const dbExtra = dbNums.size - matched;
  const hasNumberDiff = missing > 0 && matched > 0;
  
  if (matched === notaNums.size && matched === dbNums.size) return { score: 100, matched, total: notaNums.size, hasNumberDiff: false };
  const ratio = matched / Math.max(notaNums.size, dbNums.size);
  return { score: ratio * 100, matched, total: Math.max(notaNums.size, dbNums.size), hasNumberDiff: missing > 0 || dbExtra > 0 };
}

function scoreWordMatch(notaWords, dbWords) {
  if (notaWords.size === 0 && dbWords.size === 0) return { score: 100, matched: 0 };
  if (notaWords.size === 0) return { score: 50, matched: 0 };
  
  let matched = 0, fuzzyMatched = 0;
  notaWords.forEach(nw => {
    // Kata pendek (L, DM, CS) = bukti lemah, bobot setengah
    const bobot = nw.length <= 2 ? 0.5 : 1;
    if (dbWords.has(nw)) { matched += bobot; return; }
    for (const dw of dbWords) {
      if (nw.length >= 4 && dw.length >= 4) {
        if (nw.includes(dw) || dw.includes(nw)) { fuzzyMatched += 0.8 * bobot; break; }
        const dist = levenshtein(nw, dw);
        if (dist <= 1) { fuzzyMatched += 0.9 * bobot; break; }
        if (dist <= 2 && nw.length >= 5) { fuzzyMatched += 0.7 * bobot; break; }
      }
    }
  });
  
  const total = Math.max(notaWords.size, dbWords.size);
  return { score: ((matched + fuzzyMatched) / total) * 100, matched: matched + fuzzyMatched };
}

function scoreCodeMatch(notaCodes, dbCodes) {
  if (notaCodes.size === 0 && dbCodes.size === 0) return { score: 100, matched: 0, hasNumberDiff: false };
  if (notaCodes.size === 0) return { score: 50, matched: 0, hasNumberDiff: false };
  
  let matched = 0, hasNumberDiff = false;
  notaCodes.forEach(nc => {
    if (dbCodes.has(nc)) { matched++; return; }
    const ncCompact = nc.replace(/\s+/g, '');
    for (const dc of dbCodes) {
      if (dc.replace(/\s+/g, '') === ncCompact) { matched++; return; }
    }
    const ncMatch = ncCompact.match(/^([A-Z]+)(\d+)/);
    if (ncMatch) {
      for (const dc of dbCodes) {
        const dcMatch = dc.replace(/\s+/g, '').match(/^([A-Z]+)(\d+)/);
        if (dcMatch && dcMatch[1] === ncMatch[1] && dcMatch[2] !== ncMatch[2]) hasNumberDiff = true;
      }
    }
  });
  
  const total = Math.max(notaCodes.size, dbCodes.size);
  return { score: (matched / total) * 100, matched, hasNumberDiff };
}

function scoreVariantMatch(notaSig, dbSig) {
  const nArr = [...notaSig.shortCodes];
  const dArr = [...dbSig.shortCodes];
  
  if (nArr.length === 0 && dArr.length === 0) return { score: 100, mismatch: false };
  if (nArr.length === 0) return { score: 60, mismatch: false };
  if (dArr.length === 0) return { score: 40, mismatch: true };
  
  const nSet = new Set(nArr), dSet = new Set(dArr);
  let matched = 0;
  nSet.forEach(n => { if (dSet.has(n)) matched++; });
  
  const total = Math.max(nSet.size, dSet.size);
  const mismatch = nSet.size !== dSet.size || matched < nSet.size;
  return { score: (matched / total) * 100, mismatch };
}

function hitungSkorDeep(notaSig, dbSig) {
  const numResult = scoreNumberMatch(notaSig.numbers, dbSig.numbers);
  const wordResult = scoreWordMatch(notaSig.words, dbSig.words);
  const codeResult = scoreCodeMatch(notaSig.codes, dbSig.codes);
  const variantResult = scoreVariantMatch(notaSig, dbSig);
  
  // Kata = identitas barang (paling berat). Kode hanya dihitung kalau ada isinya —
  // kode sama2 kosong BUKAN kecocokan (dulu jadi +30 poin palsu utk semua item).
  const wNum = 0.25, wCode = (notaSig.codes.size > 0 || dbSig.codes.size > 0) ? 0.15 : 0;
  const wWord = 0.50, wVar = 0.10;
  const totalW = wNum + wCode + wWord + wVar;
  let finalScore = ((numResult.score * wNum) + (codeResult.score * wCode) +
                    (wordResult.score * wWord) + (variantResult.score * wVar)) / totalW;
  
  // GATE: tak ada SATUPUN kata yang sama = beda barang. Jangan biarkan angka/kode
  // mengangkat barang ngawur (kasus: donat nyasar ke KURSI BAKSO NAPOLLY).
  if (notaSig.words.size > 0 && dbSig.words.size > 0 && wordResult.matched === 0) {
    finalScore = Math.min(finalScore, 25);
  }
  
  // PENALTIES
  if (numResult.hasNumberDiff && numResult.matched < notaSig.numbers.size) {
    const missingRatio = 1 - (numResult.matched / notaSig.numbers.size);
    finalScore *= (1 - missingRatio * 0.5);
  }
  if (codeResult.hasNumberDiff && codeResult.matched === 0) finalScore *= 0.6;
  if (variantResult.mismatch) finalScore *= 0.85;
  
  // BONUSES
  if (notaSig.sorted === dbSig.sorted && notaSig.sorted.length > 5) finalScore = Math.max(finalScore, 95);
  if (notaSig.compact === dbSig.compact && notaSig.compact.length > 5) finalScore = Math.max(finalScore, 95);
  
  const sim = 1 - (levenshtein(notaSig.compact, dbSig.compact) / Math.max(notaSig.compact.length, dbSig.compact.length));
  // Bonus kemiripan string TIDAK berlaku kalau angka beda — "3,3 L" vs "3,9 L"
  // beda 1 huruf tapi barangnya beda ukuran.
  if (!numResult.hasNumberDiff) {
    if (sim > 0.90) finalScore = Math.max(finalScore, 90);
    else if (sim > 0.80) finalScore = Math.max(finalScore, 80);
  }
  
  if (numResult.matched === notaSig.numbers.size && 
      wordResult.matched >= notaSig.words.size * 0.8 && 
      codeResult.matched === notaSig.codes.size) {
    finalScore = Math.min(100, finalScore + 15);
  }
  
  return {
    matchScore: Math.round(Math.max(0, Math.min(100, finalScore))),
    numResult, wordResult, codeResult, variantResult,
  };
}

// ═══ KALIBRASI NAMA ═══
// Susun ulang nama hasil scan sampai dapat yang paling pas: kata dipindah posisi
// (urutan bebas), digabung/urai tanda baca (strip/koma/titik/spasi), kata dibuang
// satu per satu sampai 2 kata. Ditambah kata: belum (lihat ponytail di bawah).
// Token diambil utuh dari nama asli supaya desimal "3,3" tidak pecah jadi "3 3".
function buatVarianNama(nama) {
  const tokens = String(nama || '').toUpperCase().trim().split(/\s+/).filter(Boolean);
  const v = new Set();
  if (tokens.length < 2) return [...v];
  v.add(tokens.join(' '));                          // normal
  v.add([...tokens].sort().join(' '));              // urutan kata bebas
  v.add(tokens.join(''));                           // tanpa spasi/tanda
  v.add(tokens.join('-'));                          // strip
  v.add(tokens.join(', '));                         // koma
  v.add(tokens.join('. '));                         // titik
  v.add(tokens.join('/'));                          // garis miring
  v.add(tokens.slice(0, -1).join(' '));             // potong ekor
  v.add(tokens.slice(1).join(' '));                 // potong kepala
  return [...v].filter(s => s.replace(/[\s\-/,\.]+/g, '').length >= 6);
}

// Buang kata: huruf murni atau tanda kualitas KW2. Angka/ukuran/spesifikasi
// (3,3 / 3R3 / 24CM) JANGAN pernah dibuang — itu pembeda barang.
function bolehBuangToken(t) {
  return /^[A-Z]+$/.test(t) || /^KW\d+$/.test(t);
}

// Upgrade skor kandidat top pakai varian nama — ambil hasil paling pas.
// 1) varian statis (urutan kata / tanda baca / gabung), lalu
// 2) greedy buang kata: berulang buang 1 kata yang paling menaikkan skor
//    (maks 4 langkah) — bebas jumlah kata nyasar, tak perlu kombinasi.
function kalibrasiNama(namaNota, kandidat) {
  if (!kandidat.length) return;
  const sigCache = new Map();
  const sigOf = n => {
    if (!sigCache.has(n)) sigCache.set(n, extractDeepSignature(n));
    return sigCache.get(n);
  };
  const lebihBaik = (r, lama) => !lama || r.matchScore > lama.matchScore ||
    (r.matchScore === lama.matchScore && r.wordResult.matched > lama.wordResult.matched);

  for (const c of kandidat) {
    for (const v of buatVarianNama(namaNota)) {
      const r = hitungSkorDeep(sigOf(v), c.dbSig);
      if (lebihBaik(r, c)) Object.assign(c, r, { varianNama: v });
    }
    let curNama = c.varianNama || namaNota;
    for (let langkah = 0; langkah < 4; langkah++) {
      const tokens = String(curNama).toUpperCase().trim().split(/\s+/).filter(Boolean);
      let bestV = null, bestR = null;
      for (let i = 0; i < tokens.length; i++) {
        if (!bolehBuangToken(tokens[i])) continue;
        const sisa = tokens.filter((_, j) => j !== i);
        if (sisa.length < 2) continue;
        const v = sisa.join(' ');
        const r = hitungSkorDeep(sigOf(v), c.dbSig);
        if (lebihBaik(r, bestR)) { bestR = r; bestV = v; }
      }
      if (bestR && lebihBaik(bestR, c)) {
        Object.assign(c, bestR, { varianNama: bestV });
        curNama = bestV;
      } else break;
    }
  }
}

function matchBarangHomebase(namaNotaOri, dbIndexOverride, opts = {}) {
  if (!namaNotaOri || !DATA_BARANG.length) return null;
  
  const floor = Number.isFinite(opts.floor) ? opts.floor : 15;
  const dbIndex = dbIndexOverride || buildDatabaseIndex();
  const notaSig = extractDeepSignature(namaNotaOri);
  const notaNormalized = normalizeForMatch(namaNotaOri);
  
  if (notaSig.numbers.size === 0 && notaSig.words.size === 0 && notaSig.codes.size === 0) return null;
  
  // EXACT MATCH
  const notaSorted = notaNormalized.split(/\s+/).sort().join(' ');
  const notaCompact = notaNormalized.replace(/\s+/g, '');
  
  for (const dbItem of dbIndex) {
    if (dbItem.normalized === notaNormalized || 
        dbItem.sortedString === notaSorted ||
        dbItem.compactString === notaCompact) {
      return { item: dbItem.item, matchScore: 100, matchType: 'exact', flags: [], details: {}, alternatives: [] };
    }
  }
  
  // DEEP SCORING
  const scored = [];
  
  dbIndex.forEach(dbItem => {
    const dbSig = extractDeepSignature(dbItem.item.nama);
    const r = hitungSkorDeep(notaSig, dbSig);
    
    if (r.matchScore >= floor) {
      scored.push({ item: dbItem.item, dbSig, ...r });
    }
  });
  
  if (!scored.length) return null;
  // Peringkat dipimpin kesamaan KATA (identitas barang) — kebetulan angka/kode
  // jangan menang atas barang yang benar2 sekeluarga (donat nyasar ke MUG "3.3").
  scored.sort((a, b) => (b.wordResult.matched - a.wordResult.matched) || (b.matchScore - a.matchScore));
  
  // Kalibrasi nama: susun ulang kata/tanda baca & buang kata pada top kandidat
  kalibrasiNama(namaNotaOri, scored.slice(0, 20));
  scored.sort((a, b) => (b.matchScore - a.matchScore) || (b.wordResult.matched - a.wordResult.matched));
  
  const best = scored[0];
  const bestSig = extractDeepSignature(best.item.nama);
  
  const flags = [];
  if (best.numResult.hasNumberDiff && best.numResult.matched < notaSig.numbers.size) flags.push('angka-beda');
  if (best.codeResult.hasNumberDiff && best.codeResult.matched === 0) flags.push('kode-angka-beda');
  if (best.variantResult.mismatch) flags.push('variant-beda');
  
  const alternatives = [];
  for (let i = 1; i < scored.length && alternatives.length < 3; i++) {
    const cand = scored[i];
    if (cand.item.kode === best.item.kode) continue;
    const selisih = best.matchScore - cand.matchScore;
    if (cand.matchScore >= 40 || selisih <= 30) {
      alternatives.push({ item: cand.item, matchScore: cand.matchScore });
    }
  }
  
  return {
    item: best.item,
    matchScore: best.matchScore,
    matchType: best.matchScore >= 90 ? 'high' : best.matchScore >= 70 ? 'medium' : 'low',
    flags,
    details: {
      notaSuffixes: notaSig.shortCodes,
      dbSuffixes: bestSig.shortCodes,
      notaNumbers: [...notaSig.numbers],
      dbNumbers: [...bestSig.numbers],
    },
    alternatives,
  };
}

// Reset DB cache saat loadExcel
if (typeof loadExcel === 'function') {
  const _origLoadExcel = loadExcel;
  loadExcel = function() {
    const r = _origLoadExcel.apply(this, arguments);
    resetDBIndex();
    return r;
  };
}

// ═══ FORMAT PERBANDINGAN ═══

function formatPerbandinganHomebase(hasilBanding, tokoKode) {
  const namaToko = NAMA_TOKO[tokoKode] || 'Toko';
  let m = `🏠 *PERBANDINGAN HARGA HOMEBASE*\n🏦 ${namaToko}\n📅 ${getTanggalIndonesia()}\n${GARIS_TEBAL}\n\n`;
  let totalNaik = 0, totalTurun = 0, totalSama = 0, totalTidakMatch = 0, totalDikonversi = 0;
  
  hasilBanding.forEach((item, i) => {
    const konv = konversiHargaKePcs(item);
    if (konv.dikonversi) totalDikonversi++;
    
    m += `*${i+1}. ${escapeMd(item.namaNota)}*\n`;
    if (konv.dikonversi) m += `   📏 *${item.satuan}* (÷${konv.faktorKonversi} = per PCS)\n`;
    else m += `   📏 ${item.satuan}\n`;
    
    if (!item.matched) {
      totalTidakMatch++;
      m += `   ❌ _Tidak match_\n`;
      if (konv.dikonversi) {
        m += `   💰 HPP: ${formatRp(item.hpp)}/${item.satuan} = ${formatRp(konv.hppPcs)}/PCS\n`;
        m += `   B: ${formatRp(konv.hargaBPcsBulat)}/PCS | D: ${formatRp(konv.hargaDPcsBulat)}/PCS\n\n`;
      } else {
        m += `   💰 HPP: ${formatRp(item.hpp)} | B: ${formatRp(item.hargaB)} | D: ${formatRp(item.hargaD)}\n\n`;
      }
      return;
    }
    
    const db = item.matched;
    let matchIcon = db.matchScore >= 90 ? '✅' : db.matchScore >= 70 ? '🔗' : db.matchScore >= 50 ? '⚠️' : '❓';
    let warnText = db.matchScore < 70 ? ' _(perlu review)_' : '';
    
    m += `   ${matchIcon} → _${escapeMd(db.item.nama)}_ (${db.matchScore}%)${warnText}\n`;
    m += `   🔖 \`${db.item.kode}\`\n`;
    
    if (db.alternatives && db.alternatives.length > 0) {
      m += `   💡 *Alternatif mirip:*\n`;
      db.alternatives.forEach((alt, ai) => {
        const altIcon = alt.matchScore >= 70 ? '🔗' : '⚠️';
        m += `      ${altIcon} ${ai+1}. _${escapeMd(alt.item.nama)}_ (${alt.matchScore}%) \`${alt.item.kode}\`\n`;
      });
    }
    
    if (db.flags && db.flags.length > 0) {
      if (db.flags.includes('kode-angka-beda')) m += `   ⚠️ Kode angka BEDA!\n`;
      if (db.flags.includes('angka-beda')) m += `   ⚠️ Ada angka yang tidak cocok!\n`;
      if (db.flags.includes('variant-beda')) {
        const ns = db.details?.notaSuffixes || [], ds = db.details?.dbSuffixes || [];
        if (ns.length > 0 && ds.length === 0) m += `   ⚠️ Nota variant "${ns.join(', ')}" - Excel tidak\n`;
        else if (ds.length > 0 && ns.length === 0) m += `   ⚠️ Excel variant "${ds.join(', ')}" - Nota tidak\n`;
        else m += `   ⚠️ Variant: [${ns.join('/')}] vs [${ds.join('/')}]\n`;
      }
    }
    
    // HPP
    if (item.hpp > 0) {
      m += konv.dikonversi
        ? `   💰 HPP: ${formatRp(item.hpp)}/${item.satuan} → *${formatRp(konv.hppPcs)}/PCS*\n`
        : `   💰 HPP: ${formatRp(item.hpp)}\n`;
    }
    
    // ECER (D) - pakai harga BULAT (kelipatan 1000)
    const hargaEcer = db.item.harga[tokoKode]?.ecer || 0;
    if (konv.dikonversi && konv.hargaDPcsBulat > 0 && hargaEcer > 0) {
      const s = konv.hargaDPcsBulat - hargaEcer;
      const st = s === 0 ? '✅' : s > 0 ? '📈' : '📉';
      if (s > 0) totalNaik++; else if (s < 0) totalTurun++; else totalSama++;
      
      m += `   🏷️ Ecer: ${formatRp(item.hargaD)}/${item.satuan} ÷${konv.faktorKonversi} = ${formatRp(konv.hargaDPcs)} → *${formatRp(konv.hargaDPcsBulat)}*/PCS\n`;
      m += `      vs Excel: ${formatRp(hargaEcer)} ${st}${s !== 0 ? ` (${s>0?'+':''}${formatRp(s)})` : ''}\n`;
    } else if (!konv.dikonversi && konv.hargaDPcs > 0 && hargaEcer > 0) {
      const s = konv.hargaDPcs - hargaEcer;
      const st = s === 0 ? '✅' : s > 0 ? '📈' : '📉';
      if (s > 0) totalNaik++; else if (s < 0) totalTurun++; else totalSama++;
      m += `   🏷️ Ecer: ${formatRp(konv.hargaDPcs)} vs ${formatRp(hargaEcer)} ${st}${s !== 0 ? ` (${s>0?'+':''}${formatRp(s)})` : ''}\n`;
    }
    
    // GROSIR (B) - pakai harga BULAT (kelipatan 500)
    const hargaAmbil = db.item.harga[tokoKode]?.ambil || 0;
    if (konv.dikonversi && konv.hargaBPcsBulat > 0 && hargaAmbil > 0) {
      const s = konv.hargaBPcsBulat - hargaAmbil;
      const st = s === 0 ? '✅' : s > 0 ? '📈' : '📉';
      
      m += `   📦 Grosir: ${formatRp(item.hargaB)}/${item.satuan} ÷${konv.faktorKonversi} = ${formatRp(konv.hargaBPcs)} → *${formatRp(konv.hargaBPcsBulat)}*/PCS\n`;
      m += `      vs Excel: ${formatRp(hargaAmbil)} ${st}${s !== 0 ? ` (${s>0?'+':''}${formatRp(s)})` : ''}\n`;
    } else if (!konv.dikonversi && konv.hargaBPcs > 0 && hargaAmbil > 0) {
      const s = konv.hargaBPcs - hargaAmbil;
      const st = s === 0 ? '✅' : s > 0 ? '📈' : '📉';
      m += `   📦 Grosir: ${formatRp(konv.hargaBPcs)} vs ${formatRp(hargaAmbil)} ${st}${s !== 0 ? ` (${s>0?'+':''}${formatRp(s)})` : ''}\n`;
    }
    m += '\n';
  });
  
  m += `${GARIS_TEBAL}\n📊 *RINGKASAN:*\n📦 Total: ${hasilBanding.length}\n🔗 Match: ${hasilBanding.length - totalTidakMatch}\n❌ Tidak match: ${totalTidakMatch}\n🔄 Konversi (lusin→pcs): ${totalDikonversi}\n📈 NAIK: ${totalNaik} | 📉 TURUN: ${totalTurun} | ✅ SAMA: ${totalSama}\n`;
  return m;
}

// Format NK: Harga A (nota, per PCS) vs HPP iPos Nasional Kitchen SAJA.
function formatPerbandinganHomebaseNk(hasilBanding) {
  let m = `🏠 *PERBANDINGAN HARGA A vs HPP iPOS NK*\n🏦 ${NAMA_TOKO.nk || 'Nasional Kitchen'}\n📅 ${getTanggalIndonesia()}\n${GARIS_TEBAL}\n\n`;
  let totalSama = 0, totalBeda = 0, totalTidakMatch = 0, totalDikonversi = 0, totalSelisih = 0;

  hasilBanding.forEach((item, i) => {
    const konv = konversiHargaAKePcs(item);
    if (konv.dikonversi) totalDikonversi++;

    m += `*${i+1}. ${escapeMd(item.namaNota)}*\n`;
    if (konv.dikonversi) m += `   📏 *${item.satuan}* (÷${konv.faktorKonversi} = per PCS)\n`;
    else m += `   📏 ${item.satuan}\n`;

    // Cocok utk dibandingkan HPP: skor >= 45. Di bawah itu = belum pas, jangan
    // bandingkan harga barang yang salah.
    const db = (item.matched && item.matched.matchScore >= 45) ? item.matched : null;

    if (!db) {
      totalTidakMatch++;
      m += `   ❌ _Tidak cocok di iPos NK_`;
      if (item.matched) {
        m += ` — paling mirip: _${escapeMd(item.matched.item.nama)}_ (${item.matched.matchScore}%)`;
        (item.matched.alternatives || []).slice(0, 2).forEach(a => {
          m += `\n      💡 _${escapeMd(a.item.nama)}_ (${a.matchScore}%)`;
        });
      }
      m += `\n`;
      m += `   💰 Harga A: ${formatRp(item.hargaA)}${konv.dikonversi ? `/${item.satuan} = ${formatRp(konv.hargaABulat)}/PCS _(bulat atas 500)_` : ` _(bulat atas 500)_`}\n\n`;
      return;
    }

    const matchIcon = db.matchScore >= 90 ? '✅' : db.matchScore >= 70 ? '🔗' : '⚠️';
    const warnText = db.matchScore < 70 ? ' _(perlu review)_' : '';
    m += `   ${matchIcon} → _${escapeMd(db.item.nama)}_ (${db.matchScore}%)${warnText}\n`;
    m += `   🔖 \`${db.item.kode}\`\n`;

    const hppNk = db.item.harga.nk.hpp || 0;
    const aPcs = konv.hargaABulat;
    m += konv.dikonversi
      ? `   💰 Harga A: ${formatRp(item.hargaA)}/${item.satuan} → *${formatRp(aPcs)}/PCS* _(bulat atas 500)_\n`
      : `   💰 Harga A: *${formatRp(aPcs)}* _(bulat atas 500)_\n`;
    m += `   🏷️ HPP iPos NK: ${formatRp(hppNk)}\n`;

    if (hppNk > 0 && aPcs > 0) {
      const s = aPcs - hppNk;
      if (s === 0) { totalSama++; m += `   📊 Selisih: ✅ SAMA\n`; }
      else {
        totalBeda++; totalSelisih += Math.abs(s);
        m += `   📊 Selisih: ${s > 0 ? `📈 +${formatRp(s)} (A > HPP)` : `📉 -${formatRp(Math.abs(s))} (A < HPP)`}\n`;
      }
    } else {
      m += `   📊 Selisih: - (nilai 0)\n`;
    }
    m += '\n';
  });

  m += `${GARIS_TEBAL}\n📊 *RINGKASAN NK:*\n📦 Total: ${hasilBanding.length}\n🔗 Match: ${hasilBanding.length - totalTidakMatch}\n❌ Tidak match: ${totalTidakMatch}\n🔄 Konversi ke PCS: ${totalDikonversi}\n✅ SAMA HPP: ${totalSama} | ⚠️ BEDA: ${totalBeda}${totalBeda ? ` (Σ ${formatRp(totalSelisih)})` : ''}\n`;
  return m;
}

// ═══ GENERATE EXCEL ═══

function generateExcelHomebase(hasilBanding, tokoKode) {
  const namaToko = NAMA_TOKO[tokoKode] || 'Toko';
  const rows = [];
  
  hasilBanding.forEach(item => {
    const konv = konversiHargaKePcs(item);
    const db = item.matched;
    const hargaEcer = db ? (db.item.harga[tokoKode]?.ecer || 0) : 0;
    const hargaAmbil = db ? (db.item.harga[tokoKode]?.ambil || 0) : 0;
    
    // Selisih pakai harga BULAT
    const notaEcerFinal = konv.dikonversi ? konv.hargaDPcsBulat : konv.hargaDPcs;
    const notaGrosirFinal = konv.dikonversi ? konv.hargaBPcsBulat : konv.hargaBPcs;
    const selisihEcer = notaEcerFinal > 0 && hargaEcer > 0 ? notaEcerFinal - hargaEcer : 0;
    const selisihAmbil = notaGrosirFinal > 0 && hargaAmbil > 0 ? notaGrosirFinal - hargaAmbil : 0;
    
    let warningNotes = '';
    if (db && db.flags) {
      if (db.flags.includes('kode-angka-beda')) warningNotes += 'KODE ANGKA BEDA! ';
      if (db.flags.includes('angka-beda')) warningNotes += 'ANGKA BEDA! ';
      if (db.flags.includes('variant-beda')) {
        const ns = db.details?.notaSuffixes || [], ds = db.details?.dbSuffixes || [];
        warningNotes += `Variant Nota[${ns.join('/')}] vs Excel[${ds.join('/')}] `;
      }
    }
    
    let altText = '';
    if (db && db.alternatives && db.alternatives.length > 0) {
      altText = db.alternatives.map(a => `${a.item.kode} - ${a.item.nama} (${a.matchScore}%)`).join(' | ');
    }
    
    rows.push({
      'Nama Barang (Nota)': item.namaNota,
      'Satuan': item.satuan,
      'Faktor': konv.faktorKonversi > 1 ? `÷${konv.faktorKonversi}` : '-',
      'Nama Barang (Excel)': db ? db.item.nama : 'TIDAK DITEMUKAN',
      'Kode': db ? db.item.kode : '-',
      'Match %': db ? db.matchScore + '%' : '0%',
      'Warning': warningNotes.trim(),
      'Alternatif Mirip': altText,
      'HPP Nota': item.hpp,
      'HPP/PCS': konv.hppPcs,
      'Harga B Nota': item.hargaB,
      'B/PCS (floor)': konv.hargaBPcs,
      'B/PCS (bulat 500)': konv.hargaBPcsBulat,
      'Harga D Nota': item.hargaD,
      'D/PCS (floor)': konv.hargaDPcs,
      'D/PCS (bulat 1000)': konv.hargaDPcsBulat,
      'Ecer Excel': hargaEcer,
      'Selisih Ecer': selisihEcer,
      'Status Ecer': (notaEcerFinal === 0 || hargaEcer === 0) ? '-' : selisihEcer === 0 ? 'SAMA' : selisihEcer > 0 ? 'NAIK' : 'TURUN',
      'Ambil Excel': hargaAmbil,
      'Selisih Grosir': selisihAmbil,
      'Status Grosir': (notaGrosirFinal === 0 || hargaAmbil === 0) ? '-' : selisihAmbil === 0 ? 'SAMA' : selisihAmbil > 0 ? 'NAIK' : 'TURUN',
    });
  });
  
  const wb = xlsx.utils.book_new();
  const ws = xlsx.utils.json_to_sheet(rows);
  ws['!cols'] = [
    {wch:40},{wch:6},{wch:6},{wch:40},{wch:12},{wch:8},{wch:30},{wch:60},
    {wch:12},{wch:12},{wch:12},{wch:12},{wch:14},{wch:12},{wch:12},{wch:14},
    {wch:12},{wch:12},{wch:10},{wch:12},{wch:12},{wch:10},
  ];
  xlsx.utils.book_append_sheet(wb, ws, `Homebase ${namaToko}`);
  
  const filePath = path.join(CONFIG.paths.storage, `temp_homebase_${tokoKode}_${Date.now()}.xlsx`);
  xlsx.writeFile(wb, filePath);
  return filePath;
}

// Excel NK: kolom Harga A vs HPP iPos NK saja (tanpa B/D).
function generateExcelHomebaseNk(hasilBanding) {
  const rows = [];
  hasilBanding.forEach(item => {
    const konv = konversiHargaAKePcs(item);
    // Sama dengan format chat: skor < 45 = belum cocok, jangan bandingkan HPP
    const db = (item.matched && item.matched.matchScore >= 45) ? item.matched : null;
    const hppNk = db ? (db.item.harga.nk.hpp || 0) : 0;
    const aPcs = konv.hargaABulat;
    const selisih = (aPcs > 0 && hppNk > 0) ? aPcs - hppNk : 0;
    rows.push({
      'Nama Barang (Nota)': item.namaNota,
      'Satuan': item.satuan,
      'Faktor': konv.faktorKonversi > 1 ? `÷${konv.faktorKonversi}` : '-',
      'Nama Barang (iPos NK)': db ? db.item.nama
        : (item.matched ? `MIRIP: ${item.matched.item.nama} (belum pas)` : 'TIDAK DITEMUKAN'),
      'Kode': db ? db.item.kode : '-',
      'Match %': item.matched ? item.matched.matchScore + '%' : '0%',
      'Harga A Nota': item.hargaA,
      'Harga A/PCS': konv.hargaAPcs,
      'Harga A/PCS (Bulat 500)': aPcs,
      'HPP iPos NK': hppNk,
      'Selisih (A/PCS - HPP)': selisih,
      'Status': (aPcs === 0 || hppNk === 0) ? '-' : selisih === 0 ? 'SAMA' : selisih > 0 ? 'A > HPP' : 'A < HPP',
    });
  });
  const wb = xlsx.utils.book_new();
  const ws = xlsx.utils.json_to_sheet(rows);
  ws['!cols'] = [{wch:40},{wch:6},{wch:6},{wch:40},{wch:12},{wch:8},{wch:14},{wch:14},{wch:18},{wch:14},{wch:18},{wch:10}];
  xlsx.utils.book_append_sheet(wb, ws, 'Homebase NK');
  const filePath = path.join(CONFIG.paths.storage, `temp_homebase_nk_${Date.now()}.xlsx`);
  xlsx.writeFile(wb, filePath);
  return filePath;
}

// ═══ MAIN HANDLER ═══

async function handleHomebaseMode(chatId, userId, message, imageBuffer, session) {
  const low = (message || '').toLowerCase().trim();
  const tokoKode = session.homebaseToko;
  const namaToko = NAMA_TOKO[tokoKode];
  
  if (low === 'batal' || low === '/batal') {
    resetSesi(userId);
    return kirim(chatId, '✅ Dibatalkan.', { reply_markup: kbMainMenu(userId) });
  }
  
  if (low === 'selesai' || low === 'export') {
    const items = session.homebaseItems || [];
    if (!items.length) return kirim(chatId, '⚠️ Belum ada data. Kirim foto nota dulu!');
    
    await kirim(chatId, '📊 _Membuat laporan perbandingan..._');
    
    // Aturan NK: bandingkan Harga A (nota) vs HPP iPos NK saja
    const isNk = tokoKode === 'nk';
    const dbIndexNk = isNk ? buildDatabaseIndexNk() : null;
    const hasilBanding = items.map(item => isNk
      ? {
          namaNota: item.nama, satuan: item.satuan, hargaA: item.hargaA,
          // floor 5: kandidat lemah tetap tampil sbg "paling mirip" (gate tampilan 45)
          matched: matchBarangHomebase(item.nama, dbIndexNk, { floor: 5 }),
        }
      : {
          namaNota: item.nama, satuan: item.satuan,
          hpp: item.hpp, hargaB: item.hargaB, hargaD: item.hargaD,
          matched: matchBarangHomebase(item.nama),
        });
    
    // NK: urutan BARU diubah — tetap sesuai hasil scan foto (user: jangan diurutkan alfabetis).
    // Toko lain: perilaku lama (matched dulu, lalu alfabetis).
    if (!isNk) {
      hasilBanding.sort((a, b) => {
        if (a.matched && !b.matched) return -1;
        if (!a.matched && b.matched) return 1;
        return a.namaNota.localeCompare(b.namaNota, 'id');
      });
    }

    if (isNk) await kirim(chatId, formatPerbandinganHomebaseNk(hasilBanding));
    else await kirim(chatId, formatPerbandinganHomebase(hasilBanding, tokoKode));
    
    try {
      const excelPath = isNk ? generateExcelHomebaseNk(hasilBanding) : generateExcelHomebase(hasilBanding, tokoKode);
      await bot.sendDocument(chatId, excelPath, {}, {
        filename: isNk
          ? `Homebase_NK_${getTanggalSlash(false).replace(/\//g, '-')}.xlsx`
          : `Homebase_${tokoKode.toUpperCase()}_${getTanggalSlash(false).replace(/\//g, '-')}.xlsx`,
      });
      try { fs.unlinkSync(excelPath); } catch(e) {}
    } catch(err) {
      log.error('HB-EXCEL', err.message);
      await kirim(chatId, '❌ Gagal buat Excel: ' + err.message);
    }
    
    resetSesi(userId);
    await kirim(chatId, '✅ *Perbandingan Homebase selesai!*', { reply_markup: kbMainMenu(userId) });
    return;
  }
  
  if (low === 'review' || low === 'lihat') {
    const items = session.homebaseItems || [];
    if (!items.length) return kirim(chatId, '⚠️ Belum ada data.');
    
    const isNk = tokoKode === 'nk';
    let m = `📋 *REVIEW HOMEBASE${isNk ? ' (NK)' : ''}*\n🏦 ${namaToko}\n${GARIS_TEBAL}\n📦 Total: ${items.length} item\n\n`;
    items.forEach((item, i) => {
      if (isNk) {
        const konv = konversiHargaAKePcs(item);
        m += `${i+1}. *${escapeMd(item.nama)}*\n   ${item.satuan} | Harga A: ${formatRp(item.hargaA)}${konv.dikonversi ? ` (=${formatRp(konv.hargaABulat)}/pcs)` : ''}\n\n`;
      } else {
        m += `${i+1}. *${escapeMd(item.nama)}*\n   ${item.satuan} | HPP: ${formatRp(item.hpp)} | B: ${formatRp(item.hargaB)} | D: ${formatRp(item.hargaD)}\n\n`;
      }
    });
    
    await kirim(chatId, m, {
      reply_markup: { inline_keyboard: [
        [{ text: '📊 Selesai & Bandingkan', callback_data: 'homebase:selesai' }],
        [{ text: '🗑️ Reset', callback_data: 'homebase:reset' }],
        [{ text: '🔙 Batal', callback_data: 'menu:main' }],
      ]}
    });
    return;
  }
  
  if (imageBuffer) {
    // ═══ ALUR NK: kolom A saja + wajib semua baris terbaca ═══
    if (tokoKode === 'nk') {
      await kirim(chatId, '📸 _Sedang scan nota NK (multi-pass + cek kelengkapan, 60-120 detik)..._');
      try {
        const hasil = await scanHomebaseMultiPassNk(imageBuffer);
        log.info('HB-NK', `Scanned: ${hasil.items.length}/${hasil.jumlahBaris}`);
        
        if (!hasil.items.length) {
          await kirim(chatId,
            `⚠️ *Tidak ada barang terdeteksi*\n${GARIS_TIPIS}\n\n💡 Tips:\n1. Foto ASLI (jangan forward WA)\n2. Lurus dari atas\n3. Zoom sampai jelas\n4. Bagi 2-3 foto kalau panjang\n\n📸 Coba lagi.`,
            { reply_markup: { inline_keyboard: [[{ text: '🔙 Batal', callback_data: 'menu:main' }]] }}
          );
          return;
        }
        
        // NK: baris dengan nama sama persis = baris berbeda (sesuai foto). Merge per
        // kemunculan ke-n via gabungItemNk — foto ULANG nota sama tetap tidak dobel.
        const existing = session.homebaseItems || [];
        const merged = gabungItemNk(existing, hasil.items);
        const newItems = merged.slice(existing.length);
        updateSesi(userId, { homebaseItems: merged });
        
        let m = `✅ *Scan ${hasil.items.length} item (dari ${hasil.jumlahBaris} baris nota)*\n🆕 Baru: ${newItems.length} | Total: ${merged.length}\n${GARIS_TEBAL}\n\n`;
        
        newItems.slice(0, 8).forEach((si, i) => {
          const konv = konversiHargaAKePcs(si);
          m += `*${i+1}. ${escapeMd(si.nama)}*\n`;
          m += `   📏 ${si.satuan}`;
          if (konv.dikonversi) m += ` (÷${konv.faktorKonversi} = ${formatRp(konv.hargaABulat)}/pcs)`;
          m += ` | Harga A: ${formatRp(si.hargaA)}\n\n`;
        });
        if (newItems.length > 8) m += `_... +${newItems.length - 8} lainnya_\n\n`;
        
        // Laporan kelengkapan (aturan NK: 42 baris nota = 42 hasil scan)
        if (hasil.kurang > 0) {
          m += `⚠️ *${hasil.kurang} baris TIDAK terbaca!*\nNota ${hasil.jumlahBaris} baris, baru ${hasil.items.length} terbaca.\n📸 Foto ulang bagian yang kurang (zoom jelas) - item sama otomatis tidak dobel.\n\n`;
        } else {
          m += `✅ Semua ${hasil.jumlahBaris} baris nota terbaca.\n\n`;
        }
        m += `${GARIS_TIPIS}\n📸 Kirim foto lagi atau pilih:`;
        
        await kirim(chatId, m, {
          reply_markup: { inline_keyboard: [
            [{ text: '📊 Selesai & Bandingkan', callback_data: 'homebase:selesai' }],
            [{ text: '📋 Review Semua', callback_data: 'homebase:review' }],
            [{ text: '🔙 Batal', callback_data: 'menu:main' }],
          ]}
        });
      } catch(err) {
        log.error('HB-NK-SCAN', err.message);
        await kirim(chatId, '❌ Gagal: ' + err.message + '\n\n📸 Coba lagi.');
      }
      return;
    }
    
    await kirim(chatId, '📸 _Sedang scan nota (multi-pass, 60-90 detik)..._');
    
    try {
      const scannedItems = await scanHomebaseMultiPass(imageBuffer);
      log.info('HB', `Scanned: ${scannedItems.length} items`);
      
      if (!scannedItems.length) {
        await kirim(chatId,
          `⚠️ *Tidak ada barang terdeteksi*\n${GARIS_TIPIS}\n\n💡 Tips:\n1. Foto ASLI (jangan forward WA)\n2. Lurus dari atas\n3. Zoom sampai jelas\n4. Bagi 2-3 foto kalau panjang\n\n📸 Coba lagi.`,
          { reply_markup: { inline_keyboard: [[{ text: '🔙 Batal', callback_data: 'menu:main' }]] }}
        );
        return;
      }
      
      const existing = session.homebaseItems || [];
      const newItems = [];
      scannedItems.forEach(si => {
        if (!existing.some(ex => ex.nama === si.nama)) {
          existing.push(si);
          newItems.push(si);
        }
      });
      updateSesi(userId, { homebaseItems: existing });
      
      let m = `✅ *Scan ${scannedItems.length} item!*\n🆕 Baru: ${newItems.length} | Total: ${existing.length}\n${GARIS_TEBAL}\n\n`;
      
      newItems.slice(0, 8).forEach((si, i) => {
        const match = matchBarangHomebase(si.nama);
        const konv = konversiHargaKePcs(si);
        
        m += `*${i+1}. ${escapeMd(si.nama)}*\n`;
        m += `   📏 ${si.satuan}`;
        if (konv.dikonversi) m += ` (÷${konv.faktorKonversi})`;
        m += ` | HPP: ${formatRp(si.hpp)} | B: ${formatRp(si.hargaB)} | D: ${formatRp(si.hargaD)}\n`;
        
        if (si.hargaB > 0 && si.hargaD > 0 && si.hargaB > si.hargaD) {
          m += `   ⚠️ _Harga B > D (terswap otomatis)_\n`;
        }
        
        if (match) {
          const icon = match.matchScore >= 90 ? '✅' : match.matchScore >= 70 ? '🔗' : '⚠️';
          m += `   ${icon} → _${escapeMd(match.item.nama.substring(0, 45))}_ (${match.matchScore}%)`;
          if (match.alternatives && match.alternatives.length > 0) m += ` +${match.alternatives.length} alt`;
          m += '\n';
        } else {
          m += `   ❌ _Belum match_\n`;
        }
        m += '\n';
      });
      
      if (newItems.length > 8) m += `_... +${newItems.length - 8} lainnya_\n\n`;
      m += `${GARIS_TIPIS}\n📸 Kirim foto lagi atau pilih:`;
      
      await kirim(chatId, m, {
        reply_markup: { inline_keyboard: [
          [{ text: '📊 Selesai & Bandingkan', callback_data: 'homebase:selesai' }],
          [{ text: '📋 Review Semua', callback_data: 'homebase:review' }],
          [{ text: '🔙 Batal', callback_data: 'menu:main' }],
        ]}
      });
    } catch(err) {
      log.error('HB-SCAN', err.message);
      await kirim(chatId, '❌ Gagal: ' + err.message + '\n\n📸 Coba lagi.');
    }
    return;
  }
  
  await kirim(chatId,
    `📸 *Kirim FOTO nota Homebase*\n${GARIS_TIPIS}\n🏦 ${namaToko}\n📦 Data: ${(session.homebaseItems || []).length} item\n\n💡 Tips: Foto asli, lurus, zoom jelas, bagi 2-3 foto kalau panjang.`,
    { reply_markup: { inline_keyboard: [
      [{ text: '📋 Review', callback_data: 'homebase:review' }],
      [{ text: '📊 Selesai', callback_data: 'homebase:selesai' }],
      [{ text: '🔙 Batal', callback_data: 'menu:main' }],
    ]}}
  );
}
// ════════════════════════════════════════════════════════════════
//   32. COMMAND HANDLERS
// ════════════════════════════════════════════════════════════════
// ═══ AUDIT LOG untuk aktivitas sensitif ═══
const AUDIT_LOG_FILE = path.join(CONFIG.paths.storage, 'audit.log');

function auditLog(userId, action, details = '') {
  const timestamp = getJamSekarang();
  const nama = getNama(userId) || 'Unknown';
  const isAdminUser = isAdmin(userId) ? 'ADMIN' : 'USER';
  const entry = `[${timestamp}] [${isAdminUser}] ${nama} (${userId}) → ${action} | ${details}\n`;
  
  try {
    fs.appendFileSync(AUDIT_LOG_FILE, entry);
  } catch(e) {
    log.error('AUDIT', 'Fail write: ' + e.message);
  }
  
  // Notif ke admin untuk aktivitas SUPER sensitif
  const SENSITIVE_ACTIONS = ['LOGIN_FAILED', 'MEMBER_DELETED', 'CONFIG_CHANGED', 'BACKUP_DELETED'];
  if (SENSITIVE_ACTIONS.includes(action) && CONFIG.adminId) {
    try {
      bot.sendMessage(CONFIG.adminId, 
        `🚨 *AUDIT ALERT*\n\n👤 ${nama} (${userId})\n📝 Action: *${action}*\n${details ? '📋 Detail: ' + details : ''}\n⏰ ${timestamp}`,
        { parse_mode: 'Markdown' }
      );
    } catch(e) {}
  }
}

// Wrap command sensitif untuk auto-log
bot.onText(/\/approve (\d+)/, (msg, match) => {
  if (!isAdmin(msg.from.id)) return;
  auditLog(msg.from.id, 'APPROVE_MEMBER', `Target: ${match[1]}`);
  approveUser(msg.chat.id, match[1]);
});

bot.onText(/\/reject (\d+)/, (msg, match) => {
  if (!isAdmin(msg.from.id)) return;
  auditLog(msg.from.id, 'REJECT_MEMBER', `Target: ${match[1]}`);
  rejectUser(msg.chat.id, match[1]);
});

bot.onText(/\/removemember (\d+)/, (msg, match) => {
  if (!isAdmin(msg.from.id)) return;
  auditLog(msg.from.id, 'MEMBER_DELETED', `Target: ${match[1]}`);
  const r = hapusMember(match[1]);
  kirim(msg.chat.id, r.ok ? '✅ Member dihapus' : '❌ ' + r.alasan);
});

// Command untuk lihat audit log (admin only)
bot.onText(/\/auditlog/, (msg) => {
  if (!isAdmin(msg.from.id)) return kirim(msg.chat.id, '🚫 Khusus admin.');
  
  try {
    if (!fs.existsSync(AUDIT_LOG_FILE)) {
      return kirim(msg.chat.id, '📋 Audit log kosong.');
    }
    
    const content = fs.readFileSync(AUDIT_LOG_FILE, 'utf8');
    const lines = content.trim().split('\n').slice(-30); // 30 terakhir
    
    let m = `📋 *AUDIT LOG (30 terakhir)*\n${GARIS_TEBAL}\n\n`;
    m += '```\n' + lines.join('\n') + '\n```';
    
    kirim(msg.chat.id, m);
  } catch(e) {
    kirim(msg.chat.id, '❌ Error: ' + e.message);
  }
});

bot.onText(/\/start/, (msg) => {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const userName = getNama(userId) || msg.from.first_name || 'Kakak';
  trackChat(userId, '/start', 'command');
  
  if (!isMember(userId)) {
    return kirim(chatId, buildGuestWelcome(userName, userId));
  }
  
  kirim(chatId, buildWelcome(userId, userName), { reply_markup: kbMainMenu(userId) });
});

bot.onText(/\/menu/, (msg) => {
  const userId = msg.from.id;
  if (!isMember(userId)) return kirim(msg.chat.id, buildGuestWelcome(msg.from.first_name, userId));
  resetSesi(userId);
  kirim(msg.chat.id, '📋 *MENU UTAMA*', { reply_markup: kbMainMenu(userId) });
});

bot.onText(/\/request (.+)/, (msg, match) => {
  const userId = msg.from.id;
  const nama = match[1].trim();
  
  if (isMember(userId)) {
    return kirim(msg.chat.id, '✅ Anda sudah jadi member!');
  }
  
  PENDING[userId] = { nama, timestamp: Date.now(), username: msg.from.username || '-' };
  saveJSON(CONFIG.paths.pending, PENDING);
  
  kirim(msg.chat.id,
    `✅ *Permintaan Terkirim!*\n👤 Nama: ${escapeMd(nama)}\n🆔 ID: \`${userId}\`\n\nAdmin akan review.`
  );
  
  if (CONFIG.adminId) {
    kirim(CONFIG.adminId,
      `🔔 *PERMINTAAN AKSES BARU*\n\n👤 ${escapeMd(nama)}\n🆔 \`${userId}\`\n📛 @${msg.from.username || '-'}`,
      { reply_markup: { inline_keyboard: [[
        { text: '✅ Approve', callback_data: `approve:${userId}` },
        { text: '❌ Reject', callback_data: `reject:${userId}` },
      ]]}}
    );
  }
});

bot.onText(/\/info/, (msg) => {
  const userId = msg.from.id;
  const uptime = Math.floor(process.uptime());
  kirim(msg.chat.id,
    `ℹ️ *INFO BOT*\n${GARIS_TEBAL}\n🤖 ${CONFIG.appName}\n📦 ${DATA_BARANG.length} barang\n👥 ${MEMBERS.length} members\n⏱️ Uptime: ${Math.floor(uptime/3600)}j ${Math.floor((uptime%3600)/60)}m\n\n*Your Info:*\n🆔 \`${userId}\`\n📛 ${getUserRole(userId)}`
  );
});

bot.onText(/\/gambar (.+)/, async (msg, match) => {
  const userId = msg.from.id;
  const chatId = msg.chat.id;
  if (!isMember(userId)) return kirim(chatId, '⚠️ Anda belum jadi member. Ketik /request <nama> dulu.');
  
  const prompt = match[1].trim();
  if (!prompt) return kirim(chatId, '⚠️ Format: /gambar <deskripsi gambar>');
  
  const status = await kirim(chatId, '🎨 _Sedang menggambar... (bisa 10-30 detik)_');
  try {
    const url = 'https://image.pollinations.ai/prompt/' + encodeURIComponent(prompt) + '?width=1024&height=1024&nologo=true&seed=' + Math.floor(Math.random()*100000);
    const resp = await axios.get(url, { responseType: 'arraybuffer', timeout: 120000 });
    if (!resp.data || resp.data.length < 1000) throw new Error('Gambar kosong');
    await bot.sendPhoto(chatId, Buffer.from(resp.data), { caption: `🎨 *${escapeMd(prompt)}*` });
    try { await bot.deleteMessage(chatId, status.message_id); } catch(e) {}
  } catch(err) {
    log.error('GAMBAR', err.message);
    await kirim(chatId, '❌ Gagal generate gambar: ' + (err.message || 'unknown error'));
  }
});

bot.onText(/\/addstaff (\d+)/, (msg, match) => {
  if (!isAdmin(msg.from.id)) return;
  const r = tambahRoleLaporan(match[1]);
  kirim(msg.chat.id, r.ok ? '✅ Staff laporan ditambahkan' : '❌ ' + r.alasan);
});

bot.onText(/\/removestaff (\d+)/, (msg, match) => {
  if (!isAdmin(msg.from.id)) return;
  const r = hapusRoleLaporan(match[1]);
  kirim(msg.chat.id, r.ok ? '✅ Staff laporan dihapus' : '❌ ' + r.alasan);
});

// Ubah nama member (admin)
bot.onText(/\/setnama (\d+) (.+)/, (msg, match) => {
  if (!isAdmin(msg.from.id)) return kirim(msg.chat.id, '🚫 Khusus admin.');
  
  const targetId = String(match[1]).trim();
  const namaBaru = match[2].trim();
  
  if (namaBaru.length < 2) {
    return kirim(msg.chat.id, '⚠️ Nama minimal 2 karakter.');
  }
  
  const namaLama = KONTAK[targetId] || '_(belum ada nama)_';
  const isMember = MEMBERS.includes(targetId);
  
  KONTAK[targetId] = namaBaru;
  saveJSON(CONFIG.paths.kontak, KONTAK);
  
  kirim(msg.chat.id,
    `✅ *Nama berhasil diubah!*\n${GARIS_TIPIS}\n\n` +
    `🆔 ID: \`${targetId}\`\n` +
    `📛 Nama Lama: ${escapeMd(namaLama)}\n` +
    `📛 Nama Baru: *${escapeMd(namaBaru)}*\n` +
    `👤 Status: ${isMember ? '✅ Member' : '⚠️ Bukan member'}`
  );
  
  // Notif ke user yang bersangkutan
  try {
    kirim(targetId, `✨ *Nama Anda diubah oleh admin*\n\nNama baru: *${escapeMd(namaBaru)}*`);
  } catch(e) {}
});

// Cari member by nama atau ID
bot.onText(/\/carimember (.+)/, (msg, match) => {
  if (!isAdmin(msg.from.id)) return kirim(msg.chat.id, '🚫 Khusus admin.');
  
  const query = match[1].trim().toLowerCase();
  const results = [];
  
  Object.entries(KONTAK).forEach(([id, nama]) => {
    if (id.includes(query) || nama.toLowerCase().includes(query)) {
      results.push({ id, nama, isMember: MEMBERS.includes(id) });
    }
  });
  
  if (results.length === 0) {
    return kirim(msg.chat.id, `❌ Tidak ada member yang cocok dengan "${escapeMd(query)}"`);
  }
  
  let m = `🔍 *HASIL PENCARIAN* (${results.length})\n${GARIS_TEBAL}\n\n`;
  results.slice(0, 20).forEach((r, i) => {
    m += `${i+1}. *${escapeMd(r.nama)}*\n`;
    m += `   🆔 \`${r.id}\`\n`;
    m += `   👤 ${r.isMember ? '✅ Member' : '⚠️ Bukan member'}\n`;
    m += `   ✏️ Ubah: \`/setnama ${r.id} [nama baru]\`\n\n`;
  });
  
  if (results.length > 20) m += `_... +${results.length - 20} lainnya_\n`;
  
  kirim(msg.chat.id, m);
});

// Hapus kontak (bukan member, hanya nama)
bot.onText(/\/hapuskontak (\d+)/, (msg, match) => {
  if (!isAdmin(msg.from.id)) return kirim(msg.chat.id, '🚫 Khusus admin.');
  
  const targetId = String(match[1]).trim();
  const namaLama = KONTAK[targetId];
  
  if (!namaLama) {
    return kirim(msg.chat.id, '⚠️ Kontak dengan ID tersebut tidak ditemukan.');
  }
  
  delete KONTAK[targetId];
  saveJSON(CONFIG.paths.kontak, KONTAK);
  
  kirim(msg.chat.id,
    `🗑️ *Kontak dihapus!*\n\n🆔 \`${targetId}\`\n📛 ${escapeMd(namaLama)}\n\n_Note: Ini hanya hapus nama, bukan hapus member. Untuk hapus member gunakan /removemember_`
  );
});

bot.onText(/\/reload/, async (msg) => {
  if (!isAdmin(msg.from.id)) return;
  // Non-blocking: parsing Excel di worker thread agar bot tetap menjawab Telegram.
  await loadExcelAsync({ syncIpos: false });
  const r = await iposBridge.syncStok(DATA_BARANG, { verbose: true });
  const rn = iposNk ? await iposNk.syncStok(DATA_BARANG, { verbose: true }) : null;
  const rk = iposKefa ? await iposKefa.syncStok(DATA_BARANG, { verbose: true }) : null;
  kirim(msg.chat.id,
    `✅ Excel reloaded! ${DATA_BARANG.length} barang\n` +
    (r.ok
      ? `🔄 iPos CP: ubah ${r.ubah}, baru ${r.baru}, hapus ${r.hapus} (dari ${r.total} item)`
      : `⚠️ iPos CP gagal: ${r.err} (pakai data Excel)`) +
    (iposNk
      ? (rn.ok
        ? `\n🔄 iPos NK: ubah ${rn.ubah}, baru ${rn.baru}, hapus ${rn.hapus} (dari ${rn.total} item)`
        : `\n⚠️ iPos NK gagal: ${rn.err} (pakai data Excel)`)
      : '\n⚪ iPos NK: belum dikonfigurasi (IPOS_NK_URL kosong)') +
    (iposKefa
      ? (rk.ok
        ? `\n🔄 iPos KEFA: ubah ${rk.ubah}, baru ${rk.baru}, hapus ${rk.hapus} (dari ${rk.total} item)`
        : `\n⚠️ iPos KEFA gagal: ${rk.err} (pakai data Excel)`)
      : '\n⚪ iPos KEFA: belum dikonfigurasi (IPOS_KEFA_URL kosong)'));
});

// Status koneksi iPos (admin)
bot.onText(/\/ipos/, async (msg) => {
  if (!isAdmin(msg.from.id)) return;
  const s = iposBridge.status();
  const sn = iposNk ? iposNk.status() : null;
  const sk = iposKefa ? iposKefa.status() : null;
  // PENJAGA-BACKUP: info backup terakhir per toko (umur = jarak ke data
  // terakhir sebelum API/DB mati; "baru saja" = fresh ≤1 mnt).
  const infoBackup = (tk) => {
    try {
      const ymd = ymdLokal(0);
      const lap = ambilBackupLaporan(tk, 'kasir', ymd);
      const har = ambilBackupHarga(tk);
      const umur = (ts) => {
        const m = Math.round((Date.now() - ts) / 60000);
        return m < 1 ? 'baru saja' : m < 60 ? `${m} mnt lalu` : `${Math.floor(m / 60)} jam ${m % 60} mnt lalu`;
      };
      const jaga = (typeof STATUS_TOKO !== 'undefined' && STATUS_TOKO[tk]) ? STATUS_TOKO[tk] : {};
      const flag = jaga.online === false ? '🔴' : jaga.online === true ? '🟢' : '⚪';
      let t = `\n💾 backup ${flag}`;
      t += lap ? ` lap ${umur(lap.diambil)}` : ' lap −';
      t += har ? ` | hrg ${umur(har.diambil)}` : ' | hrg −';
      return t;
    } catch (e) { return ''; }
  };
  // Tampilkan DUA umur agar tidak menyesatkan: "ubah" = kapan item terakhir
  // berubah (besar itu normal bila memang tidak ada perubahan), "koneksi" =
  // kapan terakhir terbukti terhubung ke iPos (ini indikator kesehatan).
  const umurTeks = (st) => {
    const u = st.umurDetik === null ? '-' : st.umurDetik + ' dtk';
    const k = st.umurKoneksiDetik === null || st.umurKoneksiDetik === undefined ? '-' : st.umurKoneksiDetik + ' dtk';
    return `⏱️ koneksi ${k} | ubah ${u}`;
  };
  kirim(msg.chat.id,
    `🔌 *iPos Bridge*\n` +
    `*CP* — ${s.online ? '🟢 online' : '🔴 offline'} | ${s.sse}\n` +
    `📦 ${s.total} item | 🏪 ${s.toko.join(', ')}\n` +
    `${umurTeks(s)} | 🌐 ${s.url}` +
    (s.lastError ? `\n⚠️ ${s.lastError}` : '') + infoBackup('cp') +
    (sn
      ? `\n\n*NK* — ${sn.online ? '🟢 online' : '🔴 offline'} | ${sn.sse}\n` +
        `📦 ${sn.total} item | 🏪 ${sn.toko.join(', ')}\n` +
        `${umurTeks(sn)} | 🌐 ${sn.url}` +
        (sn.lastError ? `\n⚠️ ${sn.lastError}` : '') + infoBackup('nk')
      : `\n\n*NK* — ⚪ belum dikonfigurasi (IPOS_NK_URL kosong)`) +
    (sk
      ? `\n\n*KEFA* — ${sk.online ? '🟢 online' : '🔴 offline'} | ${sk.sse}\n` +
        `📦 ${sk.total} item | 🏪 ${sk.toko.join(', ')}\n` +
        `${umurTeks(sk)} | 🌐 ${sk.url}` +
        (sk.lastError ? `\n⚠️ ${sk.lastError}` : '') + infoBackup('kefa')
      : `\n\n*KEFA* — ⚪ belum dikonfigurasi (IPOS_KEFA_URL kosong)`),
    { parse_mode: 'Markdown' });
});

// Laporan penjualan per kasir CP (staff laporan + admin)
// Contoh: /kasir | /kasir kemarin | /kasir 24/09/2026
bot.onText(/^\/kasir(?:\s+(.+))?$/, async (msg, match) => {
  if (!bisaAksesLaporan(msg.from.id)) return kirim(msg.chat.id, '🚫 Khusus staff laporan.');
  const arg = String(match[1] || '').toLowerCase().trim();
  if (arg) {
    const ymd = parseTanggalLaporan(arg);
    if (!ymd) return kirim(msg.chat.id, '⚠️ Tanggal tidak dikenali. Contoh: `/kasir 24/09/2026` atau `/kasir kemarin`.', { parse_mode: 'Markdown' });
    return tampilkanLaporanKasir(msg.chat.id, msg.from.id, ymd);
  }
  return tampilkanLaporanKasir(msg.chat.id, msg.from.id, ymdLokal(0));
});

// Laporan penjualan per kasir TOKO NK — Nasional Kitchen (staff laporan + admin)
// Contoh: /kasirnk | /kasirnk kemarin | /kasirnk 24/09/2026
bot.onText(/^\/(?:kasirnk|jualnk)(?:\s+(.+))?$/, async (msg, match) => {
  if (!bisaAksesLaporan(msg.from.id)) return kirim(msg.chat.id, '🚫 Khusus staff laporan.');
  const arg = String(match[1] || '').toLowerCase().trim();
  if (arg) {
    const ymd = parseTanggalLaporan(arg);
    if (!ymd) return kirim(msg.chat.id, '⚠️ Tanggal tidak dikenali. Contoh: `/kasirnk 24/09/2026` atau `/kasirnk kemarin`.', { parse_mode: 'Markdown' });
    return tampilkanLaporanKasir(msg.chat.id, msg.from.id, ymd, undefined, 'nk');
  }
  return tampilkanLaporanKasir(msg.chat.id, msg.from.id, ymdLokal(0), undefined, 'nk');
});

// Laporan penjualan per kasir TOKO KEFA — Perabot Mamaku Kefamenanu (staff laporan + admin)
// Contoh: /jualkefa | /jualkefa kemarin | /jualkefa 24/09/2026
bot.onText(/^\/(?:jualkefa|kasirkefa)(?:\s+(.+))?$/, async (msg, match) => {
  if (!bisaAksesLaporan(msg.from.id)) return kirim(msg.chat.id, '🚫 Khusus staff laporan.');
  const arg = String(match[1] || '').toLowerCase().trim();
  if (arg) {
    const ymd = parseTanggalLaporan(arg);
    if (!ymd) return kirim(msg.chat.id, '⚠️ Tanggal tidak dikenali. Contoh: `/jualkefa 24/09/2026` atau `/jualkefa kemarin`.', { parse_mode: 'Markdown' });
    return tampilkanLaporanKasir(msg.chat.id, msg.from.id, ymd, undefined, 'kefa');
  }
  return tampilkanLaporanKasir(msg.chat.id, msg.from.id, ymdLokal(0), undefined, 'kefa');
});

// Harga/stok TOKO KEFA — Perabot Mamaku Kefamenanu (data iPos API KEFA)
// Contoh: /hargakefa NN11133 | /hargakefa speaker advance | /stokkefa NN11133
bot.onText(/^\/(hargakefa|stokkefa)(?:\s+(.+))?$/, async (msg, match) => {
  const arg = String(match[2] || '').trim();
  if (!arg) return kirim(msg.chat.id, `⚠️ Ketik kode/nama barang. Contoh: \`/${match[1]} NN11133\``, { parse_mode: 'Markdown' });
  return prosesCari(msg.chat.id, msg.from.id, arg, 'kefa');
});

// Laporan penjualan per merek HOMMY & KIREI — rentang tanggal
// /homy → alur tanggal awal→akhir; /homy 1-20 september 2026 → langsung
bot.onText(/^\/homy(?:kirei)?(?:\s+(.+))?$/i, async (msg, match) => {
  if (!bisaAksesLaporan(msg.from.id)) return kirim(msg.chat.id, '🚫 Khusus staff laporan.');
  return mulaiLaporanMerek(msg.chat.id, msg.from.id, String(match[1] || ''));
});

// Laporan penjualan per merek HOMMY & KIREI TOKO NK — rentang tanggal
// /homynk → alur tanggal awal→akhir; /homynk 1-20 september 2026 → langsung
bot.onText(/^\/homynk(?:kirei)?(?:\s+(.+))?$/i, async (msg, match) => {
  if (!bisaAksesLaporan(msg.from.id)) return kirim(msg.chat.id, '🚫 Khusus staff laporan.');
  return mulaiLaporanMerek(msg.chat.id, msg.from.id, String(match[1] || ''), 'nk');
});

// /homykefa → sama, toko KEFA (Perabot Mamaku Kefamenanu)
bot.onText(/^\/homykefa(?:kirei)?(?:\s+(.+))?$/i, async (msg, match) => {
  if (!bisaAksesLaporan(msg.from.id)) return kirim(msg.chat.id, '🚫 Khusus staff laporan.');
  return mulaiLaporanMerek(msg.chat.id, msg.from.id, String(match[1] || ''), 'kefa');
});

// /mpkefa → laporan marketplace KEFA (pilih tanggal / langsung)
bot.onText(/^\/mpkefa(?:\s+(.+))?$/i, async (msg, match) => {
  if (!bisaAksesLaporan(msg.from.id)) return kirim(msg.chat.id, '🚫 Khusus staff laporan.');
  return mulaiLaporanMarketplace(msg.chat.id, msg.from.id, String(match[1] || ''), 'kefa');
});

// Manual backup SO untuk admin
bot.onText(/\/backupso(?:\s+(\w+))?/, async (msg, match) => {
  if (!isAdmin(msg.from.id)) {
    return kirim(msg.chat.id, '🚫 Khusus admin.');
  }
  
  const tokoKode = match[1]?.toLowerCase();
  
  if (tokoKode) {
    // Backup toko spesifik
    if (!NAMA_TOKO[tokoKode]) {
      return kirim(msg.chat.id, 
        `⚠️ Toko tidak valid. Pilih: ${Object.keys(NAMA_TOKO).join(', ')}`
      );
    }
    
    await kirim(msg.chat.id, `📦 _Membuat backup ${NAMA_TOKO[tokoKode]}..._`);
    const success = await kirimBackupKeAdmin(tokoKode, 'manual', true);
    
    if (success) {
      await kirim(msg.chat.id, `✅ Backup ${NAMA_TOKO[tokoKode]} terkirim!`);
    } else {
      await kirim(msg.chat.id, `⚠️ ${NAMA_TOKO[tokoKode]} tidak ada data SO.`);
    }
  } else {
    // Backup semua toko
    await kirim(msg.chat.id, '📦 _Membuat backup semua toko..._');
    
    const tokoList = Object.keys(SO_SHARED).filter(tk => {
      const shared = SO_SHARED[tk];
      return shared && Object.keys(shared.racks || {}).length > 0;
    });
    
    if (tokoList.length === 0) {
      return kirim(msg.chat.id, '⚠️ Tidak ada data SO aktif di toko manapun.');
    }
    
    await backupSemuaToko('manual');
    await kirim(msg.chat.id, `✅ Backup ${tokoList.length} toko selesai!`);
  }
});

// Info status backup
bot.onText(/\/statusbackup/, async (msg) => {
  if (!isAdmin(msg.from.id)) return;
  
  let m = `📊 *STATUS AUTO-BACKUP SO*\n${GARIS_TEBAL}\n\n`;
  m += `⏰ Interval auto-backup: 2 menit\n`;
  m += `🚨 Emergency backup: aktif\n`;
  m += `⚡ Event-triggered: aktif (30s debounce)\n\n`;
  
  m += `📦 *Status per toko:*\n${GARIS_TIPIS}\n`;
  
  const tokoList = Object.keys(NAMA_TOKO);
  tokoList.forEach((tk, i) => {
    const shared = SO_SHARED[tk];
    const hasData = shared && Object.keys(shared.racks || {}).length > 0;
    const lastBackup = BACKUP_TRACKER.lastBackup[tk];
    const count = BACKUP_TRACKER.backupCount[tk] || 0;
    
    m += `${i+1}. ${NAMA_TOKO[tk]}\n`;
    
    if (hasData) {
      const totalRak = Object.keys(shared.racks).length;
      const usersAktif = Object.keys(shared.usersAktif || {}).length;
      m += `   📦 ${totalRak} rak | 🟢 ${usersAktif} user aktif\n`;
      
      if (lastBackup) {
        const menitLalu = Math.floor((Date.now() - lastBackup) / 60000);
        m += `   ⏰ Backup terakhir: ${menitLalu < 1 ? 'baru saja' : menitLalu + 'm lalu'}\n`;
      } else {
        m += `   ⏰ Belum ada backup\n`;
      }
      m += `   🔢 Total backup: ${count}x\n`;
    } else {
      m += `   _Tidak ada SO aktif_\n`;
    }
    m += '\n';
  });
  
  m += `${GARIS_TIPIS}\n💬 *Command:*\n`;
  m += `• /backupso - backup semua\n`;
  m += `• /backupso tdm - backup toko spesifik\n`;
  m += `• /statusbackup - status ini`;
  
  await kirim(msg.chat.id, m);
});

bot.onText(/\/broadcast (.+)/, async (msg, match) => {
  if (!isAdmin(msg.from.id)) return;
  const message = match[1];
  const targets = [...MEMBERS, String(CONFIG.adminId)];
  let sent = 0, failed = 0;
  await kirim(msg.chat.id, `📢 Broadcasting ke ${targets.length} users...`);
  for (const id of targets) {
    try {
      await bot.sendMessage(id, `📢 *PENGUMUMAN*\n${GARIS_TEBAL}\n\n${message}\n\n${GARIS_TEBAL}\n_Pesan dari Admin_`, { parse_mode: 'Markdown' });
      sent++;
      await tunggu(1500);
    } catch(e) { failed++; }
  }
  kirim(msg.chat.id, `✅ Sent: ${sent} | ❌ Failed: ${failed}`);
});
// Reset memory percakapan AI
bot.onText(/\/resetchat/, (msg) => {
  if (!isMember(msg.from.id)) return;
  clearMemory(msg.from.id);
  kirim(msg.chat.id, 
    `🔄 *Memori reset!*\n\nOkay kak, aku lupakan obrolan kita sebelumnya ya 😊\n\nYuk mulai ngobrol fresh!`
  );
});

// Lihat memory
bot.onText(/\/memory/, (msg) => {
  if (!isMember(msg.from.id)) return;
  const memory = getChatMemory(msg.from.id);
  if (memory.length === 0) {
    return kirim(msg.chat.id, `Belum ada percakapan tersimpan kak 😊`);
  }
  let m = `🧠 *Memori Percakapan (${memory.length} pesan)*\n${GARIS_TIPIS}\n\n`;
  memory.slice(-5).forEach((msg) => {
    const role = msg.role === 'user' ? '👤' : '🤖';
    m += `${role} _${msg.content.substring(0, 100)}_\n\n`;
  });
  kirim(msg.chat.id, m);
});

async function approveUser(chatId, targetId) {
  targetId = String(targetId);
  const pending = PENDING[targetId];
  if (!pending) return kirim(chatId, '⚠️ Tidak ada pending atau sudah diproses.');
  
  // Hapus dari pending DULU untuk prevent race condition
  delete PENDING[targetId];
  saveJSON(CONFIG.paths.pending, PENDING);
  
  if (!MEMBERS.includes(targetId)) {
    MEMBERS.push(targetId);
    saveJSON(CONFIG.paths.members, MEMBERS);
  }
  KONTAK[targetId] = pending.nama;
  saveJSON(CONFIG.paths.kontak, KONTAK);
  
  kirim(chatId, `✅ Approved: ${pending.nama}`);
  try {
    await kirim(targetId, `🎉 *DISETUJUI!*\nSelamat datang ${pending.nama}!\n\nKetik /start untuk mulai!`);
  } catch(e) {}
}

async function rejectUser(chatId, targetId) {
  targetId = String(targetId);
  const pending = PENDING[targetId];
  if (!pending) return kirim(chatId, '⚠️ Tidak ada pending.');
  delete PENDING[targetId];
  saveJSON(CONFIG.paths.pending, PENDING);
  kirim(chatId, `❌ Rejected: ${pending.nama}`);
  try { await kirim(targetId, `❌ Maaf ${pending.nama}, akses ditolak admin.`); } catch(e) {}
}
// ═══ GitHub Storage Commands ═══

// Force sync SEMUA data ke GitHub
bot.onText(/\/synctogithub/, async (msg) => {
  if (!isAdmin(msg.from.id)) return kirim(msg.chat.id, '🚫 Khusus admin.');
  if (!isGitHubEnabled) return kirim(msg.chat.id, '❌ GitHub Storage belum diaktifkan!\n\nIsi GITHUB_TOKEN lokal/deployment.');
  
  await kirim(msg.chat.id, '🔄 _Syncing data ke GitHub..._');
  
  let success = [], failed = [];
  const dataMap = {
    members: MEMBERS,
    kontak: KONTAK,
    pending: PENDING,
    roleLaporan: ROLE_LAPORAN,
    stockopname: STOCKOPNAME,
    beritaacara: BERITA_ACARA,
    soShared: SO_SHARED,
  };
  
  for (const [name, data] of Object.entries(dataMap)) {
    const ok = await saveToGitHub(name, data);
    if (ok) success.push(name);
    else failed.push(name);
    await tunggu(1000); // Jeda 1 detik antar save
  }
  
  let m = `✅ *SYNC KE GITHUB SELESAI*\n${GARIS_TEBAL}\n\n`;
  m += `📤 Berhasil: ${success.length}\n${success.map(s => `   ✅ ${s}.json`).join('\n')}\n\n`;
  if (failed.length > 0) {
    m += `❌ Gagal: ${failed.length}\n${failed.map(s => `   ❌ ${s}.json`).join('\n')}\n`;
  }
  m += `\n💡 Cek di GitHub: \`${GITHUB_CONFIG.owner}/${GITHUB_CONFIG.repo}\``;
  
  kirim(msg.chat.id, m);
});

// Load ulang dari GitHub (kalau data local corrupt)
bot.onText(/\/loadfromgithub/, async (msg) => {
  if (!isAdmin(msg.from.id)) return kirim(msg.chat.id, '🚫 Khusus admin.');
  if (!isGitHubEnabled) return kirim(msg.chat.id, '❌ GitHub Storage belum aktif!');
  
  await kirim(msg.chat.id, '🔄 _Loading data dari GitHub..._');
  
  await loadAllFromGitHub();
  
  kirim(msg.chat.id, 
    `✅ *DATA DI-LOAD DARI GITHUB*\n${GARIS_TEBAL}\n\n` +
    `👥 Members: ${MEMBERS.length}\n` +
    `📒 Kontak: ${Object.keys(KONTAK).length}\n` +
    `🔔 Pending: ${Object.keys(PENDING).length}\n` +
    `📊 Staff: ${ROLE_LAPORAN.length}\n`
  );
});

// Status GitHub Storage
bot.onText(/\/githubstatus/, (msg) => {
  if (!isAdmin(msg.from.id)) return kirim(msg.chat.id, '🚫 Khusus admin.');
  
  let m = `📊 *GITHUB STORAGE STATUS*\n${GARIS_TEBAL}\n\n`;
  
  if (!isGitHubEnabled) {
    m += `❌ *STATUS: NONAKTIF*\n\n`;
    m += `⚠️ Data hanya di memory lokal.\nJika storage persisten tidak aktif, siapkan backup lokal.\n\n`;
    m += `${GARIS_TIPIS}\n💡 *Cara Aktifkan:*\n`;
    m += `1. GitHub → Settings → Developer settings\n`;
    m += `2. Personal access tokens → Generate\n`;
    m += `3. Scope: repo (full access)\n`;
    m += `4. Copy token\n`;
    m += `5. Isi konfigurasi environment deployment:\n`;
    m += `   • GITHUB_TOKEN = ghp_xxx\n`;
    m += `   • GITHUB_USERNAME = username\n`;
    m += `   • GITHUB_REPO = nama-repo\n`;
    m += `6. Restart bot`;
  } else {
    m += `✅ *STATUS: AKTIF*\n\n`;
    m += `📁 Repo: \`${GITHUB_CONFIG.owner}/${GITHUB_CONFIG.repo}\`\n`;
    m += `🌿 Branch: \`${GITHUB_CONFIG.branch}\`\n`;
    m += `📂 Folder: \`${GITHUB_CONFIG.folder}/\`\n\n`;
    m += `${GARIS_TIPIS}\n📊 *Data Tersimpan di GitHub:*\n`;
    m += `👥 Members: *${MEMBERS.length}*\n`;
    m += `📒 Kontak: *${Object.keys(KONTAK).length}*\n`;
    m += `🔔 Pending: *${Object.keys(PENDING).length}*\n`;
    m += `📊 Staff: *${ROLE_LAPORAN.length}*\n\n`;
    m += `${GARIS_TIPIS}\n💡 *Commands:*\n`;
    m += `• /synctogithub - Push semua data ke GitHub\n`;
    m += `• /loadfromgithub - Pull data dari GitHub\n`;
    m += `• /githubstatus - Status ini\n\n`;
    m += `✅ *Backup GitHub aktif.*\nData lokal tetap disimpan di folder storage; pastikan sinkronisasi berhasil.`;
  }
  
  kirim(msg.chat.id, m);
});
// ═══ DEBUG GitHub Storage ═══

bot.onText(/\/debugsync/, async (msg) => {
  if (!isAdmin(msg.from.id)) return kirim(msg.chat.id, '🚫 Khusus admin.');
  
  let m = `🔍 *DEBUG GITHUB SYNC*\n${GARIS_TEBAL}\n\n`;
  
  m += `📊 *Config:*\n`;
  m += `• Token: ${GITHUB_CONFIG.token ? '✅ Ada (' + GITHUB_CONFIG.token.substring(0, 10) + '...)' : '❌ TIDAK ADA!'}\n`;
  m += `• Owner: ${GITHUB_CONFIG.owner || '❌ TIDAK ADA!'}\n`;
  m += `• Repo: ${GITHUB_CONFIG.repo || '❌ TIDAK ADA!'}\n`;
  m += `• Branch: ${GITHUB_CONFIG.branch}\n`;
  m += `• Folder: ${GITHUB_CONFIG.folder}/\n\n`;
  
  m += `📊 *Status:*\n`;
  m += `• GitHub Enabled: ${isGitHubEnabled ? '✅' : '❌'}\n`;
  m += `• Client Ready: ${githubClient ? '✅' : '❌'}\n\n`;
  
  m += `📊 *Data in Memory:*\n`;
  m += `• MEMBERS: ${MEMBERS.length} items\n`;
  m += `• KONTAK: ${Object.keys(KONTAK).length} items\n`;
  m += `• PENDING: ${Object.keys(PENDING).length} items\n`;
  m += `• ROLE_LAPORAN: ${ROLE_LAPORAN.length} items\n\n`;
  
  m += `📊 *Save Queue:*\n`;
  const queued = Object.keys(githubSaveTimers);
  if (queued.length === 0) m += `_(kosong)_\n`;
  else queued.forEach(k => m += `• ${k}\n`);
  m += '\n';
  
  m += `📊 *Last Commit:*\n`;
  const lastCommits = Object.keys(lastCommitTime);
  if (lastCommits.length === 0) m += `_(belum ada commit)_\n`;
  else lastCommits.forEach(k => {
    const ago = Math.floor((Date.now() - lastCommitTime[k]) / 1000);
    m += `• ${k}: ${ago}s lalu\n`;
  });
  
  m += `\n${GARIS_TIPIS}\n💡 *Commands:*\n`;
  m += `• /synctogithub - Force push semua ke GitHub\n`;
  m += `• /loadfromgithub - Pull semua dari GitHub\n`;
  m += `• /debugsync - Debug ini\n`;
  m += `• /testadduser - Test add user (debug)\n`;
  
  kirim(msg.chat.id, m);
});

// Test add user untuk debug
bot.onText(/\/testadduser/, async (msg) => {
  if (!isAdmin(msg.from.id)) return kirim(msg.chat.id, '🚫 Khusus admin.');
  
  const testId = `999${Date.now().toString().substring(6)}`;
  const testName = `TEST_USER_${new Date().toISOString().substring(11, 19)}`;
  
  // Add ke MEMBERS
  MEMBERS.push(testId);
  saveJSON(CONFIG.paths.members, MEMBERS);
  
  // Add ke KONTAK
  KONTAK[testId] = testName;
  saveJSON(CONFIG.paths.kontak, KONTAK);
  
  await kirim(msg.chat.id, 
    `🧪 *TEST ADD USER*\n${GARIS_TIPIS}\n\n` +
    `✅ Added:\n` +
    `• ID: \`${testId}\`\n` +
    `• Nama: ${testName}\n\n` +
    `📊 Total members sekarang: ${MEMBERS.length}\n\n` +
    `⏳ Tunggu 30 detik, lalu cek GitHub:\n` +
    `https://github.com/${GITHUB_CONFIG.owner}/${GITHUB_CONFIG.repo}/blob/${GITHUB_CONFIG.branch}/${GITHUB_CONFIG.folder}/members.json\n\n` +
    `Kalau ID \`${testId}\` muncul di GitHub, sync BERHASIL!`
  );
});

// Force flush saves ke GitHub
bot.onText(/\/flushgithub/, async (msg) => {
  if (!isAdmin(msg.from.id)) return kirim(msg.chat.id, '🚫 Khusus admin.');
  
  const queued = Object.keys(githubSaveTimers);
  if (queued.length === 0) {
    return kirim(msg.chat.id, '✅ Tidak ada save yang pending.\n\nGunakan /synctogithub untuk force push semua.');
  }
  
  await kirim(msg.chat.id, `🔄 Force flushing ${queued.length} pending saves...`);
  await flushGitHubSaves();
  await kirim(msg.chat.id, '✅ Flush selesai! Cek GitHub sekarang.');
});

// ════════════════════════════════════════════════════════════════
//   33. VOICE HANDLER (LENGKAP DENGAN AUTO-RETRY & SMART ROUTING)
// ════════════════════════════════════════════════════════════════

bot.on('voice', async (msg) => {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  if (!isMember(userId)) return kirim(chatId, buildGuestWelcome(msg.from.first_name, userId));
  
  trackChat(userId, '[VOICE]', 'voice');
  let loading = null;
  
  try {
    loading = await kirim(chatId, '🎙️ _Sedang mendengarkan..._');
    
    // Download audio
    const fileLink = await bot.getFileLink(msg.voice.file_id);
    const response = await axios.get(fileLink, { responseType: 'arraybuffer', timeout: 20000, maxContentLength: 25 * 1024 * 1024 });
    const audioBuffer = Buffer.from(response.data);
    
    // Transcribe
    const rawText = await voiceToText(audioBuffer);
    
    // Hapus loading message
    try { if (loading) await bot.deleteMessage(chatId, loading.message_id); } catch(e) {}
    loading = null;
    
    // Gagal transcribe
    if (!rawText || rawText.trim().length < 2) {
      return kirim(chatId, 
        `⚠️ *Gagal mengenali voice*\n${GARIS_TIPIS}\n\n` +
        `Suara terlalu pelan/pendek/bising.\n\n` +
        `💡 *Tips:*\n` +
        `• Bicara jelas & tidak terlalu cepat\n` +
        `• Hindari noise background\n` +
        `• Coba ketik langsung jika susah\n\n` +
        `📝 Atau ketik pesan langsung:`,
        { reply_markup: kbMainMenu(userId) }
      );
    }
    
    // Koreksi teks voice
    const corrected = await koreksiVoiceText(rawText);
    const low = corrected.toLowerCase().trim();
    
    log.info('VOICE', `Raw: "${rawText}" → Corrected: "${corrected}"`);
    
    // Tampilkan hasil dengar
    let info = `🎙️ *Saya dengar:*\n_"${escapeMd(rawText)}"_\n`;
    if (corrected.toLowerCase() !== rawText.toLowerCase()) {
      info += `\n🧠 *Saya pahami:*\n_"${escapeMd(corrected)}"_\n`;
    }
    info += `\n${GARIS_TIPIS}\n⏳ _Memproses..._`;
    
    await kirim(chatId, info);
    await tunggu(500);
    
    // ════════════════════════════════════════════
    // SMART ROUTING (sama logikanya dengan text)
    // ════════════════════════════════════════════
    
    const session = getSesi(userId);
    
    // ★ PRIORITY 1: Mode aktif (SO, BA, Harga, Scan Laporan)
    if (session.mode === 'stockopname') {
      return await handleStockOpnameMode(chatId, userId, corrected, session);
    }
    
    if (session.mode === 'beritaacara') {
      return await handleBeritaAcaraMode(chatId, userId, corrected, session);
    }
    
    if (session.hargaActive) {
      return await handleHargaMode(chatId, userId, corrected, null, session);
    }
    
    if (session.scanActive) {
      return await handleScanModeLaporan(chatId, userId, corrected, null, session);
    }
    
    // ★ PRIORITY 2: Reset commands
    if (KATA_RESET.includes(low)) {
      resetSesi(userId);
      return kirim(chatId, '📋 *MENU UTAMA*', { reply_markup: kbMainMenu(userId) });
    }
    
    // ★ PRIORITY 3: Menu keyword (stock opname, menu utama, dll)
    const menuMatch = detectMenuKeyword(corrected);
    if (menuMatch) {
      if (menuMatch.adminOnly && !isAdmin(userId)) {
        return kirim(chatId, '🚫 Khusus admin.');
      }
      if (menuMatch.priority === 'high') {
        log.info('VOICE-MENU', `"${low}" → ${menuMatch.label}`);
        return executeMenuAction(chatId, userId, menuMatch.action);
      }
    }
    
    // ★ PRIORITY 4: Sapaan
    const kataSapaan = isSapaan(low);
    if (kataSapaan) {
      await kirim(chatId, balasSapaan(userId, kataSapaan));
      await tunggu(600);
      return kirim(chatId, '📋 *Mau cari apa?*', { reply_markup: kbMainMenu(userId) });
    }
    
    // ★ PRIORITY 5: Cari barang eksplisit (ada keyword "cari", "harga", dll)
    const isCariEksplisit = /^(cari|harga|stok|stock|cek|lihat|beli)\s+/i.test(low);
    if (isCariEksplisit) {
      const keyword = corrected.replace(/^(cari|harga|stok|stock|cek|lihat|beli)\s+/i, '').trim();
      if (keyword.length >= 2) {
        return await prosesVoiceSearch(chatId, userId, keyword, corrected);
      }
    }
    
    // ★ PRIORITY 6: Deteksi intent barang
    const intent = deteksiIntentBarang(corrected);
    log.info('VOICE-ROUTER', `Intent: ${intent.isProduct ? 'PRODUK' : 'NON-PRODUK'} (${intent.confidence}) - ${intent.reason}`);
    
    if (intent.isProduct) {
      // Untuk voice: langsung cari (baik HIGH maupun MEDIUM confidence)
      // Karena voice sudah effort user bicara, jadi langsung proses
      return await prosesVoiceSearch(chatId, userId, corrected, corrected);
    }
    
    // ★ PRIORITY 7: Non-produk → AI Chat
    return await prosesAI(chatId, userId, corrected).catch(async (err) => {
      log.error('AI', err.message || String(err));
      return kirim(chatId, 'Maaf kak, lagi ada gangguan saat memproses. Coba kirim ulang ya.');
    });
    
  } catch(err) {
    log.error('VOICE', err.message);
    try { if (loading) await bot.deleteMessage(chatId, loading.message_id); } catch(e) {}
    await kirim(chatId, 
      `❌ *Error proses voice*\n${GARIS_TIPIS}\n\n` +
      `${err.message}\n\n` +
      `💡 Coba ketik pesannya langsung.`,
      { reply_markup: kbMainMenu(userId) }
    );
  }
});

/**
 * ════════════════════════════════════════════════════════════
 * VOICE SEARCH: Cari barang dari voice dengan auto-retry
 * ════════════════════════════════════════════════════════════
 * 
 * Strategy:
 * 1. Cari dengan teks lengkap yang sudah dikoreksi
 * 2. Kalau tidak match → coba tanpa kata kunci (cari/harga/cek/di/cp/dll)
 * 3. Kalau masih tidak → coba per kata (kata terpanjang dulu)
 * 4. Kalau tetap tidak → tampilkan saran + tombol
 */
async function prosesVoiceSearch(chatId, userId, searchText, originalText) {
  // Bersihkan keyword dari nama toko dll
  const tokoDisebut = deteksiTokoDariTeks(originalText);
  const tipeHarga = detectTipeHarga(originalText);
  const cleanKeyword = bersihkanKeywordDariToko(searchText);
  const tokoKode = tokoDisebut.length > 0 ? tokoDisebut[0].kode : null;
  
  log.info('VOICE-SEARCH', `Search: "${cleanKeyword}" | Toko: ${tokoKode || 'all'} | Tipe: ${tipeHarga}`);
  
  // ═══ ATTEMPT 1: Cari dengan keyword bersih ═══
  const result1 = cariBarang(cleanKeyword);
  if (result1.hasil.length > 0) {
    log.info('VOICE-SEARCH', `✅ Attempt 1: ${result1.hasil.length} hasil`);
    return await prosesCari(chatId, userId, originalText, tokoKode);
  }
  
  // ═══ ATTEMPT 2: Cari tanpa angka/ukuran ═══
  const keywordTanpaAngka = cleanKeyword.replace(/\d+/g, '').replace(/\s+/g, ' ').trim();
  if (keywordTanpaAngka.length >= 3 && keywordTanpaAngka !== cleanKeyword) {
    const result2 = cariBarang(keywordTanpaAngka);
    if (result2.hasil.length > 0) {
      log.info('VOICE-SEARCH', `✅ Attempt 2 (tanpa angka): ${result2.hasil.length} hasil`);
      return await prosesCari(chatId, userId, keywordTanpaAngka + (tokoKode ? ` di ${tokoKode}` : ''), tokoKode);
    }
  }
  
  // ═══ ATTEMPT 3: Cari per kata (kata terpanjang dulu) ═══
  const kataKata = cleanKeyword
    .split(/\s+/)
    .filter(k => k.length >= 3)
    .sort((a, b) => b.length - a.length); // Paling panjang dulu
  
  for (const kata of kataKata) {
    // Skip kata umum
    if (['harga', 'stok', 'cari', 'cek', 'lihat', 'beli', 'ada', 'yang', 'dan', 'atau'].includes(kata)) continue;
    
    const result3 = cariBarang(kata);
    if (result3.hasil.length > 0) {
      log.info('VOICE-SEARCH', `✅ Attempt 3 (per kata "${kata}"): ${result3.hasil.length} hasil`);
      
      // Tampilkan info bahwa kita cari dengan kata kunci berbeda
      await kirim(chatId, `🔍 Mencari dengan kata kunci: *${escapeMd(kata)}*`);
      await tunggu(500);
      return await prosesCari(chatId, userId, kata + (tokoKode ? ` di ${tokoKode}` : ''), tokoKode);
    }
    
    // Cek saran juga
    if (result3.saran && result3.saran.length > 0) {
      log.info('VOICE-SEARCH', `✅ Attempt 3 (saran dari "${kata}"): ${result3.saran.length} saran`);
      
      await kirim(chatId, `🔍 Mencari: *${escapeMd(kata)}*`);
      await tunggu(500);
      return await prosesCari(chatId, userId, kata + (tokoKode ? ` di ${tokoKode}` : ''), tokoKode);
    }
  }
  
  // ═══ ATTEMPT 4: Gabung 2 kata pertama ═══
  if (kataKata.length >= 2) {
    const gabung2 = kataKata.slice(0, 2).join(' ');
    const result4 = cariBarang(gabung2);
    if (result4.hasil.length > 0 || (result4.saran && result4.saran.length > 0)) {
      log.info('VOICE-SEARCH', `✅ Attempt 4 (gabung 2 kata): "${gabung2}"`);
      await kirim(chatId, `🔍 Mencari: *${escapeMd(gabung2)}*`);
      await tunggu(500);
      return await prosesCari(chatId, userId, gabung2 + (tokoKode ? ` di ${tokoKode}` : ''), tokoKode);
    }
  }
  
  // ═══ SEMUA ATTEMPT GAGAL ═══
  log.warn('VOICE-SEARCH', `❌ Semua attempt gagal untuk: "${cleanKeyword}"`);
  
  // Tampilkan pesan yang helpful
  await kirim(chatId,
    `❌ *Barang tidak ditemukan*\n${GARIS_TEBAL}\n\n` +
    `🎙️ Anda bilang: _"${escapeMd(originalText)}"_\n` +
    `🔍 Dicari: _"${escapeMd(cleanKeyword)}"_\n\n` +
    `💡 *Coba:*\n` +
    `• Ketik langsung: \`sapu ferona\`\n` +
    `• Ucapkan lebih jelas & pelan\n` +
    `• Sebutkan merek lengkap\n\n` +
    `📝 *Atau pilih cara lain:*`,
    { reply_markup: { inline_keyboard: [
      [{ text: '🔍 Cari Barang (Ketik)', callback_data: 'menu:4' }],
      [{ text: '📋 Menu Utama', callback_data: 'menu:main' }],
    ]}}
  );
}

// ════════════════════════════════════════════════════════════════
//   33B. SIMPAN NOTA (Simpan foto nota ke folder disk via OCR)
// ════════════════════════════════════════════════════════════════

const BULAN_NOTA = ['januari','februari','maret','april','mei','juni','juli','agustus','september','oktober','november','desember'];

const SCAN_PROMPT_NOTA = 'Baca foto faktur/nota penjualan ini. Ekstrak data dari kop nota. Jawab HANYA JSON tanpa penjelasan lain: {"kode": "huruf kode pada Nomor, contoh ELT atau KEF", "nomor": "angka nomor nota, contoh 000001", "tanggal": <tanggal 1-31>, "bulan": "nama bulan Indonesia, contoh September", "tahun": <tahun 4 digit>}';

// ── [MESIN NOTA] START
function parseNotaOCR(text) {
  const m = String(text || '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const d = JSON.parse(m[0]);
    return validasiNota(String(d.kode), String(d.nomor), parseInt(d.tanggal), String(d.bulan || '').toLowerCase().trim(), parseInt(d.tahun));
  } catch(e) { return null; }
}

function parseNotaManual(text) {
  const p = String(text || '').trim().split(/\s+/);
  if (p.length < 5) return null;
  return validasiNota(p[0], p[1], parseInt(p[2]), p[3].toLowerCase(), parseInt(p[4]));
}

function validasiNota(kode, nomor, tanggal, bulan, tahun) {
  kode = String(kode || '').toUpperCase().replace(/[^A-Z]/g, '');
  nomor = String(nomor || '');
  let bulanIdx = BULAN_NOTA.indexOf(String(bulan || ''));
  if (bulanIdx < 0) { const bm = parseInt(bulan); if (bm >= 1 && bm <= 12) bulanIdx = bm - 1; }
  if (bulanIdx < 0) return null;
  nomor = (nomor.match(/[0-9]+/) || [''])[0];
  const suffixMMYY = String(bulanIdx + 1).padStart(2, '0') + String(tahun).slice(-2);
  if (nomor.length === 10 && nomor.endsWith(suffixMMYY)) nomor = nomor.slice(0, 6);
  if (!/^[A-Z]{2,5}$/.test(kode) || !nomor || !(tanggal >= 1 && tanggal <= 31) || !(tahun >= 2000 && tahun <= 2100)) return null;
  return { kode, nomor, tanggal, bulanIdx, tahun };
}

function buildNamaFileNota(info) {
  const dd = String(info.tanggal).padStart(2, '0');
  const mm = String(info.bulanIdx + 1).padStart(2, '0');
  const yy = String(info.tahun).slice(-2);
  return `${info.kode} ${info.nomor}-${dd}${mm}${yy}.jpg`;
}

function buildFolderNota(info, folderCfg) {
  const bulan = BULAN_NOTA[info.bulanIdx];
  return String(folderCfg.formatBulan)
    .replace('{BULAN}', bulan.toUpperCase())
    .replace('{bulan}', bulan)
    .replace('{tahun}', String(info.tahun));
}

/**
 * Format waktu tempuh untuk ditampilkan ke pengguna.
 * Di bawah 1 detik sengaja ditampilkan dalam milidetik: itulah bukti bahwa
 * jalurnya benar-benar cepat, dan pengguna bisa membandingkannya sendiri.
 */
function formatLama(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '-';
  if (n < 1000) return n + ' ms';
  return (n / 1000).toFixed(1).replace('.', ',') + ' dtk';
}
// ── [MESIN NOTA] END

async function handleSimpanNotaFoto(chatId, userId, imageBuffer, fileId, session) {
  // Notifikasi "sedang membaca" dikirim TANPA ditunggu (`void`), supaya tidak
  // menambah satu round-trip Telegram ke waktu tunggu pengguna. Sebelumnya
  // dikirim lalu `.catch()` tetapi tetap dijalankan sebelum OCR dimulai.
  void kirim(chatId, '📸 _Membaca kode, nomor & tanggal nota..._').catch(() => {});
  let info = null;
  try {
    const buf = await siapkanGambarNota(imageBuffer);
    info = await notaOCRRace(buf);
  } catch(e) {
    log.warn('NOTA', 'OCR gagal: ' + (e && e.message ? e.message : ''));
  }
  if (!info) {
    updateSesi(userId, { notaMenungguManual: true, notaPendingFileId: fileId });
    return kirim(chatId,
      '⚠️ *Gagal membaca nota otomatis.*\n' + GARIS_TEBAL +
      '\n\nKetik manual dengan format:\n`KODE NOMOR TANGGAL BULAN TAHUN`\n\n*Contoh:* `ELT 000162 12 september 2026`');
  }
  await simpanFileNota(chatId, userId, imageBuffer, info);
}

/**
 * PENGATURAN OCR NOTA — semua angka di bawah HASIL UKUR, bukan tebakan.
 *
 * DIUKUR 17/11/2026 pada nota asli di share (gemini-3.5-flash-lite, 3-5 ulang):
 *
 *   Model (gambar asli, tanpa thinkingConfig):
 *     gemini-3.5-flash-lite   rata 2.102 ms  min 1.747  BENAR 3/3  <- tercepat & benar
 *     gemini-3.5-flash        rata 1.369 ms  min   334  GAGAL 3/3 (503 high demand)
 *     gemini-2.5-flash        rata 3.954 ms             GAGAL 3/3
 *     gemini-2.5-flash-lite   selalu 404 "no longer available"
 *
 *   Batas bawah kecepatan (6 percobaan paralel semua kunci): min 1.269 ms.
 *   Jadi DI BAWAH 1 DETIK TIDAK MUNGKIN untuk OCR — itu jaringan + model,
 *   bukan kode kita. Yang bisa dilakukan: jangan menambah waktu sia-sia.
 *
 *   Yang TERBUKTI menambah waktu sia-sia dan sudah dibuang:
 *     - Jimp contrast+quality: gambar 145.937 -> 423.028 byte (2,9x) dan OCR
 *       jadi 8.617 ms (3x lebih lambat). Kini gambar dikirim apa adanya.
 *     - thinkingConfig: membuat gemini-3.5-flash-lite menjawab HTTP 400.
 *     - Mencoba gemini-3.5-flash lebih dulu: saat 503, pengguna menunggu
 *       38 DETIK sebelum pindah model.
 *     - Mengulang 429/503 dengan jeda 2,5 dtk: menambah tunggu tanpa hasil.
 *
 *   Yang DIUJI dan DITOLAK (jangan dicoba lagi):
 *     - Memotong kop nota 35%: TIDAK lebih cepat (3.139 vs 2.585 ms) dan
 *       SALAH membaca nomor pada sebagian nota. Cepat tapi salah nama berkas
 *       jauh lebih berbahaya daripada lambat.
 *     - Memperkecil gambar ke 600-800 px: cepat tetapi salah baca nomor
 *       (000016 vs 000018). Akurasi tidak boleh ditukar dengan kecepatan.
 */
const NOTA_OCR_TIMEOUT_MS = 15000;

/**
 * Baca lebar & tinggi JPEG LANGSUNG DARI HEADER, tanpa mendekode piksel.
 *
 * KENAPA — DIUKUR 17/11/2026 pada 5 nota asli, 3 ulang tiap nota:
 *   Jimp.read()  : rata 216 ms  (min 155, maks 287)
 *   header JPEG  : rata   0 ms  (min 0, maks 1)   <- 15/15 sama persis dengan Jimp
 *
 * Jalur nota hanya butuh LEBAR untuk memutuskan "perlu diperkecil atau tidak",
 * lalu mengembalikan buffer asli. Memakai Jimp.read() untuk itu berarti
 * mendekode seluruh gambar lalu membuang hasilnya — 216 ms terbuang di SETIAP
 * nota, padahal hasilnya cuma satu angka.
 *
 * Mengembalikan null bila bukan JPEG atau header tidak terbaca; pemanggil lalu
 * jatuh ke Jimp seperti sebelumnya, jadi perilaku untuk PNG/WebP tidak berubah.
 */
function dimensiJpeg(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return null;
  // Penanda SOI: setiap JPEG dimulai dengan 0xFF 0xD8.
  if (buffer[0] !== 0xFF || buffer[1] !== 0xD8) return null;

  let i = 2;
  while (i + 9 < buffer.length) {
    if (buffer[i] !== 0xFF) { i++; continue; }
    const penanda = buffer[i + 1];

    // Penanda tanpa medan panjang: SOI, TEM, dan RST0..RST7.
    if (penanda === 0xD8 || penanda === 0x01 || (penanda >= 0xD0 && penanda <= 0xD7)) {
      i += 2;
      continue;
    }
    if (penanda === 0xD9) break; // EOI: tidak ada SOF, menyerah.

    const panjang = buffer.readUInt16BE(i + 2);
    if (panjang < 2) return null;

    // SOF0..SOF15 memuat dimensi. DHT (C4), JPG (C8), dan DAC (CC) berada di
    // rentang yang sama tetapi BUKAN SOF, jadi harus dikecualikan.
    const soF = penanda >= 0xC0 && penanda <= 0xCF
      && penanda !== 0xC4 && penanda !== 0xC8 && penanda !== 0xCC;
    if (soF) {
      // SOF: [panjang 2][presisi 1][tinggi 2][lebar 2]...
      return { tinggi: buffer.readUInt16BE(i + 5), lebar: buffer.readUInt16BE(i + 7) };
    }
    i += 2 + panjang;
  }
  return null;
}

/**
 * Siapkan gambar untuk OCR.
 *
 * Gambar hanya diolah bila MEMANG perlu:
 *   - lebih dari 2000 px -> perkecil (kiriman besar memperlambat)
 *   - bukan JPEG         -> ubah ke JPEG (model butuh JPEG)
 * Foto nota biasa (Telegram mengirim <= 1280 px JPEG) dikirim APA ADANYA,
 * dan keputusan itu diambil dari header tanpa mendekode gambar (lihat
 * `dimensiJpeg` di atas: hemat 216 ms per nota).
 */
async function siapkanGambarNota(imageBuffer) {
  const dim = dimensiJpeg(imageBuffer);
  // JPEG yang lebarnya sudah wajar: kirim apa adanya. Ini jalur yang dipakai
  // hampir semua nota, dan tidak menyentuh Jimp sama sekali.
  if (dim && dim.lebar > 0 && dim.lebar <= 2000) return imageBuffer;

  // Sisanya butuh Jimp: non-JPEG (PNG/WebP), JPEG raksasa, atau header rusak.
  try {
    const img = await Jimp.read(imageBuffer);
    if (img.bitmap.width > 2000) img.resize(1600, Jimp.AUTO);
    return await img.getBufferAsync(Jimp.MIME_JPEG);
  } catch (err) { return imageBuffer; }
}

let notaModelFavorit = null;
const notaModelSkipSampai = {};

/**
 * URUTAN MODEL — lihat tabel hasil ukur di NOTA_OCR_TIMEOUT_MS di atas.
 * Yang terbukti cepat & benar didahulukan; yang pensiun (404) dibuang.
 */
const NOTA_MODEL = ['gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-2.5-flash'];

async function notaOCRRace(imageBuffer) {
  const keys = [CONFIG.geminiKey, CONFIG.geminiKey2, CONFIG.geminiKey3].filter(Boolean);
  if (!keys.length || !Buffer.isBuffer(imageBuffer)) throw new Error('Tidak ada AI provider');
  const imageBase64 = imageBuffer.toString('base64');
  const urut = notaModelFavorit
    ? [notaModelFavorit, ...NOTA_MODEL.filter((m) => m !== notaModelFavorit)]
    : NOTA_MODEL;
  const now = Date.now();
  for (const model of urut) {
    if ((notaModelSkipSampai[model] || 0) > now) continue;
    try {
      return await Promise.any(keys.map(async (key, ki) => {
        // Satu percobaan per kunci. Mengulang 429/503 hanya menambah waktu
        // tunggu; lebih baik pindah model, karena tiap kunci sudah dicoba
        // bersamaan lewat Promise.any.
        try {
          const response = await axios.post(
            `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`,
            {
              contents: [{ role: 'user', parts: [
                { text: SCAN_PROMPT_NOTA },
                { inline_data: { mime_type: 'image/jpeg', data: imageBase64 } },
              ]}],
              // TANPA thinkingConfig: parameter itu membuat gemini-3.5-flash-lite
              // menjawab HTTP 400 "Request contains an invalid argument", sehingga
              // model tercepat justru selalu gagal. Diukur: dengan thinkingConfig
              // 400 dalam 531 ms; tanpa itu OK dalam 2.493 ms.
              generationConfig: { temperature: 0.1, maxOutputTokens: 120 },
            },
            // 15 dtk, bukan 60: model yang 503 menjawab cepat, dan menunggu
            // semenit untuk model mati membuat pengguna menunggu tanpa guna.
            { timeout: 15000 }
          );
          const text = response.data?.candidates?.[0]?.content?.parts?.[0]?.text;
          const info = text ? parseNotaOCR(text) : null;
          if (!info) throw new Error('hasil tidak valid');
          notaModelFavorit = model;
          return info;
        } catch(err) {
          const status = err.response?.status;
          if (status === 404) {
            // 404 permanen (model pensiun utk key ini) -> jangan coba lagi selamanya.
            // Error lain (429/503) -> skip 60 detik saja.
            const permanen = /no longer available|not found for API version|is not found/i.test(err.response?.data?.error?.message || '');
            notaModelSkipSampai[model] = permanen ? Number.MAX_SAFE_INTEGER : Date.now() + 60000;
          }
          else if (status === 429 || status === 503) notaModelSkipSampai[model] = Date.now() + 60000;
          log.warn('NOTA', `${model} key#${ki+1}: ${status || err.message}`);
          throw err;
        }
      }));
    } catch(e) { /* wave model ini gagal semua, lanjut model berikut */ }
  }
  const text = await analisaGambarBuffer(imageBuffer, SCAN_PROMPT_NOTA);
  const info = parseNotaOCR(text);
  if (!info) throw new Error('Semua key/model gagal');
  return info;
}

async function handleSimpanNotaText(chatId, userId, text, session) {
  const low = text.toLowerCase();
  if (KATA_RESET.includes(low)) {
    resetSesi(userId);
    return kirim(chatId, '👌 Keluar mode Simpan Nota.', { reply_markup: kbMainMenu(userId) });
  }
  if (!session.notaMenungguManual) {
    return kirim(chatId, '📸 Kirim *foto nota* untuk disimpan, atau ketik *batal* untuk keluar.');
  }
  const info = parseNotaManual(text);
  if (!info) {
    return kirim(chatId, '⚠️ Format salah. Ketik: `ELT 000162 12 september 2026`');
  }
  let imageBuffer = null;
  if (session.notaPendingFileId) {
    try {
      const fileLink = await bot.getFileLink(session.notaPendingFileId);
      const response = await axios.get(fileLink, { responseType: 'arraybuffer', timeout: 20000, maxContentLength: 25 * 1024 * 1024 });
      imageBuffer = Buffer.from(response.data);
    } catch(e) { log.warn('NOTA', 'Re-download foto gagal: ' + e.message); }
  }
  updateSesi(userId, { notaMenungguManual: false, notaPendingFileId: null });
  await simpanFileNota(chatId, userId, imageBuffer, info);
}

async function simpanFileNota(chatId, userId, imageBuffer, info) {
  if (!imageBuffer) return kirim(chatId, '⚠️ Foto nota tidak tersedia. Kirim ulang fotonya.');
  const cfg = CONFIG.notaTokoFolder[info.kode];
  if (!cfg) {
    return kirim(chatId, `🚫 Kode *${escapeMd(info.kode)}* belum punya folder tujuan.`);
  }
  const bulan = BULAN_NOTA[info.bulanIdx];
  // Tujuan UTAMA tetap share ADMIN_DIMAS (perilaku lama di PC). Bila share
  // tidak terjangkau — mis. bot berjalan di container Railway tanpa akses SMB —
  // nota disimpan ke penyimpanan bot dan admin diberi tahu, supaya tidak ada
  // nota pengguna yang hilang tanpa jejak.
  const namaFolderBulan = buildFolderNota(info, cfg);
  const folderShare = path.join(cfg.base, namaFolderBulan);
  const namaFile = buildNamaFileNota(info);
  const folderAntrean = path.join(CONFIG.paths.storage, 'nota-gagal');

  // Waktu tempuh diukur dari sini, supaya notifikasi bisa menyebut angka
  // sebenarnya ("tersimpan dalam 1,8 dtk") alih-alih klaim tanpa bukti.
  const mulaiSimpan = Date.now();

  const notaMod = require('./boot/nota-simpan');
  const hasil = notaMod.simpanDenganFallback({
    folderShare,
    namaFile,
    buffer: imageBuffer,
    folderFallback: folderAntrean,
  });
  const lamaSimpanMs = Date.now() - mulaiSimpan;

  if (!hasil.ok) {
    log.error('NOTA', hasil.error || 'gagal simpan');
    return kirim(chatId, '❌ Gagal simpan: ' + (hasil.error || 'tidak diketahui'));
  }

  if (!hasil.fallback) {
    log.info('NOTA', `Tersimpan ${lamaSimpanMs} ms: ${hasil.path}`);
    // Notifikasi sukses: nama berkas, folder TUJUAN, dan bukti waktu.
    // `hasil.path` adalah path lengkap yang benar-benar ditulis, jadi pengguna
    // bisa memeriksa sendiri bahwa nota ada di folder yang dimaksud.
    await kirim(chatId,
      '✅ *NOTA TERSIMPAN!*\n' + GARIS_TEBAL +
      `\n🔖 ${escapeMd(namaFile)}` +
      `\n📅 ${info.tanggal} ${bulan} ${info.tahun}` +
      `\n📁 \`${escapeMd(hasil.path)}\`` +
      `\n⚡ Masuk folder dalam ${formatLama(lamaSimpanMs)}` +
      '\n\n📸 Kirim foto nota lain, atau ketik *batal*.',
      { reply_markup: { inline_keyboard: [[{ text: '🔙 Menu Utama', callback_data: 'menu:main' }]] } }
    );
    return;
  }

  // Fallback: nota SELAMAT, tapi belum masuk share. Katakan terus terang.
  // Nota dicatat di antrean (nota + .json berisi alasan & waktu) supaya
  // sapuAntrean() benar-benar bisa mengirimnya nanti. Tanpa catatan itu,
  // janji "akan disalin" hanyalah kebohongan.
  //
  // PENTING: antrean ini HANYA bisa tersapu oleh proses yang melihat folder
  // share. Bot berjalan di container Linux dan tujuan nota adalah share
  // Windows, jadi sapuan di sisi bot TIDAK AKAN PERNAH berhasil. Yang
  // mengerjakannya adalah agen PC lewat /api/ipos/nota. Karena itu pesan ke
  // pengguna harus menyebut hal yang benar-benar terjadi.
  const antre = notaMod.simpanKeAntrean(folderAntrean, namaFile, imageBuffer, hasil.alasanShare, folderShare, chatId);
  log.warn('NOTA', `Share tidak terjangkau (${hasil.alasanShare}) - disimpan lokal: ${hasil.path}`);

  // Apakah ada agen PC yang benar-benar menjemput antrean? Tanpa bukti ini,
  // menjanjikan "akan dipindahkan otomatis" adalah janji kosong. Lebih baik
  // memberi tahu pengguna dan admin bahwa nota perlu dipindahkan manual.
  const jemput = webApp._notaJemput || null;
  const penjemputHidup = !!(jemput && jemput.terakhir && (Date.now() - jemput.terakhir) < 10 * 60 * 1000);

  if (CONFIG.adminId) {
    try {
      await bot.sendMessage(CONFIG.adminId,
        '⚠️ *NOTA TERSIMPAN LOKAL* (share tidak terjangkau)\n\n'
        + `🔖 ${escapeMd(namaFile)}\n`
        + `📅 ${info.tanggal} ${bulan} ${info.tahun}\n`
        + `📁 \`${escapeMd(hasil.path)}\`\n\n`
        + `❗ ${escapeMd(hasil.alasanShare || 'tidak diketahui')}\n`
        + (antre && antre.ok
          ? (penjemputHidup
            ? '🔁 Masuk antrean: agen PC aktif, nota akan dipindahkan otomatis ke folder share.'
            : '⚠️ Masuk antrean, TAPI belum ada agen PC yang menjemput.\n'
              + 'Aktifkan penjemput di PC: isi `PUSH_NOTA_AKAR` di `boot/push-agen.env`.')
          : '❗ Gagal masuk antrean: ' + escapeMd((antre && antre.error) || 'tidak diketahui')),
        { parse_mode: 'Markdown' });
    } catch (e) {
      log.warn('NOTA', 'Notifikasi admin gagal: ' + (e && e.message ? e.message : String(e)));
    }
  }
  await kirim(chatId,
    '✅ *NOTA TERSIMPAN!*\n' + GARIS_TEBAL +
    `\n🔖 ${escapeMd(namaFile)}` +
    `\n📅 ${info.tanggal} ${bulan} ${info.tahun}` +
    (penjemputHidup
      ? '\n\n📦 Tersimpan di penyimpanan bot. Folder share belum terjangkau dari server;'
        + ' nota akan dipindahkan otomatis oleh PC, dan Anda akan diberi tahu'
        + ' saat berkas benar-benar masuk folder.'
      : '\n\n📦 Tersimpan di penyimpanan bot. Folder share sedang tidak terjangkau;'
        + ' admin sudah diberi tahu dan akan memindahkannya.')
    + '\n\n📸 Kirim foto nota lain, atau ketik *batal*.',
    { reply_markup: { inline_keyboard: [[{ text: '🔙 Menu Utama', callback_data: 'menu:main' }]] } }
  );
}

// ════════════════════════════════════════════════════════════════
//   34. PHOTO HANDLER (Tunggal - Route Semua Mode + Foto Barang Baru)
// ════════════════════════════════════════════════════════════════

bot.on('photo', async (msg) => {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  if (!isMember(userId)) return kirim(chatId, buildGuestWelcome(msg.from.first_name, userId));
  
  trackChat(userId, '[PHOTO]', 'photo');
  
  try {
    const photo = msg.photo[msg.photo.length - 1];
    await kirim(chatId, '📥 Foto diterima, sedang diproses…');
    const fileLink = await bot.getFileLink(photo.file_id);
    const response = await axios.get(fileLink, { responseType: 'arraybuffer', timeout: 20000, maxContentLength: 12 * 1024 * 1024 });
    const imageBuffer = Buffer.from(response.data);
    
    const session = getSesi(userId);
    
    // ★ Homebase mode - scan nota supplier
    if (session.mode === 'homebase') {
      await handleHomebaseMode(chatId, userId, msg.caption || '', imageBuffer, session);
      return;
    }
    
    // ★ Simpan Nota mode
    if (session.mode === 'nota') {
      await handleSimpanNotaFoto(chatId, userId, imageBuffer, photo.file_id, session);
      return;
    }
    
    // ★ Stock Opname mode
    if (session.mode === 'stockopname') {
      
      // ★★ FOTO BARANG BARU (saat wizard tambah barang baru step foto) ★★
      if (session.soTambahBaruStep === 'foto') {
        try {
          const namaBarang = session.soBaruNama || 'Barang Baru';
          const kodeBaru = session.soBaruKode || 'NEW';
          const rakAktif = session.soInfo?.rakAktif || '-';
          const namaToko = NAMA_TOKO[session.tokoKode] || 'Toko';
          
          // Update foto di shared data (agar muncul di Excel!)
          if (typeof updateFotoBarangBaruSO === 'function') {
            updateFotoBarangBaruSO(session.tokoKode, kodeBaru, photo.file_id);
          }
          
                    // Forward foto ke admin sebagai backup dokumentasi
          if (CONFIG.adminId) {
            try {
              // ★ Escape karakter Markdown biar tidak error
              const safeName = String(namaBarang).replace(/[_*\[\]()~`>#+\-=|{}.!\\]/g, '\\$&');
              const safeToko = String(namaToko).replace(/[_*\[\]()~`>#+\-=|{}.!\\]/g, '\\$&');
              const safeRak = String(rakAktif).replace(/[_*\[\]()~`>#+\-=|{}.!\\]/g, '\\$&');
              const safeUser = String(getNama(userId) || 'User').replace(/[_*\[\]()~`>#+\-=|{}.!\\]/g, '\\$&');
              
              await bot.sendPhoto(CONFIG.adminId, photo.file_id, {
                caption: `📸 FOTO BARANG BARU (SO)\n\n` +
                  `🏦 Toko: ${safeToko}\n` +
                  `📦 Nama: ${safeName}\n` +
                  `🔖 Kode: ${kodeBaru}\n` +
                  `📍 Rak: ${safeRak}\n` +
                  `👤 Petugas: ${safeUser}\n` +
                  `⏰ Jam: ${getJamSekarang()}`,
                // ★ TANPA parse_mode biar aman dari karakter aneh
              });
            } catch(e) {
              log.warn('SO-FOTO-FWD', 'Gagal forward: ' + e.message);
              // Retry tanpa caption
              try {
                await bot.sendPhoto(CONFIG.adminId, photo.file_id);
              } catch(e2) {
                log.error('SO-FOTO-FWD', 'Retry gagal: ' + e2.message);
              }
            }
          }
          
          updateSesi(userId, { 
            soTambahBaruStep: null, 
            soBaruNama: null, 
            soBaruKode: null,
          });
          
          const totalBaru = getBarangBaruSO(session.tokoKode).length;
          await kirim(chatId,
            `✅ *Foto tersimpan!*\n${GARIS_TEBAL}\n\n` +
            `📦 ${escapeMd(namaBarang)}\n` +
            `📸 Foto akan MUNCUL di Excel!\n` +
            `📦 Total barang baru: *${totalBaru}*\n\n` +
            `💬 Lanjutkan input barang atau pilih:`,
            { reply_markup: kbSOAktif() }
          );
        } catch(err) {
          log.error('SO-FOTO', err.message);
          await kirim(chatId, '❌ Error simpan foto: ' + err.message, { reply_markup: kbSOAktif() });
        }
        return;
      }
      
      // Foto scan barcode/nama rak (saat setup atau pindah rak)
      const isStepRak = session.soSetupStep === 'rak' || 
                       session.soSetupStep === 'rak_input' || 
                       session.soSetupStep === 'pindahrak_namabaru' || 
                       session.soSetupStep === 'rak_input_pindah';
      
      if (isStepRak) {
        if (typeof handleScanRak === 'function') {
          await handleScanRak(chatId, userId, imageBuffer, session);
        }
        return;
      }
      
      // Foto saat SO aktif tanpa step - anggap mau pindah rak via scan
      if (!session.soSetupStep && session.soInfo?.rakAktif && session.soInfo.rakAktif !== 'EDIT_MODE') {
        if (typeof handleScanRakPindah === 'function') {
          await handleScanRakPindah(chatId, userId, imageBuffer, session);
        }
        return;
      }
    }
    
    // ★ Scan laporan penjualan
    if (session.scanActive) {
      await handleScanModeLaporan(chatId, userId, msg.caption || '', imageBuffer, session);
      return;
    }
    
    // ★ Wizard laporan harga
    if (session.hargaActive) {
      await handleHargaMode(chatId, userId, msg.caption || '', imageBuffer, session);
      return;
    }
    
    // ★ Berita Acara scan tabel iPos
    if (session.mode === 'beritaacara' && session.baSection) {
      if (typeof handleBaScanFoto === 'function') {
        await handleBaScanFoto(chatId, userId, imageBuffer, session);
      }
      return;
    }
    
    // ★ Default: AI Vision umum
    await kirim(chatId, '📸 _Menganalisa foto..._');
    const prompt = msg.caption
      ? `Foto toko perabot. ${msg.caption}. Jawab bahasa Indonesia.`
      : 'Foto toko perabot. Analisa singkat dalam bahasa Indonesia.';
    const result = await analisaGambarBuffer(imageBuffer, prompt);
    if (result) {
      await kirim(chatId, `📸 *Hasil Analisa AI:*\n${GARIS_TEBAL}\n\n${result}`);
    } else {
      await kirim(chatId, '❌ AI Vision tidak tersedia.');
    }
    
  } catch(err) {
    log.error('PHOTO', err.message);
    kirim(chatId, '❌ Error: ' + err.message);
  }
});

// ════════════════════════════════════════════════════════════════
//   34B. HANDLER SCAN BARCODE/NAMA RAK
// ════════════════════════════════════════════════════════════════

async function handleScanRak(chatId, userId, imageBuffer, session) {
  const tokoKode = session.tokoKode;
  const namaToko = NAMA_TOKO[tokoKode];
  
  await kirim(chatId, '📸 _Sedang scan QR/barcode/nama rak..._');
  
  try {
    let namaRakScan = null;
    let metodeScan = '';
    
    // ★ METODE 1: Coba decode QR code dulu
    log.info('SCAN_RAK', 'Coba decode QR...');
    const qrResult = await decodeQRFromBuffer(imageBuffer);
    if (qrResult) {
      namaRakScan = bersihkanHasilQR(qrResult);
      if (namaRakScan) {
        metodeScan = 'QR Code';
        log.info('SCAN_RAK', `QR berhasil: ${namaRakScan}`);
      }
    }
    
    // ★ METODE 2: Jika QR gagal, fallback ke AI Vision (baca tulisan biasa)
    if (!namaRakScan) {
      log.info('SCAN_RAK', 'QR gagal, coba AI Vision...');
      try {
        const aiText = await analisaGambarBuffer(imageBuffer, SCAN_PROMPT_RAK);
        namaRakScan = parseHasilScanRak(aiText);
        if (namaRakScan) metodeScan = 'AI Vision (tulisan)';
      } catch(aiErr) {
        log.warn('SCAN_RAK', 'AI Vision juga gagal: ' + aiErr.message);
      }
    }
    
    // ★ Tidak ada yang berhasil
        if (!namaRakScan) {
      await kirim(chatId,
        `⚠️ *Tidak bisa membaca rak dari foto*\n${GARIS_TEBAL}\n\n` +
        `❌ QR Code: tidak terdeteksi\n` +
        `❌ Tulisan: tidak terbaca\n\n` +
        `💡 *Tips agar QR berhasil terbaca:*\n` +
        `• ✅ Foto QR code dari **layar HP langsung** (bukan screenshot)\n` +
        `• ✅ QR memenuhi **60-80% frame foto**\n` +
        `• ✅ Foto **tegak lurus** (tidak miring)\n` +
        `• ✅ Cahaya cukup, tidak ada **pantulan**\n` +
        `• ✅ Hindari foto **layar HP** dengan HP lain (moire pattern)\n\n` +
        `💡 *Alternatif:*\n` +
        `• Print QR code di kertas, lalu foto\n` +
        `• Foto tulisan nama rak langsung (jangan QR)\n` +
        `• Atau **ketik nama rak manual**\n\n` +
        `📸 Coba foto lagi, atau ketik nama rak.`
      );
      return;
    }
    
    // ★ Cek apakah rak sudah ada (mirip)
    const rakExisting = findRakMirip(tokoKode, namaRakScan);
    
    if (rakExisting) {
      // RAK SUDAH ADA
      const items = getBarangDiRak(tokoKode, rakExisting);
      const itemCount = Object.keys(items).length;
      const usersAktif = getAllUsersAktif(tokoKode);
      const pegangRak = Object.values(usersAktif).find(u => u.rakAktif === rakExisting);
      
      updateSesi(userId, { soScanRakPending: rakExisting });
      
      let m = `✅ *Berhasil scan!* (via ${metodeScan})\n${GARIS_TEBAL}\n\n`;
      m += `📸 Hasil scan: *${escapeMd(namaRakScan)}*\n`;
      m += `🔍 Ditemukan rak existing: *${escapeMd(rakExisting)}*\n\n`;
      m += `📊 Info rak:\n`;
      m += `   📦 ${itemCount} jenis barang\n`;
      if (pegangRak) m += `   🟢 Sedang dipegang: ${pegangRak.nama}\n`;
      m += `\n${GARIS_TIPIS}\n\n`;
      m += `💬 *Apa yang ingin Anda lakukan?*`;
      
      await kirim(chatId, m, {
        reply_markup: { inline_keyboard: [
          [{ text: `✅ Pakai Rak Ini (${rakExisting})`, callback_data: 'so:scanrak:pakai' }],
          [{ text: '🆕 Buat Rak Baru (Beda Nama)', callback_data: 'so:scanrak:baru' }],
          [{ text: '🔙 Batal', callback_data: 'so:scanrak:batal' }],
        ]}
      });
    } else {
      // RAK BARU
      updateSesi(userId, { soScanRakPending: namaRakScan });
      
      await kirim(chatId,
        `✅ *Berhasil scan!* (via ${metodeScan})\n${GARIS_TEBAL}\n\n` +
        `📸 Hasil scan: *${escapeMd(namaRakScan)}*\n` +
        `🆕 Status: *Rak BARU* (belum pernah ada)\n\n` +
        `${GARIS_TIPIS}\n\n` +
        `💬 *Pakai nama rak ini?*`,
        { reply_markup: { inline_keyboard: [
          [{ text: `✅ Ya, Buat "${namaRakScan}"`, callback_data: 'so:scanrak:pakai' }],
          [{ text: '✏️ Edit Nama Rak', callback_data: 'so:scanrak:edit' }],
          [{ text: '🔙 Batal', callback_data: 'so:scanrak:batal' }],
        ]}}
      );
    }
  } catch(err) {
    log.error('SCAN_RAK', err.message);
    await kirim(chatId, '❌ Gagal scan: ' + err.message + '\n\n💡 Coba foto lagi atau ketik nama rak manual.');
  }
}

async function handleScanRakPindah(chatId, userId, imageBuffer, session) {
  const tokoKode = session.tokoKode;
  const namaToko = NAMA_TOKO[tokoKode];
  const rakAktifSkrg = session.soInfo.rakAktif;
  
  await kirim(chatId, '📸 _Sedang scan QR/barcode/nama rak..._');
  
  try {
    let namaRakScan = null;
    let metodeScan = '';
    
    // ★ METODE 1: QR code dulu
    const qrResult = await decodeQRFromBuffer(imageBuffer);
    if (qrResult) {
      namaRakScan = bersihkanHasilQR(qrResult);
      if (namaRakScan) metodeScan = 'QR Code';
    }
    
    // ★ METODE 2: Fallback AI Vision
    if (!namaRakScan) {
      try {
        const aiText = await analisaGambarBuffer(imageBuffer, SCAN_PROMPT_RAK);
        namaRakScan = parseHasilScanRak(aiText);
        if (namaRakScan) metodeScan = 'AI Vision';
      } catch(aiErr) {
        log.warn('SCAN_RAK_PINDAH', 'AI gagal: ' + aiErr.message);
      }
    }
    
    if (!namaRakScan) {
      await kirim(chatId,
        `⚠️ *Tidak bisa membaca rak*\n\n` +
        `❌ QR Code: tidak terdeteksi\n` +
        `❌ Tulisan: tidak terbaca\n\n` +
        `💡 Coba foto QR lebih jelas atau ketik nama manual.`,
        { reply_markup: kbSOAktif() }
      );
      return;
    }
    
    // Cek apakah rak sama dengan yang aktif
    if (rakAktifSkrg.toLowerCase().replace(/[\s\-_]/g, '') === namaRakScan.toLowerCase().replace(/[\s\-_]/g, '')) {
      await kirim(chatId,
        `ℹ️ *Anda sudah di rak ini!*\n\n` +
        `📦 Rak Aktif: *${escapeMd(rakAktifSkrg)}*\n` +
        `📸 Hasil scan (via ${metodeScan}): *${escapeMd(namaRakScan)}*\n\n` +
        `Tetap lanjutkan input di rak ini.`,
        { reply_markup: kbSOAktif() }
      );
      return;
    }
    
    const rakExisting = findRakMirip(tokoKode, namaRakScan);
    const targetRak = rakExisting || namaRakScan;
    const isBaru = !rakExisting;
    
    updateSesi(userId, { soScanRakPindahPending: targetRak });
    
    const itemCount = isBaru ? 0 : Object.keys(getBarangDiRak(tokoKode, targetRak)).length;
    const usersAktif = getAllUsersAktif(tokoKode);
    const pegangRak = Object.values(usersAktif).find(u => u.rakAktif === targetRak);
    
    let m = `✅ *Hasil Scan!* (via ${metodeScan})\n${GARIS_TEBAL}\n\n`;
    m += `📸 Hasil: *${escapeMd(namaRakScan)}*\n`;
    m += `🎯 Target: *${escapeMd(targetRak)}* ${isBaru ? '(BARU)' : '(EXISTING)'}\n`;
    m += `📦 Rak aktif saat ini: ${rakAktifSkrg}\n\n`;
    
    if (!isBaru) {
      m += `📊 Info rak target:\n`;
      m += `   📦 ${itemCount} jenis barang\n`;
      if (pegangRak && String(pegangRak.nama) !== String(getNama(userId))) {
        m += `   ⚠️ Sedang dipegang: ${pegangRak.nama}\n`;
      }
      m += '\n';
    }
    
    m += `${GARIS_TIPIS}\n💬 *Pindah ke rak ini?*`;
    
    await kirim(chatId, m, {
      reply_markup: { inline_keyboard: [
        [{ text: `✅ Pindah ke "${targetRak}"`, callback_data: 'so:scanrak:pindah' }],
        [{ text: '🔙 Batal (Tetap di Rak Ini)', callback_data: 'so:scanrak:batal' }],
      ]}
    });
  } catch(err) {
    log.error('SCAN_RAK_PINDAH', err.message);
    await kirim(chatId, '❌ Gagal scan: ' + err.message, { reply_markup: kbSOAktif() });
  }
}

// ════════════════════════════════════════════════════════════════
//   35. SAPAAN HELPER
// ════════════════════════════════════════════════════════════════

const SAPAAN_MAP = {
  'halo': ['Halo e','Haloo bo\u2019i','Hai juga e'],
  'hai': ['Hai e','Haiii bo\u2019i','Halo juga e'],
  'hi': ['Hi e','Hiii','Hello e'],
  'hello': ['Hello e','Helloo bo\u2019i'],
  'hei': ['Hei e','Heii bo\u2019i'],
  'hey': ['Hey e','Heyyy'],
  'assalamualaikum': ['Waalaikumsalam warahmatullahi wabarakatuh e'],
  'pagi': ['Pagi juga e','Bae pagi, bo\u2019i'],
  'siang': ['Siang juga e','Bae siang, bo\u2019i'],
  'sore': ['Sore juga e','Bae sore, bo\u2019i'],
  'malam': ['Malam juga e','Bae malam, bo\u2019i'],
  'tabe': ['Tabe juga e','Tabe, bo\u2019i'],
  'permisi': ['Iya e, ada yang beta bisa bantu kow..?'],
};

const SAPAAN_KUPANG_MAP = {
  'be su datang': 'halo', 'beta datang': 'halo', 'lu ada': 'halo',
  'karmana': 'halo', 'bae': 'halo', 'bo\u2019i': 'halo',
};

const TERIMAKASIH_LIST = ['terima kasih','terimakasih','makasih','thanks','thank you','thx','tq','ty','makasi','trimakasih'];

function isSapaan(low) {
  const sorted = Object.keys(SAPAAN_MAP).sort((a, b) => b.length - a.length);
  for (const k of sorted) {
    if (low === k || low.startsWith(k + ' ') || low.startsWith(k + ',') || low.startsWith(k + '!')) return k;
  }
  // sapaan khas Kupang: be su datang, lu ada, karmana, bae, bo'i...
  const kupang = Object.keys(SAPAAN_KUPANG_MAP).sort((a, b) => b.length - a.length);
  for (const k of kupang) {
    if (low === k || low.startsWith(k + ' ') || low.startsWith(k + ',') || low.startsWith(k + '!')) return SAPAAN_KUPANG_MAP[k];
  }
  return null;
}

function isTerimakasih(low) {
  return TERIMAKASIH_LIST.some(k => low === k || low.startsWith(k + ' '));
}

function balasSapaan(userId, kataSapaan) {
  const nama = getNama(userId);
  const balasan = SAPAAN_MAP[kataSapaan] || ['Halo e'];
  const p = balasan[Math.floor(Math.random() * balasan.length)];
  return p + (nama ? `, *${escapeMd(nama)}*` : '') + '! 😊 Ada yang beta bisa bantu kow..?';
}

function balasTerimakasih(userId) {
  const nama = getNama(userId);
  const n = nama ? `, *${escapeMd(nama)}*` : '';
  const ops = [`Sama-sama${n} e! 😊`, `Senang bisa bantu${n} e! ✨`, `Sonde masalah${n}, kapan sa beta ada ni 🙏`];
  return ops[Math.floor(Math.random() * ops.length)];
}

// ════════════════════════════════════════════════════════════════
//   36. SMART KEYWORD DETECTOR (Untuk navigasi menu via ketik)
// ════════════════════════════════════════════════════════════════

const MENU_KEYWORDS = {
  // ═══ MENU UTAMA ═══
  'menu': { action: 'menu:main', label: '📋 Menu Utama', priority: 'high' },
  'menu utama': { action: 'menu:main', label: '📋 Menu Utama', priority: 'high' },
  'main menu': { action: 'menu:main', label: '📋 Menu Utama', priority: 'high' },
  'home': { action: 'menu:main', label: '📋 Menu Utama', priority: 'high' },
  'kembali ke menu': { action: 'menu:main', label: '📋 Menu Utama', priority: 'high' },
  'back to menu': { action: 'menu:main', label: '📋 Menu Utama', priority: 'high' },
  
  // ═══ CARI BARANG ═══
  'cari': { action: 'menu:4', label: '🔍 Cari Barang', priority: 'high' },
  'cari barang': { action: 'menu:4', label: '🔍 Cari Barang', priority: 'high' },
  'search': { action: 'menu:4', label: '🔍 Cari Barang', priority: 'high' },
  'lihat barang': { action: 'menu:4', label: '🔍 Cari Barang', priority: 'high' },
  'menu cari': { action: 'menu:4', label: '🔍 Cari Barang', priority: 'high' },
  
  // ═══ STOCK OPNAME ═══
  'so': { action: 'menu:5', label: '📦 Stock Opname', priority: 'high' },
  'stock opname': { action: 'menu:5', label: '📦 Stock Opname', priority: 'high' },
  'stok opname': { action: 'menu:5', label: '📦 Stock Opname', priority: 'high' },
  'opname': { action: 'menu:5', label: '📦 Stock Opname', priority: 'high' },
  'menu so': { action: 'menu:5', label: '📦 Stock Opname', priority: 'high' },
  'mulai so': { action: 'menu:5', label: '📦 Stock Opname', priority: 'high' },
  
  // ═══ LAPORAN PENJUALAN ═══
  'laporan penjualan': { action: 'menu:1', label: '📊 Laporan Penjualan', priority: 'high' },
  'lap penjualan': { action: 'menu:1', label: '📊 Laporan Penjualan', priority: 'high' },
  'menu penjualan': { action: 'menu:1', label: '📊 Laporan Penjualan', priority: 'high' },
  'penjualan': { action: 'menu:1', label: '📊 Laporan Penjualan', priority: 'medium' },
  'lap jual': { action: 'menu:1', label: '📊 Laporan Penjualan', priority: 'high' },
  
  // ═══ LAPORAN HOMMY & KIREI (per merek, rentang tanggal) ═══
  'laporan homy kirei': { action: 'menu:hk', label: '🛋️ HOMMY & KIREI', priority: 'high' },
  'laporan hommy kirei': { action: 'menu:hk', label: '🛋️ HOMMY & KIREI', priority: 'high' },
  'lap homy kirei': { action: 'menu:hk', label: '🛋️ HOMMY & KIREI', priority: 'high' },
  'laporan homy': { action: 'menu:hk', label: '🛋️ HOMMY & KIREI', priority: 'high' },
  'laporan hommy': { action: 'menu:hk', label: '🛋️ HOMMY & KIREI', priority: 'high' },
  'laporan kirei': { action: 'menu:hk', label: '🛋️ HOMMY & KIREI', priority: 'high' },
  'omzet homy kirei': { action: 'menu:hk', label: '🛋️ HOMMY & KIREI', priority: 'high' },
  
  // ═══ LAPORAN HARGA ═══
  'laporan harga': { action: 'menu:2', label: '🏷️ Laporan Harga', priority: 'high' },
  'lap harga': { action: 'menu:2', label: '🏷️ Laporan Harga', priority: 'high' },
  'menu harga': { action: 'menu:2', label: '🏷️ Laporan Harga', priority: 'high' },
  
  // ═══ LAPORAN MARKETPLACE ═══
  'laporan marketplace': { action: 'menu:3', label: '🛒 Laporan Marketplace', priority: 'high' },
  'lap marketplace': { action: 'menu:3', label: '🛒 Laporan Marketplace', priority: 'high' },
  'marketplace': { action: 'menu:3', label: '🛒 Laporan Marketplace', priority: 'high' },
  'lap mp': { action: 'menu:3', label: '🛒 Laporan Marketplace', priority: 'high' },
  'menu mp': { action: 'menu:3', label: '🛒 Laporan Marketplace', priority: 'high' },
  
  // ═══ BERITA ACARA ═══
  'berita acara': { action: 'menu:6', label: '📋 Berita Acara', priority: 'high' },
  'ba': { action: 'menu:6', label: '📋 Berita Acara', priority: 'medium' },
  'menu ba': { action: 'menu:6', label: '📋 Berita Acara', priority: 'high' },
  'buat ba': { action: 'menu:6', label: '📋 Berita Acara', priority: 'high' },

  // ═══ HOMEBASE ═══
  'homebase': { action: 'menu:7', label: '🏠 Input Homebase', priority: 'high' },
  'input homebase': { action: 'menu:7', label: '🏠 Input Homebase', priority: 'high' },
  'scan nota': { action: 'menu:7', label: '🏠 Input Homebase', priority: 'high' },
  'nota supplier': { action: 'menu:7', label: '🏠 Input Homebase', priority: 'high' },
  'banding harga': { action: 'menu:7', label: '🏠 Input Homebase', priority: 'high' },
  
  // ═══ AI CHAT ═══
  'ai': { action: 'menu:ai', label: '🤖 AI Chat', priority: 'medium' },
  'ai chat': { action: 'menu:ai', label: '🤖 AI Chat', priority: 'high' },
  'chat ai': { action: 'menu:ai', label: '🤖 AI Chat', priority: 'high' },
  'aiva': { action: 'menu:ai', label: '🤖 AI Chat', priority: 'high' },
  
  // ═══ MENU ADMIN ═══
  'admin': { action: 'menu:9', label: '👑 Menu Admin', priority: 'high', adminOnly: true },
  'menu admin': { action: 'menu:9', label: '👑 Menu Admin', priority: 'high', adminOnly: true },
  'panel admin': { action: 'menu:9', label: '👑 Menu Admin', priority: 'high', adminOnly: true },
  
  // ═══ INFO & BANTUAN ═══
  'info': { action: 'menu:info', label: 'ℹ️ Info Bot', priority: 'medium' },
  'info bot': { action: 'menu:info', label: 'ℹ️ Info Bot', priority: 'high' },
  'help': { action: 'menu:help', label: '❓ Bantuan', priority: 'high' },
  'bantuan': { action: 'menu:help', label: '❓ Bantuan', priority: 'high' },
  'panduan': { action: 'menu:help', label: '❓ Bantuan', priority: 'high' },
  'tutorial': { action: 'menu:help', label: '❓ Bantuan', priority: 'high' },
  'cara pakai': { action: 'menu:help', label: '❓ Bantuan', priority: 'high' },
};

function detectMenuKeyword(text) {
  const low = text.toLowerCase().trim();
  
  // Exact match dulu (paling akurat)
  if (MENU_KEYWORDS[low]) return { keyword: low, ...MENU_KEYWORDS[low] };
  
  // Match dengan punctuation removed
  const cleaned = low.replace(/[.,!?]/g, '').trim();
  if (MENU_KEYWORDS[cleaned]) return { keyword: cleaned, ...MENU_KEYWORDS[cleaned] };
  
  // Partial match (sorted by length, longest first untuk akurasi)
  const sortedKeys = Object.keys(MENU_KEYWORDS).sort((a, b) => b.length - a.length);
  
  for (const kw of sortedKeys) {
    const info = MENU_KEYWORDS[kw];
    
    // Match: text dimulai dengan keyword + spasi/koma
    if (low === kw) return { keyword: kw, ...info };
    if (low.startsWith(kw + ' ')) return { keyword: kw, ...info };
    if (low.startsWith(kw + ',')) return { keyword: kw, ...info };
    if (low.endsWith(' ' + kw)) return { keyword: kw, ...info };
    
    // Untuk priority HIGH, izinkan match di tengah
    if (info.priority === 'high' && low.includes(' ' + kw + ' ')) {
      return { keyword: kw, ...info };
    }
  }
  
  return null;
}

// Deteksi kalimat yang MENGANDUNG keyword menu (tapi tidak persis)
// Contoh: "buka menu utama dong" → match "menu utama"
function detectMenuInSentence(text) {
  const low = text.toLowerCase().trim();
  
  // Pattern: "buka/masuk/pergi ke MENU"
  const triggerWords = ['buka', 'masuk', 'pergi ke', 'kembali ke', 'mau ke', 'mau buka', 'ke menu', 'pindah ke'];
  
  for (const trigger of triggerWords) {
    if (low.includes(trigger)) {
      // Cek apakah ada nama menu setelah trigger
      const sortedKeys = Object.keys(MENU_KEYWORDS).sort((a, b) => b.length - a.length);
      for (const kw of sortedKeys) {
        if (low.includes(kw)) {
          return { keyword: kw, ...MENU_KEYWORDS[kw], viaSentence: true };
        }
      }
    }
  }
  
  return null;
}

// Eksekusi aksi menu secara langsung (tanpa callback)
async function executeMenuAction(chatId, userId, action) {
  // Simulasikan klik tombol
// ★ TAMBAH INI: Handler Menu Utama
  if (action === 'menu:main') {
    resetSesi(userId);
    const userName = getNama(userId) || 'Kakak';
    return kirim(chatId, buildWelcome(userId, userName), { 
      reply_markup: kbMainMenu(userId) 
    });
  }
  
  if (action === 'menu:1' || action === 'menu:2' || action === 'menu:5' || action === 'menu:6') {
    const menuType = parseInt(action.split(':')[1]);
    if (menuType !== 4 && !bisaAksesLaporan(userId)) {
      return kirim(chatId, '🚫 Akses ditolak. Khusus staff laporan.');
    }
    const labels = { 1: 'Laporan Penjualan', 2: 'Laporan Harga', 5: 'Stock Opname', 6: 'Berita Acara' };
    return kirim(chatId, `🏦 *Pilih Toko - ${labels[menuType]}*\n${GARIS_TEBAL}`, { 
      reply_markup: kbPilihToko(menuType, menuType === 6) 
    });
  }
  
  if (action === 'menu:3') {
    return mulaiLaporanMarketplace(chatId, userId);
  }
  
  if (action === 'menu:4') {
    return kirim(chatId, '🔍 *Cari Barang*\n\nKetik nama barang atau kode.\n\n*Contoh:*\n• `dandang eagle 20`\n• `harga panci di cp`\n• `grosir kompor`', {
      reply_markup: { inline_keyboard: [[{ text: '🔙 Menu Utama', callback_data: 'menu:main' }]]}
    });
  }
  
  if (action === 'menu:ai') {
    return kirim(chatId, '🤖 *AI Chat*\n\nKetik pertanyaan apa saja!', {
      reply_markup: { inline_keyboard: [[{ text: '🔙 Menu Utama', callback_data: 'menu:main' }]]}
    });
  }
  
  // ★ Laporan penjualan per merek HOMMY & KIREI (rentang tanggal)
  if (action === 'menu:hk') {
    if (!bisaAksesLaporan(userId)) return kirim(chatId, '🚫 Akses ditolak. Khusus staff laporan.');
    return mulaiLaporanMerek(chatId, userId);
  }
  if (action === 'menu:hknk') {
    if (!bisaAksesLaporan(userId)) return kirim(chatId, '🚫 Akses ditolak. Khusus staff laporan.');
    return mulaiLaporanMerek(chatId, userId, '', 'nk');
  }
  if (action === 'menu:hkkefa') {
    if (!bisaAksesLaporan(userId)) return kirim(chatId, '🚫 Akses ditolak. Khusus staff laporan.');
    return mulaiLaporanMerek(chatId, userId, '', 'kefa');
  }
  if (action === 'menu:mpkefa') {
    if (!bisaAksesLaporan(userId)) return kirim(chatId, '🚫 Akses ditolak. Khusus staff laporan.');
    return mulaiLaporanMarketplace(chatId, userId, '', 'kefa');
  }
    // ★ Homebase
  if (action === 'menu:7') {
    if (!bisaAksesLaporan(userId)) return kirim(chatId, '🚫 Akses ditolak.');
    return kirim(chatId, `🏠 *INPUT BARANG HOMEBASE*\n${GARIS_TEBAL}\n\nPilih toko:`, {
      reply_markup: kbPilihToko(7)
    });
  }
  if (action === 'menu:9' && isAdmin(userId)) {
    return kirim(chatId, '👑 *MENU ADMIN*', { reply_markup: kbAdminMenu() });
  }
  
  if (action === 'menu:info') {
    const uptime = Math.floor(process.uptime());
    return kirim(chatId,
      `ℹ️ *INFO BOT*\n${GARIS_TEBAL}\n🤖 ${CONFIG.appName}\n📦 ${DATA_BARANG.length} barang\n👥 ${MEMBERS.length} members\n⏱️ Uptime: ${Math.floor(uptime/3600)}j ${Math.floor((uptime%3600)/60)}m\n\n*Your Info:*\n🆔 \`${userId}\`\n📛 ${getUserRole(userId)}`
    );
  }
  
  if (action === 'menu:help') {
    return kirim(chatId,
      '❓ *PANDUAN E*\n' + GARIS_TEBAL + '\n\n' +
      '💬 *Cara capat (ketik langsung sa):*\n' +
      '• `stock opname` - buka SO\n' +
      '• `cari barang` - cari\n' +
      '• `laporan harga` - lap harga\n' +
      '• `laporan penjualan 24/09` - penjualan kasir CP\n' +
      '• `laporan nk penjualan 24/09` - penjualan kasir NK\n' +
      '• `laporan homy kirei` - penjualan HOMMY & KIREI (pilih tanggal)\n' +
      '• `laporan homy nk 1-20 september 2026` - HOMMY & KIREI NK\n' +
      '• `laporan homy kefa 1-20 september 2026` - HOMMY & KIREI KEFA\n' +
      '• `marketplace` - lap mp\n' +
      '• `laporan marketplace nk 25/09` - lap mp NK\n' +
      '• `laporan marketplace kefa 25/09` - lap mp KEFA\n' +
      '• `berita acara` - BA\n' +
      '• `info` - info bot\n\n' +
      '🔍 *Cari barang langsung:*\n' +
      'Ketik: `cari [nama]` atau `harga [nama]`\n' +
      '*Contoh:* `cari dandang eagle`\n\n' +
      '*Kode Toko:* NK, TDM, Oesapa, Kefa, CP',
      { reply_markup: { inline_keyboard: [[{ text: '🔙 Menu Utama', callback_data: 'menu:main' }]]}}
    );
  }
}

// Cek apakah teks tampak seperti query cari barang (dengan keyword eksplisit)
function isCariBarangCommand(low) {
  const cariKeywords = ['cari ', 'harga ', 'stok ', 'stock ', 'cek ', 'lihat ', 'beli '];
  return cariKeywords.some(k => low.startsWith(k));
}

// Cek apakah ini kode barang (NN00001, dll)
function isKodeBarang(text) {
  return /^[a-z]{2,5}\d{2,6}$/i.test(text.trim());
}

// ════════════════════════════════════════════════════════════════
//   34C. DOCUMENT / EXCEL UPLOAD HANDLER
// ════════════════════════════════════════════════════════════════

bot.on('document', async (msg) => {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  
  if (!isMember(userId)) return kirim(chatId, buildGuestWelcome(msg.from.first_name, userId));
  
  const doc = msg.document;
  const fileName = (doc.file_name || '').toLowerCase();
  
  // Cek apakah file Excel (.xlsx atau .xls)
  if (!fileName.endsWith('.xlsx') && !fileName.endsWith('.xls')) {
    return kirim(chatId, '⚠️ Silakan kirim file dengan format Excel (`.xlsx` atau `.xls`).');
  }
  
  // Hanya admin atau staff yang diizinkan update harga toko
  if (!isAdmin(userId) && !isStaff(userId)) {
    return kirim(chatId, '🚫 Hanya Admin atau Staff yang diizinkan mengupdate file Excel harga toko.');
  }
  
  // Deteksi kode toko dari nama file (misal: nk.xlsx, tdm.xlsx, oesapa.xlsx, kefa.xlsx, cp.xlsx)
  let tokoKode = null;
  for (const t of TOKO_LIST) {
    if (fileName.includes(t.kode)) {
      tokoKode = t.kode;
      break;
    }
  }
  
  // Jika nama file tidak mengandung kode toko, minta konfirmasi pilihan toko via Inline Keyboard
  if (!tokoKode) {
    const inlineButtons = TOKO_LIST.map(t => [{
      text: `${t.icon} ${t.nama} (${t.kode.toUpperCase()})`,
      callback_data: `upload_excel:${t.kode}:${doc.file_id}`
    }]);
    
    return kirim(chatId, 
      `📊 *FILE EXCEL DITERIMA: ${doc.file_name}*\n${GARIS_TEBAL}\n\n` +
      `Silakan pilih toko mana yang akan di-update harga tokonya:`, 
      { reply_markup: { inline_keyboard: inlineButtons } }
    );
  }
  
  // Proses upload Excel jika toko sudah terdeteksi dari nama file
  await prosesUpdateExcelToko(chatId, userId, tokoKode, doc.file_id, doc.file_name);
});

// Helper untuk memproses file Excel & commit ke GitHub
async function prosesUpdateExcelToko(chatId, userId, tokoKode, fileId, fileName) {
  const toko = TOKO_LIST.find(t => t.kode === tokoKode);
  const namaToko = toko ? toko.nama : tokoKode.toUpperCase();
  
  const statusMsg = await kirim(chatId, `⏳ _Mengunduh & memproses file Excel ${fileName} untuk ${namaToko}..._`);
  
  try {
    const fileLink = await bot.getFileLink(fileId);
    const response = await axios.get(fileLink, { responseType: 'arraybuffer', timeout: 20000, maxContentLength: 25 * 1024 * 1024 });
    const fileBuffer = Buffer.from(response.data);
    
    // Simpan file Excel ke lokal server
    const targetPath = CONFIG.paths.excelPerToko[tokoKode];
    fs.writeFileSync(targetPath, fileBuffer);
    
    // Reload data Excel di memori bot (non-blocking: parse di worker thread)
    try {
      await loadExcelAsync({ syncIpos: false });
    } catch (e) {
      log.warn('EXCEL', 'Reload setelah upload gagal: ' + e.message);
    }
    
    let resultMsg = `✅ *SUKSES UPDATE HARGA TOKO ${namaToko.toUpperCase()}*\n${GARIS_TEBAL}\n\n` +
      `📁 File lokal: \`harga_toko/${tokoKode}.xlsx\` berhasil diperbarui.\n` +
      `🔄 Memory bot telah di-reload dengan data baru.`;
      
    // Upload & Commit ke GitHub Repository
    if (isGitHubEnabled) {
      await bot.editMessageText(`⏳ _Melakukan commit & push ke GitHub repository..._`, {
        chat_id: chatId,
        message_id: statusMsg.message_id,
        parse_mode: 'Markdown'
      });
      
      const githubSuccess = await saveExcelToGitHub(tokoKode, fileBuffer);
      if (githubSuccess) {
        resultMsg += `\n🚀 *GitHub Sync*: File \`harga_toko/${tokoKode}.xlsx\` berhasil dipush & dicommit ke branch \`${GITHUB_CONFIG.branch}\`!`;
      } else {
        resultMsg += `\n⚠️ *GitHub Sync*: Gagal meng-push ke GitHub. (Tetap tersimpan secara lokal)`;
      }
    }
    
    await bot.editMessageText(resultMsg, {
      chat_id: chatId,
      message_id: statusMsg.message_id,
      parse_mode: 'Markdown'
    });
    
  } catch(err) {
    log.error('EXCEL_UPLOAD', err.message);
    await kirim(chatId, `❌ Gagal memproses file Excel: ${err.message}`);
  }
}

// ════════════════════════════════════════════════════════════════
//   36B. MAIN MESSAGE HANDLER (SMART ROUTING + KONFIRMASI)
// ════════════════════════════════════════════════════════════════

bot.on('message', async (msg) => {
  // Catat SEMUA pesan masuk lebih dulu, termasuk command/media yang akan
  // ditangani handler lain. Ini yang membuat riwayat tidak hilang saat restart.
  try { botDb.recordIncoming(msg); } catch(e) {}
  if (msg.from && msg.chat) {
    try {
      const s0 = getSesi(msg.from.id);
      s0._chatId = msg.chat.id;
      if (msg.text) { s0._lastMessage = msg.text.slice(0, 1000); s0._lastIntent = msg.text.slice(0, 200); }
      else if (msg.caption) { s0._lastMessage = msg.caption.slice(0, 1000); s0._lastIntent = 'media'; }
      botDb.saveSession(msg.from.id, msg.chat.id, s0, {
        last_message: s0._lastMessage, last_intent: s0._lastIntent, last_seen_at: Date.now(),
      });
    } catch(e) {}
  }

  // HANDLER DOCUMENT/EXCEL
  if (msg.document) return; // dokumen ditangani khusus oleh handler 'document' di atas
  
  if (msg.text && msg.text.startsWith('/')) return;
  if (!msg.text) return;
  if (msg.voice || msg.photo) return;
  
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const text = msg.text.trim();
  const low = text.toLowerCase();
  
  if (!isMember(userId)) {
    return kirim(chatId, buildGuestWelcome(msg.from.first_name, userId));
  }
  if (/^(menu|menu utama|batal|keluar|stop|reset)$/i.test(text) || low === 'mulai') {
    resetSesi(userId);
    return kirim(chatId, '📋 *MENU UTAMA*', { reply_markup: kbMainMenu(userId) });
  }
  
  trackChat(userId, text);
  const session = getSesi(userId);
  
  // ★ PRIORITY 1: Mode aktif (route DULU sebelum apapun)
    if (session.scanActive) {
    return handleScanModeLaporan(chatId, userId, text, null, session);
  }
  
  // ★ Homebase mode
  if (session.mode === 'homebase') {
    return handleHomebaseMode(chatId, userId, text, null, session);
  }
  
  // ★ Simpan Nota mode
  if (session.mode === 'nota') {
    return handleSimpanNotaText(chatId, userId, text, session);
  }
  
  if (session.hargaActive) {
    return handleHargaMode(chatId, userId, text, null, session);
  }
  
  if (session.mode === 'stockopname') {
    return handleStockOpnameMode(chatId, userId, text, session);
  }
  
  if (session.mode === 'beritaacara') {
    return handleBeritaAcaraMode(chatId, userId, text, session);
  }
  
  // ★ PRIORITY 2: Konfirmasi pending (user merespons konfirmasi sebelumnya)
  if (session.pendingKonfirmasi) {
    const pk = session.pendingKonfirmasi;
    updateSesi(userId, { pendingKonfirmasi: null });
    
    if (low === 'ya' || low === 'y' || low === 'yes' || low === 'ok' || low === 'oke') {
      // User setuju → jalankan aksi
      if (pk.action === 'cari') {
        return prosesCari(chatId, userId, pk.text, null);
      }
      if (pk.action === 'menu') {
        return executeMenuAction(chatId, userId, pk.menuAction);
      }
    } else if (low === 'tidak' || low === 'no' || low === 'n' || low === 'batal') {
      return kirim(chatId, '👌 OK, dibatalkan.', { reply_markup: kbMainMenu(userId) });
    } else {
      // User ketik hal lain → anggap perintah baru, lanjut proses normal
    }
  }

    // ★ PRIORITY 2.5: Konfirmasi pending menu navigation
  if (session.pendingMenuAction) {
    const pendingAction = session.pendingMenuAction;
    const pendingLabel = session.pendingMenuLabel || 'menu';
    updateSesi(userId, { pendingMenuAction: null, pendingMenuLabel: null });
    
    if (low === 'ya' || low === 'y' || low === 'yes' || low === 'ok' || low === 'oke') {
      return executeMenuAction(chatId, userId, pendingAction);
    } else if (low === 'tidak' || low === 'no' || low === 'n' || low === 'batal' || low === 'gak') {
      return kirim(chatId, `Oke kak, dibatalkan 😊 Mau ngapain?`, { reply_markup: kbMainMenu(userId) });
    }
    // Kalau jawaban lain, lanjut proses normal (jangan re-trigger menu)
  }
  
  // ★ PRIORITY 2.7: Isian parkir menunggu (laporan penjualan minta input manual)
  if (session.pendingParkir && bisaAksesLaporan(userId)) {
    const pp = session.pendingParkir;
    if (KATA_RESET.includes(low)) {
      updateSesi(userId, { pendingParkir: null });
      // lanjut ke PRIORITY 3 (reset)
    } else {
      const isian = parseParkirInput(text);
      if (isian) {
        updateSesi(userId, { pendingParkir: null });
        if (isian.skip) {
          return tampilkanLaporanKasir(chatId, userId, pp.ymd, { skip: true }, pp.toko);
        }
        return tampilkanLaporanKasir(chatId, userId, pp.ymd, isian, pp.toko);
      }
      if (cobaIsianParkir(text)) {
        // Pesan ini dulu tanpa tombol sama sekali, sehingga petugas yang salah
        // format benar-benar mentok: satu-satunya jalan keluar adalah mengetik
        // ulang. Sekarang tombolnya disertakan lagi supaya bisa langsung dipilih.
        return kirim(chatId,
          `⚠️ Format parkir belum benar.\nKetik 2 angka: \`parkir [di komputer] [stor luar]\`\nContoh: \`parkir 0 778000\`\n\nAtau tekan tombol di bawah:`,
          { parse_mode: 'Markdown', reply_markup: kbIsianParkir(pp.ymd, pp.toko) });
      }
      // teks lain → anggap perintah baru, lanjut proses normal
      updateSesi(userId, { pendingParkir: null });
    }
  }

  // ★ PRIORITY 2.8: Isian tanggal laporan HOMMY & KIREI (tunggu awal → akhir)
  if (session.pendingHK && bisaAksesLaporan(userId)) {
    const hk = session.pendingHK;
    const hkToko = hk.toko || 'cp';
    const mintaLain = /(laporan|rekap|\blap\b|penjualan|kasir|marketplace|cari|harga)/.test(low) && !deteksiLaporanMerek(text) && !deteksiLaporanMerekNk(text) && !deteksiLaporanMerekKefa(text);
    if (KATA_RESET.includes(low)) {
      updateSesi(userId, { pendingHK: null });
      // lanjut ke PRIORITY 3 (reset)
    } else if (mintaLain) {
      // user pindah ke fitur lain → batalkan isian, lanjut proses normal
      updateSesi(userId, { pendingHK: null });
    } else {
      const r = parseRentangTanggal(text);
      const ymd = r ? null : parseTanggalLaporan(low);
      if (hk.step === 'awal') {
        const awal = (r && r.awal) || ymd;
        if (awal) {
          if (awal > ymdLokal(0)) {
            return kirim(chatId, PROMPT_HK_AWAL('⚠️ Tanggal itu masih di masa depan. Ketik tanggal awal lain.', hkToko), { parse_mode: 'Markdown', reply_markup: kbLaporanMerek(hkToko) });
          }
          if (r && r.akhir) {
            updateSesi(userId, { pendingHK: null });
            return tampilkanLaporanMerek(chatId, userId, awal, r.akhir, hkToko);
          }
          updateSesi(userId, { pendingHK: { step: 'akhir', dari: awal, toko: hkToko } });
          return kirim(chatId, PROMPT_HK_AKHIR(awal), { parse_mode: 'Markdown', reply_markup: kbLaporanMerek(hkToko) });
        }
        return kirim(chatId, PROMPT_HK_AWAL('⚠️ Tanggal belum dikenali. Contoh: `1/9` atau `1 september 2026`.', hkToko), { parse_mode: 'Markdown', reply_markup: kbLaporanMerek(hkToko) });
      }
      // step 'akhir'
      let akhir = (r && r.akhir) || ymd;
      if (!akhir) {
        // angka polos "20" → tanggal 20 di bulan yang sama dengan tanggal awal
        const mDay = String(text).trim().match(/^(\d{1,2})$/);
        if (mDay) {
          const [yy, mm] = hk.dari.split('-').map(Number);
          akhir = cekTanggal(yy, mm, +mDay[1]);
        }
      }
      if (!akhir) {
        return kirim(chatId, PROMPT_HK_AKHIR(hk.dari, '⚠️ Tanggal akhir belum dikenali. Contoh: `20/9/2026` atau `20`.'), { parse_mode: 'Markdown', reply_markup: kbLaporanMerek(hkToko) });
      }
      if (akhir < hk.dari) {
        return kirim(chatId, PROMPT_HK_AKHIR(hk.dari, `⚠️ Tanggal akhir (*${escapeMd(labelTanggalYMD(akhir))}*) sebelum tanggal awal. Ketik ulang.`), { parse_mode: 'Markdown', reply_markup: kbLaporanMerek(hkToko) });
      }
      updateSesi(userId, { pendingHK: null });
      return tampilkanLaporanMerek(chatId, userId, hk.dari, akhir, hkToko);
    }
  }

  // ★ PRIORITY 2.9: Isian tanggal laporan MARKETPLACE
  if (session.pendingMP && bisaAksesLaporan(userId)) {
    const mp = session.pendingMP;
    const mpToko = mp.toko || 'cp';
    const mintaLain = /(laporan|rekap|\blap\b|penjualan|kasir|homy|hommy|kirei|cari|harga)/.test(low) && !deteksiLaporanMarketplace(text) && !deteksiLaporanMarketplaceNk(text) && !deteksiLaporanMarketplaceKefa(text);
    if (KATA_RESET.includes(low)) {
      updateSesi(userId, { pendingMP: null });
      // lanjut ke PRIORITY 3 (reset)
    } else if (mintaLain) {
      // user pindah ke fitur lain → batalkan isian, lanjut proses normal
      updateSesi(userId, { pendingMP: null });
    } else {
      const r = parseRentangTanggal(text);
      const ymd = r ? null : parseTanggalLaporan(low);
      const tgl = (r && r.awal) || ymd;
      if (!tgl) {
        return kirim(chatId, PROMPT_MP_TANGGAL('⚠️ Tanggal belum dikenali. Contoh: `25/9` atau `1-25 september 2026`.', mpToko), { parse_mode: 'Markdown', reply_markup: kbLaporanMarketplace(mpToko) });
      }
      if (tgl > ymdLokal(0)) {
        return kirim(chatId, PROMPT_MP_TANGGAL('⚠️ Tanggal itu masih di masa depan. Ketik tanggal lain.', mpToko), { parse_mode: 'Markdown', reply_markup: kbLaporanMarketplace(mpToko) });
      }
      updateSesi(userId, { pendingMP: null });
      return tampilkanLaporanMarketplace(chatId, userId, tgl, (r && r.akhir) || tgl, mpToko);
    }
  }
  
  // ★ PRIORITY 3: Reset commands
  if (KATA_RESET.includes(low)) {
    resetSesi(userId);
    return kirim(chatId, '📋 *MENU UTAMA*', { reply_markup: kbMainMenu(userId) });
  }
  
  // ★ PRIORITY 3.38: Laporan penjualan HOMMY & KIREI NK via chat bebas
  // (mis. "laporan homy nk 1-20 september 2026", "laporan homy kirei nk")
  // WAJIB sebelum detektor CP — detektor CP memang mengabaikan pesan yg menyebut nk.
  if (bisaAksesLaporan(userId) && deteksiLaporanMerekNk(text)) {
    return mulaiLaporanMerek(chatId, userId, text, 'nk');
  }

  // ★ PRIORITY 3.39: Laporan penjualan HOMMY & KIREI KEFA via chat bebas (pola persis NK)
  if (bisaAksesLaporan(userId) && deteksiLaporanMerekKefa(text)) {
    return mulaiLaporanMerek(chatId, userId, text, 'kefa');
  }
  
  // ★ PRIORITY 3.4: Laporan penjualan HOMMY & KIREI via chat bebas
  // (mis. "laporan homy kirei", "laporan homy 1-20 september 2026", "homy kirei")
  if (bisaAksesLaporan(userId) && deteksiLaporanMerek(text)) {
    return mulaiLaporanMerek(chatId, userId, text);
  }
  
  // ★ PRIORITY 3.46: Laporan MARKETPLACE NK via chat bebas
  // (mis. "laporan marketplace nk kemarin", "mp nk 25 september 2026")
  if (bisaAksesLaporan(userId) && deteksiLaporanMarketplaceNk(text)) {
    return mulaiLaporanMarketplace(chatId, userId, text, 'nk');
  }

  // ★ PRIORITY 3.47: Laporan MARKETPLACE KEFA via chat bebas (pola persis NK)
  if (bisaAksesLaporan(userId) && deteksiLaporanMarketplaceKefa(text)) {
    return mulaiLaporanMarketplace(chatId, userId, text, 'kefa');
  }
  
  // ★ PRIORITY 3.45: Laporan MARKETPLACE via chat bebas
  // (mis. "laporan marketplace kemarin", "marketplace 25 september 2026")
  if (bisaAksesLaporan(userId) && deteksiLaporanMarketplace(text)) {
    return mulaiLaporanMarketplace(chatId, userId, text);
  }
  
  // ★ PRIORITY 3.48: Laporan penjualan kasir NK via chat bebas
  // (mis. "laporan nk penjualan kemarin", "laporan kasir nk 24/09/2026", "omzet nk hari ini")
  if (bisaAksesLaporan(userId)) {
    const ymdNk = deteksiLaporanKasirNk(text);
    if (ymdNk) return tampilkanLaporanKasir(chatId, userId, ymdNk, undefined, 'nk');
  }

  // ★ PRIORITY 3.49: Laporan penjualan kasir KEFA via chat bebas (pola persis NK)
  // (mis. "laporan kefa kemarin", "laporan kasir kefa 24/09/2026", "omzet kefa hari ini")
  if (bisaAksesLaporan(userId)) {
    const ymdKefa = deteksiLaporanKasirKefa(text);
    if (ymdKefa) return tampilkanLaporanKasir(chatId, userId, ymdKefa, undefined, 'kefa');
  }
  
  // ★ PRIORITY 3.5: Laporan penjualan kasir CP via chat bebas
  // (mis. "laporan penjualan kemarin", "laporan kasir 24/09/2026", "omzet hari ini")
  if (bisaAksesLaporan(userId)) {
    const ymdLap = deteksiLaporanKasir(text);
    if (ymdLap) return tampilkanLaporanKasir(chatId, userId, ymdLap);
  }
  
    // ★ PRIORITY 4: Menu keyword detection (SUPER PRIORITAS!)
  
  // 4A. Exact/Partial match keyword
  const menuMatch = detectMenuKeyword(text);
  if (menuMatch) {
    if (menuMatch.adminOnly && !isAdmin(userId)) {
      return kirim(chatId, '🚫 Khusus admin.');
    }
    
    // High priority → langsung eksekusi
    if (menuMatch.priority === 'high') {
      log.info('MENU', `[HIGH] "${low}" → ${menuMatch.label}`);
      return executeMenuAction(chatId, userId, menuMatch.action);
    }
    
    // Medium priority → tanya konfirmasi
    if (menuMatch.priority === 'medium') {
      log.info('MENU', `[MEDIUM] "${low}" → konfirmasi ${menuMatch.label}`);
      
      updateSesi(userId, { 
        pendingMenuAction: menuMatch.action,
        pendingMenuLabel: menuMatch.label,
      });
      
      return kirim(chatId,
        `🤔 Maksudnya mau buka *${escapeMd(menuMatch.label)}* ya kak?`,
        { reply_markup: { inline_keyboard: [
          [
            { text: `✅ Ya, Buka ${menuMatch.label}`, callback_data: `gomenu:yes` },
            { text: '❌ Bukan', callback_data: 'gomenu:no' },
          ],
          [{ text: '📋 Menu Utama', callback_data: 'menu:main' }],
        ]}}
      );
    }
  }
  
  // 4B. Deteksi kalimat yang MINTA buka menu
  const sentenceMatch = detectMenuInSentence(text);
  if (sentenceMatch) {
    if (sentenceMatch.adminOnly && !isAdmin(userId)) {
      return kirim(chatId, '🚫 Khusus admin.');
    }
    log.info('MENU', `[SENTENCE] "${low}" → ${sentenceMatch.label}`);
    
    // Untuk via sentence, tanya konfirmasi
    updateSesi(userId, { 
      pendingMenuAction: sentenceMatch.action,
      pendingMenuLabel: sentenceMatch.label,
    });
    
    return kirim(chatId,
      `🤔 Kakak mau buka *${escapeMd(sentenceMatch.label)}* ya?`,
      { reply_markup: { inline_keyboard: [
        [
          { text: `✅ Ya, Buka`, callback_data: `gomenu:yes` },
          { text: '❌ Tidak', callback_data: 'gomenu:no' },
        ],
      ]}}
    );
  }
  
  // ★ PRIORITY 5: Sapaan
  const kataSapaan = isSapaan(low);
  if (kataSapaan) {
    await kirim(chatId, balasSapaan(userId, kataSapaan));
    await tunggu(600);
    return kirim(chatId, '📋 *Mau cari apa?*', { reply_markup: kbMainMenu(userId) });
  }
  
  // ★ PRIORITY 6: Terima Kasih
  if (isTerimakasih(low)) {
    return kirim(chatId, balasTerimakasih(userId));
  }
  
  // ★ PRIORITY 7: Cari barang EKSPLISIT (ada keyword "cari", "harga", dll)
  if (isCariBarangCommand(low)) {
    // Hapus keyword "cari/harga/stok" dari awal
    const keyword = text.replace(/^(cari|harga|stok|stock|cek|lihat|beli)\s+/i, '').trim();
    if (keyword.length >= 2) {
      return prosesCari(chatId, userId, keyword, null);
    }
    return kirim(chatId, '⚠️ Ketik nama barang setelah `cari`.\n\n*Contoh:* `cari dandang eagle 20`');
  }
  
  // ★ PRIORITY 8: Kode barang (NN00001, KS00456, dll) → langsung cari
  if (isKodeBarang(text)) {
    return prosesCari(chatId, userId, text, null);
  }
  
  
  // ★ PRIORITY 10: Teks pendek/tidak jelas → tampilkan menu
  if (text.length < 4) {
    return kirim(chatId,
      `🤔 Beta sonde mangarti "${escapeMd(text)}" e..\n\n` +
      `💡 *Co ketik:*\n` +
      `• \`stock opname\` - buka SO\n` +
      `• \`cari [nama barang]\` - cari\n` +
      `• \`info\` - info bot\n` +
      `• \`menu\` - menu utama\n\n` +
      `Atau pi pilih dari tombol di bawah ni e:`,
      { reply_markup: kbMainMenu(userId) }
    );
  }
  
    // ★ PRIORITY 11: Smart routing via prosesAI
  // prosesAI sudah include router pintar (cari barang vs ngobrol)
  return prosesAI(chatId, userId, text).catch(async (err) => {
    log.error('AI', err.message || String(err));
    return kirim(chatId, 'Maaf kak, lagi ada gangguan saat memproses. Coba kirim ulang ya.');
  });
});
// ════════════════════════════════════════════════════════════════
//   37. CALLBACK QUERY HANDLER (LENGKAP - Semua Callback + Barang Baru)
// ════════════════════════════════════════════════════════════════

bot.on('callback_query', async (query) => {
  const chatId = query.message?.chat?.id;
  const userId = query.from?.id;
  const data = query.data || '';
  const msgId = query.message?.message_id;
  if (!chatId || !userId) return;
  _callbackCount++;
  telegramLastCallbackAt = Date.now();
  try { botDb.recordCallback(query); } catch(e) {}
  try {
    const s0 = getSesi(userId);
    s0._chatId = chatId;
    s0._lastMessage = 'callback: ' + data;
    s0._lastIntent = data.slice(0, 200);
    botDb.saveSession(userId, chatId, s0, { last_message: s0._lastMessage, last_intent: s0._lastIntent, last_seen_at: Date.now() });
  } catch(e) {}
  
  bot.answerCallbackQuery(query.id).catch((e) => {
    // Query terlalu tua adalah efek putus jaringan; bukan error aplikasi.
    if (/query is too old|query ID is invalid/i.test(String(e.message))) return;
    log.warn('CALLBACK_ACK', e.message);
  });
  
  // ════════════ UPLOAD EXCEL HANDLER ════════════
  
  if (data.startsWith('upload_excel:')) {
    if (!isAdmin(userId) && !isStaff(userId)) return kirim(chatId, '🚫 Hanya Admin atau Staff yang diizinkan mengupdate file Excel harga toko.');
    const parts = data.split(':');
    const tokoKode = parts[1];
    const fileId = parts[2];
    
    try { await bot.deleteMessage(chatId, msgId); } catch(e) {}
    await prosesUpdateExcelToko(chatId, userId, tokoKode, fileId, `${tokoKode}.xlsx`);
    return;
  }

  // ════════════ LAPORAN PENJUALAN KASIR (iPos) ════════════
  
  if (data.startsWith('jualkasir:')) {
    const ymd = data.slice('jualkasir:'.length);
    if (!bisaAksesLaporan(userId)) return kirim(chatId, '🚫 Akses ditolak. Khusus staff laporan.');
    return tampilkanLaporanKasir(chatId, userId, ymd);
  }

  if (data.startsWith('jualkasirnk:')) {
    const ymd = data.slice('jualkasirnk:'.length);
    if (!bisaAksesLaporan(userId)) return kirim(chatId, '🚫 Akses ditolak. Khusus staff laporan.');
    return tampilkanLaporanKasir(chatId, userId, ymd, undefined, 'nk');
  }

  if (data.startsWith('jualkasirkefa:')) {
    const ymd = data.slice('jualkasirkefa:'.length);
    if (!bisaAksesLaporan(userId)) return kirim(chatId, '🚫 Akses ditolak. Khusus staff laporan.');
    return tampilkanLaporanKasir(chatId, userId, ymd, undefined, 'kefa');
  }

  // ════════════ ISIAN PARKIR LEWAT TOMBOL ════════════
  // Tanpa ini petugas harus mengetik `parkir batal` / `parkir 0 0`. Tombol
  // membuat pilihan tersering cukup sekali tekan dan tidak bisa salah format.
  // ymd & toko diambil dari callback_data, bukan dari sesi: tombol bisa ditekan
  // lama setelah pesan dikirim (mis. besoknya membuka ulang laporan), dan
  // sesi bisa sudah berganti. Tombol yang ditekan adalah sumber kebenaran.
  if (data.startsWith('parkir:')) {
    if (!bisaAksesLaporan(userId)) return kirim(chatId, '🚫 Akses ditolak. Khusus staff laporan.');
    const bagian = data.split(':');
    const aksi = bagian[1];
    const tokoParkir = bagian[2] === 'nk' || bagian[2] === 'kefa' ? bagian[2] : 'cp';
    const ymdParkir = bagian[3];
    // Isian sudah dipilih -> jangan biarkan bot menunggu isian manual lagi.
    updateSesi(userId, { pendingParkir: null });

    if (!ymdParkir || !/^\d{4}-\d{2}-\d{2}$/.test(ymdParkir)) {
      return kirim(chatId, '⚠️ Tombol parkir ini sudah kedaluwarsa. Buka ulang laporan penjualannya ya kak.',
        { reply_markup: kbMainMenu(userId) });
    }

    if (aksi === 'skip') {
      return tampilkanLaporanKasir(chatId, userId, ymdParkir, { skip: true }, tokoParkir);
    }
    if (aksi === 'nol') {
      return tampilkanLaporanKasir(chatId, userId, ymdParkir, { komputer: 0, luar: 0 }, tokoParkir);
    }
    return kirim(chatId, '⚠️ Pilihan parkir tidak dikenal. Buka ulang laporan penjualannya ya kak.',
      { reply_markup: kbMainMenu(userId) });
  }

  // ════════════ LAPORAN HOMMY & KIREI (per merek) ════════════
  
  if (data === 'hk:mulai' || data === 'menu:hk') {
    if (!bisaAksesLaporan(userId)) return kirim(chatId, '🚫 Akses ditolak. Khusus staff laporan.');
    try { await bot.deleteMessage(chatId, msgId); } catch(e) {}
    return mulaiLaporanMerek(chatId, userId);
  }
  
  if (data === 'hknk:mulai' || data === 'menu:hknk') {
    if (!bisaAksesLaporan(userId)) return kirim(chatId, '🚫 Akses ditolak. Khusus staff laporan.');
    try { await bot.deleteMessage(chatId, msgId); } catch(e) {}
    return mulaiLaporanMerek(chatId, userId, '', 'nk');
  }

  if (data === 'hkkefa:mulai' || data === 'menu:hkkefa') {
    if (!bisaAksesLaporan(userId)) return kirim(chatId, '🚫 Akses ditolak. Khusus staff laporan.');
    try { await bot.deleteMessage(chatId, msgId); } catch(e) {}
    return mulaiLaporanMerek(chatId, userId, '', 'kefa');
  }
  
  if (data === 'hk:ini' || data === 'hk:lalu') {
    if (!bisaAksesLaporan(userId)) return kirim(chatId, '🚫 Akses ditolak. Khusus staff laporan.');
    try { await bot.deleteMessage(chatId, msgId); } catch(e) {}
    // pakai waktu LOKAL mesin (WITA) — konsisten dengan ymdLokal
    const d = new Date();
    let y = d.getFullYear(), m = d.getMonth(); // m: 0-11
    if (data === 'hk:lalu') { m -= 1; if (m < 0) { m = 11; y -= 1; } }
    const pad = (n) => String(n).padStart(2, '0');
    const dari = `${y}-${pad(m + 1)}-01`;
    let sampai;
    if (data === 'hk:lalu') {
      const akhir = new Date(y, m + 1, 0); // hari terakhir bulan itu
      sampai = `${akhir.getFullYear()}-${pad(akhir.getMonth() + 1)}-${pad(akhir.getDate())}`;
    } else {
      sampai = ymdLokal(0);
    }
    return tampilkanLaporanMerek(chatId, userId, dari, sampai);
  }
  
  if (data === 'hknk:ini' || data === 'hknk:lalu') {
    if (!bisaAksesLaporan(userId)) return kirim(chatId, '🚫 Akses ditolak. Khusus staff laporan.');
    try { await bot.deleteMessage(chatId, msgId); } catch(e) {}
    // pakai waktu LOKAL mesin (WITA) — konsisten dengan ymdLokal
    const d = new Date();
    let y = d.getFullYear(), m = d.getMonth(); // m: 0-11
    if (data === 'hknk:lalu') { m -= 1; if (m < 0) { m = 11; y -= 1; } }
    const pad = (n) => String(n).padStart(2, '0');
    const dari = `${y}-${pad(m + 1)}-01`;
    let sampai;
    if (data === 'hknk:lalu') {
      const akhir = new Date(y, m + 1, 0); // hari terakhir bulan itu
      sampai = `${akhir.getFullYear()}-${pad(akhir.getMonth() + 1)}-${pad(akhir.getDate())}`;
    } else {
      sampai = ymdLokal(0);
    }
    return tampilkanLaporanMerek(chatId, userId, dari, sampai, 'nk');
  }

  if (data === 'hkkefa:ini' || data === 'hkkefa:lalu') {
    if (!bisaAksesLaporan(userId)) return kirim(chatId, '🚫 Akses ditolak. Khusus staff laporan.');
    try { await bot.deleteMessage(chatId, msgId); } catch(e) {}
    const d = new Date();
    let y = d.getFullYear(), m = d.getMonth();
    if (data === 'hkkefa:lalu') { m -= 1; if (m < 0) { m = 11; y -= 1; } }
    const pad = (n) => String(n).padStart(2, '0');
    const dari = `${y}-${pad(m + 1)}-01`;
    let sampai;
    if (data === 'hkkefa:lalu') {
      const akhir = new Date(y, m + 1, 0);
      sampai = `${akhir.getFullYear()}-${pad(akhir.getMonth() + 1)}-${pad(akhir.getDate())}`;
    } else {
      sampai = ymdLokal(0);
    }
    return tampilkanLaporanMerek(chatId, userId, dari, sampai, 'kefa');
  }

  // ════════════ LAPORAN MARKETPLACE (otomatis dari iPos) ════════════

  if (data === 'mp:ini' || data === 'mp:lalu') {
    if (!bisaAksesLaporan(userId)) return kirim(chatId, '🚫 Akses ditolak. Khusus staff laporan.');
    const ymd = ymdLokal(data === 'mp:lalu' ? -1 : 0);
    return tampilkanLaporanMarketplace(chatId, userId, ymd, ymd);
  }

  if (data === 'mpnk:ini' || data === 'mpnk:lalu') {
    if (!bisaAksesLaporan(userId)) return kirim(chatId, '🚫 Akses ditolak. Khusus staff laporan.');
    const ymd = ymdLokal(data === 'mpnk:lalu' ? -1 : 0);
    return tampilkanLaporanMarketplace(chatId, userId, ymd, ymd, 'nk');
  }

  if (data === 'mpkefa:ini' || data === 'mpkefa:lalu') {
    if (!bisaAksesLaporan(userId)) return kirim(chatId, '🚫 Akses ditolak. Khusus staff laporan.');
    const ymd = ymdLokal(data === 'mpkefa:lalu' ? -1 : 0);
    return tampilkanLaporanMarketplace(chatId, userId, ymd, ymd, 'kefa');
  }

  if (data === 'mp:tanggal') {
    if (!bisaAksesLaporan(userId)) return kirim(chatId, '🚫 Akses ditolak. Khusus staff laporan.');
    updateSesi(userId, { pendingMP: { step: 'tanggal', toko: 'cp' }, pendingHK: null, pendingParkir: null, menu: null });
    try { await bot.deleteMessage(chatId, msgId); } catch(e) {}
    return kirim(chatId, PROMPT_MP_TANGGAL(), { parse_mode: 'Markdown', reply_markup: kbLaporanMarketplace() });
  }

  if (data === 'mpnk:tanggal') {
    if (!bisaAksesLaporan(userId)) return kirim(chatId, '🚫 Akses ditolak. Khusus staff laporan.');
    updateSesi(userId, { pendingMP: { step: 'tanggal', toko: 'nk' }, pendingHK: null, pendingParkir: null, menu: null });
    try { await bot.deleteMessage(chatId, msgId); } catch(e) {}
    return kirim(chatId, PROMPT_MP_TANGGAL('', 'nk'), { parse_mode: 'Markdown', reply_markup: kbLaporanMarketplace('nk') });
  }

  if (data === 'mpkefa:tanggal') {
    if (!bisaAksesLaporan(userId)) return kirim(chatId, '🚫 Akses ditolak. Khusus staff laporan.');
    updateSesi(userId, { pendingMP: { step: 'tanggal', toko: 'kefa' }, pendingHK: null, pendingParkir: null, menu: null });
    try { await bot.deleteMessage(chatId, msgId); } catch(e) {}
    return kirim(chatId, PROMPT_MP_TANGGAL('', 'kefa'), { parse_mode: 'Markdown', reply_markup: kbLaporanMarketplace('kefa') });
  }

  // ════════════ PAGINATION CARI BARANG ════════════
  
  if (data.startsWith('caripage:')) {
    const page = parseInt(data.replace('caripage:', ''));
    const session = getSesi(userId);
    if (!session.lastSearch || !session.lastSearch.keyword) {
      await kirim(chatId, '⚠️ Session pencarian expired. Silakan cari lagi.', {
        reply_markup: { inline_keyboard: [[{ text: '🔄 Cari Lagi', callback_data: 'menu:4' }]] }
      });
      return;
    }
    try { await bot.deleteMessage(chatId, msgId); } catch(e) {}
    const ls = session.lastSearch;
    await prosesCari(chatId, userId, ls.keyword, ls.tokoFilter, page);
    return;
  }
  
  if (data === 'caripageinfo') {
    try {
      await bot.answerCallbackQuery(query.id, { text: '📄 Info halaman', show_alert: false });
    } catch(e) {}
    return;
  }
  
  // ════════════ KONFIRMASI AI ROUTER ════════════
  
  if (data.startsWith('airouter:cari:')) {
    const textB64 = data.replace('airouter:cari:', '');
    let originalText = '';
    try { originalText = Buffer.from(textB64, 'base64').toString('utf8'); } catch(e) {}
    if (!originalText) {
      const session = getSesi(userId);
      originalText = session.aiPendingQuery || '';
    }
    if (!originalText) return kirim(chatId, '⚠️ Query hilang.');
    updateSesi(userId, { aiPendingQuery: null });
    await prosesCari(chatId, userId, originalText, null);
    return;
  }
  
  if (data === 'airouter:batal') {
    updateSesi(userId, { aiPendingQuery: null });
    try { await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: msgId }); } catch(e) {}
    await kirim(chatId, `Oke kak 😊 Mau apa nih?`);
    return;
  }
  
  // ════════════ KONFIRMASI MENU NAVIGATION ════════════
  
  if (data === 'gomenu:yes') {
    const session = getSesi(userId);
    const action = session.pendingMenuAction;
    if (!action) return kirim(chatId, '⚠️ Aksi hilang.', { reply_markup: kbMainMenu(userId) });
    updateSesi(userId, { pendingMenuAction: null, pendingMenuLabel: null });
    try { await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: msgId }); } catch(e) {}
    await executeMenuAction(chatId, userId, action);
    return;
  }
  
  if (data === 'gomenu:no') {
    updateSesi(userId, { pendingMenuAction: null, pendingMenuLabel: null });
    try { await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: msgId }); } catch(e) {}
    await kirim(chatId, `Oke kak 😊`);
    return;
  }
  
  // ════════════ KONFIRMASI CARI BARANG ════════════
  
  if (data.startsWith('konfirm:cari:')) {
    const textB64 = data.replace('konfirm:cari:', '');
    let originalText = '';
    try { originalText = Buffer.from(textB64, 'base64').toString('utf8'); } catch(e) {}
    if (!originalText) {
      const session = getSesi(userId);
      originalText = session.pendingKonfirmasi?.text || '';
    }
    if (!originalText) return kirim(chatId, '⚠️ Teks hilang.');
    updateSesi(userId, { pendingKonfirmasi: null });
    await prosesCari(chatId, userId, originalText, null);
    return;
  }
  
  if (data === 'konfirm:batal') {
    updateSesi(userId, { pendingKonfirmasi: null });
    try { await bot.editMessageText('👌 Dibatalkan.', { chat_id: chatId, message_id: msgId, reply_markup: kbMainMenu(userId) }); }
    catch(e) { await kirim(chatId, '👌 OK.', { reply_markup: kbMainMenu(userId) }); }
    return;
  }
  
  // ════════════ MENU NAVIGATION ════════════
  
  if (data === 'menu:main') {
    resetSesi(userId);
    const userName = getNama(userId) || query.from.first_name || 'Kakak';
    try {
      await bot.editMessageText(buildWelcome(userId, userName), {
        chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: kbMainMenu(userId)
      });
    } catch(e) {
      await kirim(chatId, buildWelcome(userId, userName), { reply_markup: kbMainMenu(userId) });
    }
    return;
  }
  
  if (data === 'menu:1' || data === 'menu:2' || data === 'menu:5' || data === 'menu:6') {
    const menuType = parseInt(data.split(':')[1]);
    if (menuType !== 4 && !bisaAksesLaporan(userId)) return kirim(chatId, '🚫 Akses ditolak.');
    const labels = { 1: 'Laporan Penjualan', 2: 'Laporan Harga', 5: 'Stock Opname', 6: 'Berita Acara' };
    try {
      await bot.editMessageText(`🏦 *Pilih Toko - ${labels[menuType]}*\n${GARIS_TEBAL}`, {
        chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: kbPilihToko(menuType, menuType === 6)
      });
    } catch(e) {
      await kirim(chatId, `🏦 *Pilih Toko - ${labels[menuType]}*`, { reply_markup: kbPilihToko(menuType, menuType === 6) });
    }
    return;
  }
  
  if (data === 'menu:3') {
    if (!bisaAksesLaporan(userId)) return kirim(chatId, '🚫 Akses ditolak. Khusus staff laporan.');
    try { await bot.deleteMessage(chatId, msgId); } catch(e) {}
    return mulaiLaporanMarketplace(chatId, userId);
  }
  
  if (data === 'menu:4') {
    try {
      await bot.editMessageText('🔍 *Cari Barang*\n\nKetik nama barang atau kode.\n\n*Contoh:*\n• `dandang eagle 20`\n• `harga panci di cp`\n• `grosir kompor`', {
        chat_id: chatId, message_id: msgId, parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: [[{ text: '🔙 Menu Utama', callback_data: 'menu:main' }]]}
      });
    } catch(e) {}
    return;
  }
  
  if (data === 'menu:ai') {
    const nama = getNama(userId) || 'kak';
    try {
      await bot.editMessageText(`🤖 *Halo ${escapeMd(nama)}!* 😊\n\nKetik pertanyaan apa saja!\n\n_/resetchat untuk reset memori_`, {
        chat_id: chatId, message_id: msgId, parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: [[{ text: '🔙 Menu Utama', callback_data: 'menu:main' }]]}
      });
    } catch(e) {}
    return;
  }
  
  if (data === 'menu:7') {
    if (!bisaAksesLaporan(userId)) return kirim(chatId, '🚫 Akses ditolak.');
    try {
      await bot.editMessageText(`🏠 *INPUT BARANG HOMEBASE*\n${GARIS_TEBAL}\n\nPilih toko:`, {
        chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: kbPilihToko(7)
      });
    } catch(e) {
      await kirim(chatId, '🏠 *INPUT HOMEBASE*\nPilih toko:', { reply_markup: kbPilihToko(7) });
    }
    return;
  }
  
  if (data === 'menu:9' && isAdmin(userId)) {
    try {
      await bot.editMessageText('👑 *MENU ADMIN*', { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: kbAdminMenu() });
    } catch(e) {
      await kirim(chatId, '👑 *MENU ADMIN*', { reply_markup: kbAdminMenu() });
    }
    return;
  }
  
  if (data === 'menu:info') {
    const uptime = Math.floor(process.uptime());
    await kirim(chatId,
      `ℹ️ *INFO BOT*\n${GARIS_TEBAL}\n🤖 ${CONFIG.appName}\n📦 ${DATA_BARANG.length} barang\n👥 ${MEMBERS.length} members\n⏱️ Uptime: ${Math.floor(uptime/3600)}j ${Math.floor((uptime%3600)/60)}m\n\n*Your Info:*\n🆔 \`${userId}\`\n📛 ${getUserRole(userId)}`
    );
    return;
  }
  
  if (data === 'menu:help') {
    try {
      await bot.editMessageText(
        '❓ *PANDUAN*\n' + GARIS_TEBAL + '\n\n' +
        '💬 *Cara cepat:*\n' +
        '• `stock opname` - buka SO\n' +
        '• `cari barang` - cari\n' +
        '• `laporan harga` - lap harga\n' +
        '• `laporan nk penjualan 24/09` - penjualan kasir NK\n' +
        '• `laporan kefa penjualan 24/09` - penjualan kasir KEFA\n' +
        '• `laporan homy nk 1-20 september 2026` - HOMMY & KIREI NK\n' +
        '• `laporan homy kefa 1-20 september 2026` - HOMMY & KIREI KEFA\n' +
        '• `laporan marketplace nk 25/09` - lap mp NK\n' +
        '• `laporan marketplace kefa 25/09` - lap mp KEFA\n' +
        '• `marketplace` - lap mp\n' +
        '• `berita acara` - BA\n' +
        '• `homebase` - input nota\n' +
        '• `info` - info bot\n' +
        '• `menu utama` - balik menu\n\n' +
        '*Kode Toko:* NK, TDM, Oesapa, Kefa, CP',
        {
          chat_id: chatId, message_id: msgId, parse_mode: 'Markdown',
          reply_markup: { inline_keyboard: [[{ text: '🔙 Menu Utama', callback_data: 'menu:main' }]]}
        }
      );
    } catch(e) {}
    return;
  }
  
  if (data === 'menu:10') {
    if (!bisaAksesLaporan(userId)) return kirim(chatId, '🚫 Akses ditolak.');
    resetSesi(userId);
    updateSesi(userId, { mode: 'nota' });
    kirim(chatId,
      '📸 *SIMPAN NOTA*\n' + GARIS_TEBAL + '\n\nKirim *FOTO nota/faktur* ke bot.\n\nBot akan:\n1️⃣ Baca kode & nomor nota\n2️⃣ Baca tanggal, bulan, tahun\n3️⃣ Simpan ke folder bulan yang sesuai\n4️⃣ Nama file: `ELT 000001-010926.jpg`\n\nJika scan gagal, ketik manual:\n`ELT 000162 12 september 2026`\n\nKetik *batal* untuk keluar.',
      { reply_markup: { inline_keyboard: [[{ text: '🔙 Menu Utama', callback_data: 'menu:main' }]] } }
    );
    return;
  }
  
  // ════════════ HOMEBASE ACTIONS ════════════
  
  if (data === 'homebase:selesai') {
    const session = getSesi(userId);
    await handleHomebaseMode(chatId, userId, 'selesai', null, session);
    return;
  }
  
  if (data === 'homebase:review') {
    const session = getSesi(userId);
    await handleHomebaseMode(chatId, userId, 'review', null, session);
    return;
  }
  
  if (data === 'homebase:reset') {
    updateSesi(userId, { homebaseItems: [] });
    await kirim(chatId, '🗑️ Data direset.', {
      reply_markup: { inline_keyboard: [[{ text: '🔙 Menu Utama', callback_data: 'menu:main' }]] }
    });
    return;
  }
  
  // ════════════ PILIH TOKO ════════════
  
  if (data.startsWith('toko:')) {
    const [, menuType, tokoKode] = data.split(':');
    const toko = TOKO_LIST.find(t => t.kode === tokoKode);
    if (!toko) return;
    
    if (menuType === '4') {
      kirim(chatId, `🔍 Ketik nama barang untuk dicari di *${toko.nama}*`);
      return;
    }
    
    if (menuType === '5') {
      const shared = getSOShared(toko.kode);
      const usersAktif = getAllUsersAktif(toko.kode);
      const allRacks = getAllRacks(toko.kode);
      const totalUsersAktif = Object.keys(usersAktif).length;
      const totalRacks = Object.keys(allRacks).length;
      
      updateSesi(userId, {
        mode: 'stockopname', tokoKode: toko.kode,
        soInfo: { petugas: [], rakHistory: [], rakAktif: null, jamMulaiAktif: null },
        soData: { fisik: {}, gudang: {} }, pendingBarangKode: null,
      });
      
      if (totalUsersAktif > 0 || totalRacks > 0) {
        let m = `📊 *STOCK OPNAME*\n🏦 ${toko.nama}\n📅 ${formatTanggalDariMs(shared.sesiMulai)} – ${formatTanggalDariMs(shared.sesiBerakhir)}\n${GARIS_TEBAL}\n\n`;
        m += `📌 *SUDAH ADA SO BERJALAN!*\n`;
        // Sisa waktu sesi: SO berlaku 1 minggu penuh, jadi petugas perlu tahu
        // sampai kapan datanya masih bisa dilanjutkan.
        {
          const sisaMs = Number(shared.sesiBerakhir) - Date.now();
          const sisaHari = Math.floor(sisaMs / (24 * 60 * 60 * 1000));
          const sisaJam = Math.floor((sisaMs % (24 * 60 * 60 * 1000)) / (60 * 60 * 1000));
          const hariKe = Math.floor((Date.now() - Number(shared.sesiMulai)) / (24 * 60 * 60 * 1000)) + 1;
          m += `⏳ Hari ke-${hariKe} dari 7 — sisa ${sisaHari} hari ${sisaJam} jam\n\n`;
        }
        
        if (totalUsersAktif > 0) {
          m += `👥 *PETUGAS AKTIF (${totalUsersAktif}):*\n${GARIS_TIPIS}\n`;
          Object.entries(usersAktif).forEach(([uid, info], i) => {
            const lastMin = Math.floor((Date.now() - info.lastActive) / 60000);
            const st = lastMin < 5 ? '🟢' : lastMin < 15 ? '🟡' : '🔴';
            m += `${i+1}. ${st} *${info.nama}* di *${info.rakAktif}*\n   ⏰ Mulai: ${info.jamMulai} | ${lastMin < 1 ? 'baru saja' : lastMin + 'm lalu'}\n\n`;
          });
        }
        
        if (totalRacks > 0) {
          m += `📦 *RAK YANG SUDAH ADA (${totalRacks}):*\n${GARIS_TIPIS}\n`;
          Object.entries(allRacks).forEach(([rakName, rackData], i) => {
            const itemCount = Object.keys(rackData.items || {}).length;
            const pegangRak = Object.values(usersAktif).find(u => u.rakAktif === rakName);
            m += `${i+1}. *${rakName}* (${itemCount} barang) ${pegangRak ? `🟢 ${pegangRak.nama}` : '⚪ Kosong'}\n`;
          });
          m += '\n';
        }
        
        m += `${GARIS_TEBAL}\n💬 *Apa yang ingin Anda lakukan?*`;
        
        const buttons = [
          [{ text: '➕ Bergabung (Daftar Petugas Baru)', callback_data: `so:join` }],
        ];
        if (totalRacks > 0) buttons.push([{ text: '✏️ Edit Rak Yang Sudah Ada', callback_data: 'so:editrakawal' }]);
        buttons.push([{ text: '🆕 Mulai SO BARU (Reset Data)', callback_data: 'so:reset_confirm' }]);
        buttons.push([{ text: '🔙 Menu Utama', callback_data: 'menu:main' }]);
        
        try { await bot.editMessageText(m, { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: { inline_keyboard: buttons } }); }
        catch(e) { await kirim(chatId, m, { reply_markup: { inline_keyboard: buttons } }); }
        return;
      }
      
      updateSesi(userId, { soSetupStep: 'petugas' });
      try {
        await bot.editMessageText(`📦 *STOCK OPNAME*\n🏦 ${toko.nama}\n📅 ${formatTanggalDariMs(Date.now())} – ${formatTanggalDariMs(Date.now() + SEMINGGU_MS)}\n${GARIS_TEBAL}\n\n✨ *SO BARU*\n\n👥 *STEP 1/3: Nama Petugas*\n\nKetik nama petugas.\nJika lebih dari 1, pisah koma.\n\n*Contoh:* \`Budi\` atau \`Budi, Sari\`\n\nKetik *batal* untuk keluar.`, { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: KB_KEMBALI_SO });
      } catch(e) {
        await kirim(chatId, `📦 *SO - ${toko.nama}*\n\n👥 *STEP 1/3: Nama Petugas*\nKetik nama petugas.`, { reply_markup: KB_KEMBALI_SO });
      }
      return;
    }
    
    if (menuType === '6') {
      const nomorBA = generateNomorBA(toko.kode);
      const baData = { nomorBA, penambahanKasir: [], penyesuaianTambah: [], penyesuaianKurang: [], salahKetikRetur: [], barangMasuk: [], dicoretGudang: [] };
      updateSesi(userId, { mode: 'beritaacara', tokoKode: toko.kode, baData, baSection: null });
      try {
        await bot.editMessageText(`📋 *BERITA ACARA*\n🏦 ${toko.nama}\n📅 ${getTanggalIndonesia()}\n🆔 *${nomorBA}*\n${GARIS_TEBAL}`, { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: kbBaSection(baData) });
      } catch(e) {
        await kirim(chatId, `📋 *BA*\n🏦 ${toko.nama}\n🆔 ${nomorBA}`, { reply_markup: kbBaSection(baData) });
      }
      return;
    }
    
    if (menuType === '7') {
      updateSesi(userId, { mode: 'homebase', homebaseToko: toko.kode, homebaseItems: [] });
      // Aturan khusus NK: ambil kolom A saja, bandingkan vs HPP iPos NK
      const introNk = toko.kode === 'nk'
        ? `🏠 *INPUT HARGA A - NASIONAL KITCHEN*\n🏦 ${toko.nama}\n📅 ${getTanggalIndonesia()}\n${GARIS_TEBAL}\n\n📸 *Kirim FOTO nota supplier*\n\n*Aturan NK:*\n1. Bot ambil kolom *A* saja dari nota\n2. HPP / kolom B / C / D di nota TIDAK diambil\n3. Harga A dikonversi ke per PCS (kalau satuan dz/lsn/dst)\n4. Dibandingkan dengan *HPP iPos Nasional Kitchen*\n5. Semua baris wajib terbaca (mis. 42 baris = 42 hasil) - kalau ada yang tidak terbaca, bot laporkan\n\nKetik *selesai* untuk laporan + Excel, *review* untuk cek, *batal* untuk keluar.`
        : `🏠 *INPUT BARANG HOMEBASE*\n🏦 ${toko.nama}\n📅 ${getTanggalIndonesia()}\n${GARIS_TEBAL}\n\n📸 *Kirim FOTO nota supplier*\n\nBot akan:\n1. Scan nama, HPP, Harga B & D\n2. Cocokkan dengan database\n3. Bandingkan harga\n4. Export Excel\n\nKetik *batal* untuk keluar.`;
      try {
        await bot.editMessageText(introNk,
          { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown' }
        );
      } catch(e) {
        await kirim(chatId, toko.kode === 'nk' ? `🏠 *HOMEBASE NK - ${toko.nama}*\n\n📸 Kirim foto nota.` : `🏠 *HOMEBASE - ${toko.nama}*\n\n📸 Kirim foto nota.`);
      }
      return;
    }
    
    try { await bot.editMessageText(`🏦 *${toko.nama}*\n📅 Pilih hari:`, { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: kbPilihHari(menuType, tokoKode) }); } catch(e) {}
    return;
  }
  
  // ════════════ PILIH HARI ════════════
  
  if (data.startsWith('hari:')) {
    const [, menuType, tokoKode, kemarinFlag] = data.split(':');
    const kemarin = kemarinFlag === '1';
    const toko = TOKO_LIST.find(t => t.kode === tokoKode);
    
    if (menuType === '1') {
      updateSesi(userId, { menu: 1, toko: tokoKode, kemarin, scanActive: true, scanData: {}, scanStepIdx: 0 });
      const steps = SCAN_STEPS[tokoKode];
      const si = steps[0];
      try {
        await bot.editMessageText(`📸 *SCAN LAPORAN*\n🏦 ${toko.nama}\n📅 ${getTanggal(kemarin)}\n${GARIS_TEBAL}\n\n📊 Step 1/${steps.length}\n💵 *${si.label}*\n\n📸 Kirim FOTO atau ketik angka manual`, { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown' });
      } catch(e) {}
      return;
    }
    
    if (menuType === '2') {
      updateSesi(userId, { menu: 2, toko: tokoKode, kemarin, hargaPilihMode: true, hargaData: { baru: [], naik: [], turun: [] } });
      try {
        await bot.editMessageText(`📸 *WIZARD LAPORAN HARGA*\n🏦 ${toko?.nama || NAMA_TOKO[tokoKode]}\n📅 ${getTanggal(kemarin)}\n${GARIS_TEBAL}\n\n📋 *Pilih mode:*`, {
          chat_id: chatId, message_id: msgId, parse_mode: 'Markdown',
          reply_markup: { inline_keyboard: [
            [{ text: '1️⃣ Gabung (1 foto semua)', callback_data: 'hargamode:gabung' }],
            [{ text: '2️⃣ Per Kategori (3 step)', callback_data: 'hargamode:perkat' }],
            [{ text: '🔙 Batal', callback_data: 'menu:main' }],
          ]}
        });
      } catch(e) {}
      return;
    }
    
    if (menuType === '3') {
      // laporan marketplace otomatis dari iPos (hari ini / kemarin)
      const ymd = ymdLokal(kemarin ? -1 : 0);
      return tampilkanLaporanMarketplace(chatId, userId, ymd, ymd);
    }
  }
  
  // ════════════ HARGA MODE ════════════
  
  if (data === 'hargamode:gabung') {
    updateSesi(userId, { hargaPilihMode: false, hargaActive: true, hargaMode: 'GABUNG' });
    kirim(chatId, '✅ *Mode: GABUNG*\n\n📸 Kirim 1 foto berisi semua kategori.', { reply_markup: { inline_keyboard: [[{ text: '🔙 Batal', callback_data: 'menu:main' }]] } });
    return;
  }
  
  if (data === 'hargamode:perkat') {
    updateSesi(userId, { hargaPilihMode: false, hargaActive: true, hargaMode: 'PERKATEGORI', hargaStepIdx: 0 });
    const session = getSesi(userId);
    await kirimMintaFotoHarga(chatId, 0, NAMA_TOKO[session.toko], session.hargaData || { baru: [], naik: [], turun: [] });
    return;
  }
  
  if (data === 'harga:lanjut' || data === 'harga:selesai') {
    const session = getSesi(userId);
    await handleHargaMode(chatId, userId, data.split(':')[1], null, session);
    return;
  }
  
  if (data === 'harga:samekat') {
    const session = getSesi(userId);
    if (!session.hargaActive) return kirim(chatId, '⚠️ Session expired.', { reply_markup: kbMainMenu(userId) });
    const KATEGORI = ['baru', 'naik', 'turun'];
    const NAMA_KAT = { baru: 'BARANG BARU', naik: 'BARANG NAIK HARGA', turun: 'BARANG TURUN HARGA' };
    const currentKat = KATEGORI[session.hargaStepIdx || 0];
    const namaToko = NAMA_TOKO[session.toko] || 'Toko';
    await kirim(chatId, `📸 *Kirim foto lagi:*\n🏪 ${namaToko}\n📋 ${NAMA_KAT[currentKat]}`, { reply_markup: { inline_keyboard: [[{ text: '⏭️ Lanjut Kategori', callback_data: 'harga:lanjut' }, { text: '✅ Selesai', callback_data: 'harga:selesai' }]] } });
    return;
  }
  
  // ════════════ DETAIL BARANG ════════════
  
  if (data.startsWith('detail:')) {
    const [, kode, tokoKode] = data.split(':');
    let item = DATA_BARANG.find(d => d.kode === kode);
    if (!item) return;
    if (tokoKode === 'all') await Promise.all(['cp', 'nk', 'kefa'].map((tk) => segarkanItemRealtime(tk, kode)));
    else if (tokoKode === 'kefa' || tokoKode === 'nk' || tokoKode === 'cp') await segarkanItemRealtime(tokoKode, kode);
    item = DATA_BARANG.find(d => d.kode === kode) || item;
    const buttons = [];
    TOKO_LIST.forEach(t => { if (t.kode !== tokoKode) buttons.push([{ text: `${t.icon} Lihat di ${t.nama}`, callback_data: `detail:${kode}:${t.kode}` }]); });
    buttons.push([{ text: '🌐 Semua Toko', callback_data: `detail:${kode}:all` }]);
    const session = getSesi(userId);
    if (session.lastSearch) buttons.push([{ text: '🔙 Kembali ke Hasil', callback_data: `caripage:${session.lastSearch.currentPage || 0}` }]);
    buttons.push([{ text: '📋 Menu Utama', callback_data: 'menu:main' }]);
    try {
      await bot.editMessageText(buildDetailBarang(item, tokoKode, 'semua'), { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: { inline_keyboard: buttons } });
    } catch(e) {
      await kirim(chatId, buildDetailBarang(item, tokoKode, 'semua'), { reply_markup: { inline_keyboard: buttons } });
    }
    return;
  }
  
  // ════════════ STOCK OPNAME: BASIC ACTIONS ════════════
  
  if (data.startsWith('so:pick:')) {
    const kode = data.replace('so:pick:', '');
    const item = DATA_BARANG.find(d => d.kode === kode);
    if (!item) return;
    const session = getSesi(userId);
    updateSesi(userId, { pendingBarangKode: kode });
    kirim(chatId, await tampilkanBarangPilihanLive(item, session.tokoKode, userId, session.soInfo?.rakAktif, session.soInfo?.petugas?.[0] || getNama(userId)), { reply_markup: KB_KEMBALI_SO });
    return;
  }
  
  if (data === 'so:review') { const session = getSesi(userId); await handleStockOpnameMode(chatId, userId, 'review', session); return; }
  if (data === 'so:selesai') { const session = getSesi(userId); await handleStockOpnameMode(chatId, userId, 'selesai', session); return; }
  if (data === 'so:userlain') { const session = getSesi(userId); await handleStockOpnameMode(chatId, userId, 'userlain', session); return; }
  if (data === 'so:pindahrak') { const session = getSesi(userId); await handleStockOpnameMode(chatId, userId, 'pindahrak', session); return; }
  if (data === 'so:editrak') { const session = getSesi(userId); await handleStockOpnameMode(chatId, userId, 'editrak', session); return; }
  
  // ════════════ STOCK OPNAME: TAMBAH BARANG BARU ════════════
  
  if (data === 'so:tambahbaru') {
    const session = getSesi(userId);
    await handleStockOpnameMode(chatId, userId, 'tambahbaru', session);
    return;
  }
  
  if (data === 'so:konfirmtambahbaru') {
    const session = getSesi(userId);
    const namaBarang = session.soBaruNama;
    if (!namaBarang) {
      await kirim(chatId, '⚠️ Data hilang, coba lagi.', { reply_markup: kbSOAktif() });
      return;
    }
    updateSesi(userId, { soTambahBaruStep: 'qty' });
    await kirim(chatId,
      `✅ *Nama: ${escapeMd(namaBarang)}*\n${GARIS_TIPIS}\n\n` +
      `📝 *STEP 2/3: Jumlah Barang*\n\nKetik:\n• \`TOKO 15\`\n• \`GUDANG 20\`\n\n📍 Rak: ${session.soInfo?.rakAktif || '-'}`,
      { reply_markup: KB_KEMBALI_SO }
    );
    return;
  }
  
  if (data === 'so:skipfoto') {
    const session = getSesi(userId);
    updateSesi(userId, { soTambahBaruStep: null, soBaruNama: null, soBaruKode: null });
    const totalBaru = getBarangBaruSO(session.tokoKode).length;
    await kirim(chatId,
      `✅ *Barang baru ditambahkan (tanpa foto)*\n\n📦 Total barang baru: *${totalBaru}*\n\n💬 Lanjutkan input barang:`,
      { reply_markup: kbSOAktif() }
    );
    return;
  }
  
  // ════════════ STOCK OPNAME: JOIN / RESET ════════════
  
  if (data === 'so:join') {
    const session = getSesi(userId);
    if (!session.tokoKode) return;
    updateSesi(userId, { soSetupStep: 'petugas' });
    const usersAktif = getAllUsersAktif(session.tokoKode);
    const daftarPetugas = getDaftarPetugasSO(session.tokoKode);
    let m = `➕ *BERGABUNG KE SO*\n🏦 ${NAMA_TOKO[session.tokoKode]}\n${GARIS_TEBAL}\n\n👥 *Petugas sudah ada:*\n`;
    if (daftarPetugas.length === 0) {
      m += `   _(belum ada petugas tercatat)_\n`;
    } else {
      daftarPetugas.forEach((p, i) => {
        const status = p.online ? '🟢 online' : '⚪ offline';
        const rak = p.online && p.rakAktif ? ` — ${escapeMd(p.rakAktif)}` : '';
        m += `   ${i+1}. ${escapeMd(p.nama)} (${status})${rak}\n`;
      });
    }
    // Tombol pilih langsung: petugas tidak perlu mengetik manual lagi.
    // callback_data memakai NAMA (bukan indeks) supaya tidak salah orang bila
    // daftar berubah di antara pesan dikirim dan tombol ditekan. Telegram
    // membatasi callback_data 64 byte, jadi nama yang kepanjangan jatuh ke
    // indeks — masih aman karena daftar saat itu juga yang dipakai.
    const buttons = [];
    daftarPetugas.slice(0, 20).forEach((p, i) => {
      const tanda = p.online ? '🟢' : '⚪';
      const pakaiNama = `so:joinnama:${encodeURIComponent(p.nama)}`;
      const cb = Buffer.byteLength(pakaiNama, 'utf8') <= 64 ? pakaiNama : `so:joinnamaindex:${i}`;
      buttons.push([{ text: `${tanda} ${i+1}. ${p.nama}`, callback_data: cb }]);
    });
    buttons.push([{ text: '⌨️ Ketik Nama Manual', callback_data: 'so:joinmanual' }]);
    buttons.push([{ text: '🔙 Kembali', callback_data: 'so:kembali' }]);
    m += `\n${GARIS_TIPIS}\n\n👤 *Siapa nama Anda?*\n\n`;
    if (daftarPetugas.length > 0) {
      m += `👉 *Pilih dari tombol di bawah* — atau ketik manual.\n`;
    }
    m += `\n*Contoh manual:* \`Joko\` atau \`Joko, Andi\`\n\nKetik *batal* untuk keluar.`;
    await kirim(chatId, m, { reply_markup: { inline_keyboard: buttons } });
    return;
  }

  // Petugas memilih namanya dari daftar (tanpa mengetik).
  if (data.startsWith('so:joinnama:') || data.startsWith('so:joinnamaindex:')) {
    const session = getSesi(userId);
    if (!session.tokoKode) return;
    const daftarPetugas = getDaftarPetugasSO(session.tokoKode);
    // Dua bentuk callback: berisi NAMA (diutamakan) atau indeks (cadangan bila
    // nama terlalu panjang untuk batas 64 byte callback_data Telegram).
    let namaPilihan = '';
    if (data.startsWith('so:joinnamaindex:')) {
      const idx = parseInt(data.slice('so:joinnamaindex:'.length), 10);
      const p = Number.isInteger(idx) ? daftarPetugas[idx] : null;
      namaPilihan = p ? p.nama : '';
    } else {
      const mentah = data.slice('so:joinnama:'.length);
      try { namaPilihan = decodeURIComponent(mentah); } catch (e) { namaPilihan = mentah; }
    }
    // Cocokkan lewat kunciPetugas ke daftar terkini, supaya ejaannya konsisten.
    const pilihan = daftarPetugas.find((p) => kunciPetugas(p.nama) === kunciPetugas(namaPilihan));
    const namaFinal = pilihan ? pilihan.nama : samakanNamaPetugas(namaPilihan, daftarPetugas);
    if (!namaFinal) {
      return kirim(chatId, '⚠️ Petugas tidak ditemukan. Coba pilih lagi.', { reply_markup: KB_KEMBALI_SO });
    }
    const soInfo = session.soInfo || { petugas: [], rakHistory: [], rakAktif: null, jamMulaiAktif: null };
    soInfo.petugas = [namaFinal];
    updateSesi(userId, { soInfo, soSetupStep: 'rak' });
    const existingRacks = Object.keys(getAllRacks(session.tokoKode));
    let rakMsg = `✅ *Petugas:* ${escapeMd(namaFinal)}\n${GARIS_TIPIS}\n\n📦 *STEP 2/3: Pilih/Buat Rak*\n\n`;
    const buttons = [];
    if (existingRacks.length > 0) {
      rakMsg += `📚 *Rak yang sudah ada:*\n`;
      existingRacks.forEach((rak, i) => {
        const items = Object.keys(getBarangDiRak(session.tokoKode, rak)).length;
        rakMsg += `${i+1}. ${escapeMd(rak)} (${items} barang)\n`;
        buttons.push([{ text: `📦 ${rak} (${items} barang)`, callback_data: `so:pilihrak:${rak}` }]);
      });
      buttons.push([{ text: '🆕 Buat Rak Baru', callback_data: 'so:rakbaru' }]);
      buttons.push([{ text: '🔙 Kembali', callback_data: 'so:kembali' }]);
      rakMsg += `\n💡 *3 cara input rak:*\n   1. Pilih dari tombol\n   2. 📸 Kirim FOTO barcode rak\n   3. Ketik nama manual`;
    } else {
      rakMsg += `💡 *2 cara input rak:*\n   1. 📸 Kirim FOTO barcode rak\n   2. Ketik manual\n\n*Contoh:* \`Rak A1\``;
      buttons.push([{ text: '🔙 Kembali', callback_data: 'so:kembali' }]);
    }
    await kirim(chatId, rakMsg, { reply_markup: { inline_keyboard: buttons } });
    return;
  }

  // Petugas memilih mengetik nama sendiri (mis. petugas baru).
  if (data === 'so:joinmanual') {
    const session = getSesi(userId);
    if (!session.tokoKode) return;
    updateSesi(userId, { soSetupStep: 'petugas' });
    await kirim(chatId,
      `⌨️ *KETIK NAMA PETUGAS*\n${GARIS_TEBAL}\n\n👤 Siapa nama Anda?\n\n*Contoh:* \`Joko\` atau \`Joko, Andi\`\n\nKetik *batal* untuk keluar.`,
      { reply_markup: KB_KEMBALI_SO }
    );
    return;
  }
  
  if (data === 'so:editrakawal') {
    const session = getSesi(userId);
    if (!session.tokoKode) return;
    const allRacks = getAllRacks(session.tokoKode);
    const usersAktif = getAllUsersAktif(session.tokoKode);
    if (Object.keys(allRacks).length === 0) return kirim(chatId, '⚠️ Belum ada rak.', { reply_markup: kbMainMenu(userId) });
    const namaPetugas = getNama(userId) || 'User';
    updateSesi(userId, { mode: 'stockopname', soInfo: { petugas: [namaPetugas], rakHistory: [], rakAktif: 'EDIT_MODE', jamMulaiAktif: getJamSekarang() }, soData: { fisik: {}, gudang: {} }, soSetupStep: null, pendingBarangKode: null });
    let m = `✏️ *EDIT RAK*\n🏦 ${NAMA_TOKO[session.tokoKode]}\n${GARIS_TEBAL}\n\nPilih rak:\n\n`;
    const buttons = [];
    Object.entries(allRacks).forEach(([rakName, rackData]) => {
      const itemCount = Object.keys(rackData.items || {}).length;
      const pegangRak = Object.values(usersAktif).find(u => u.rakAktif === rakName);
      const statusIcon = pegangRak ? '🟢' : '⚪';
      m += `${statusIcon} *${rakName}* — ${itemCount} barang ${pegangRak ? `(${pegangRak.nama})` : ''}\n`;
      if (itemCount > 20) {
        buttons.push([
          { text: `📋 ${rakName} (Detail)`, callback_data: `so:editrak:${rakName}:0` },
          { text: `⚡ Quick`, callback_data: `so:quickeditrak:${rakName}:0` },
        ]);
      } else {
        buttons.push([{ text: `✏️ ${rakName} (${itemCount})`, callback_data: `so:editrak:${rakName}:0` }]);
      }
    });
    buttons.push([{ text: '🔙 Kembali', callback_data: 'so:kembali' }]);
    await kirim(chatId, m, { reply_markup: { inline_keyboard: buttons } });
    return;
  }
  
  if (data === 'so:reset_confirm') {
    const session = getSesi(userId);
    if (!session.tokoKode) return;
    const allRacks = getAllRacks(session.tokoKode);
    let totalItems = 0;
    Object.values(allRacks).forEach(r => { totalItems += Object.keys(r.items || {}).length; });
    await kirim(chatId, `⚠️ *PERINGATAN: RESET SO!*\n${GARIS_TEBAL}\n\n❌ *Data akan DIBACKUP & DIHAPUS:*\n   📦 ${Object.keys(allRacks).length} rak\n   📊 ${totalItems} jenis barang\n\n💡 Data lama disimpan ke history.\n\n*Yakin mau reset?*`, { reply_markup: { inline_keyboard: [[{ text: '🚨 YA, RESET', callback_data: 'so:reset_yes' }], [{ text: '❌ Batal', callback_data: 'menu:main' }]] } });
    return;
  }
  
  if (data === 'so:reset_yes') {
    const session = getSesi(userId);
    if (!session.tokoKode) return;
    if (typeof backupSOShared === 'function') backupSOShared(session.tokoKode);
    // Sesi baru: 7x24 jam lagi sejak sekarang.
    SO_SHARED[session.tokoKode] = buatSharedKosong(Date.now());
    saveJSON(CONFIG.paths.soShared, SO_SHARED);
    updateSesi(userId, { soSetupStep: 'petugas' });
    const sBaru = SO_SHARED[session.tokoKode];
    await kirim(chatId, `✅ *Data lama di-backup & direset!*\n${GARIS_TEBAL}\n\n🆕 *SO BARU - ${NAMA_TOKO[session.tokoKode]}*\n📅 Berlaku sampai *${formatTanggalDariMs(sBaru.sesiBerakhir)}* (7 hari)\n\n👥 *STEP 1/3: Nama Petugas*\n\nKetik nama petugas.\n*Contoh:* \`Budi\` atau \`Budi, Sari\``, { reply_markup: KB_KEMBALI_SO });
    return;
  }
  
  // ════════════ STOCK OPNAME: PILIH RAK / RAK BARU ════════════
  
  if (data.startsWith('so:pilihrak:')) {
    const rakName = data.replace('so:pilihrak:', '');
    const session = getSesi(userId);
    if (session.soSetupStep === 'rak') {
      session.soInfo.rakAktif = rakName;
      updateSesi(userId, { soInfo: session.soInfo, soSetupStep: 'jam' });
      await kirim(chatId, `✅ *Rak dipilih:* ${escapeMd(rakName)}\n${GARIS_TIPIS}\n\n⏰ *STEP 3/3: Jam Mulai*\nFormat: \`HH:MM\` atau *sekarang* (${getJamSekarang()})`, { reply_markup: KB_KEMBALI_SO });
    } else {
      session.soInfo.rakAktif = rakName;
      updateSesi(userId, { soInfo: session.soInfo, soSetupStep: null });
      if (typeof updateUserRakSO === 'function') updateUserRakSO(session.tokoKode, userId, rakName);
      const existingItems = Object.keys(getBarangDiRak(session.tokoKode, rakName)).length;
      await kirim(chatId, `✅ *Pindah ke: ${escapeMd(rakName)}*\n${existingItems > 0 ? `📊 ${existingItems} jenis barang sudah ada.\n` : '🆕 Rak baru.\n'}\n📝 Lanjutkan input barang...`, { reply_markup: kbSOAktif() });
    }
    return;
  }
  
  if (data === 'so:rakbaru') {
    const session = getSesi(userId);
    const step = session.soSetupStep === 'rak' ? 'rak_input' : 'rak_input_pindah';
    updateSesi(userId, { soSetupStep: step });
    await kirim(chatId, `📦 *Input Nama Rak Baru*\n${GARIS_TIPIS}\n\n💡 *2 cara:*\n   1. 📸 Kirim FOTO barcode rak\n   2. Ketik manual\n\n*Contoh:* \`Rak C3\``, { reply_markup: KB_KEMBALI_SO });
    return;
  }
  
  // ════════════ STOCK OPNAME: EDIT RAK DENGAN PAGINATION ════════════
  
  if (data.startsWith('so:editrak:')) {
    const parts = data.replace('so:editrak:', '').split(':');
    const rakName = parts[0];
    const page = parts[1] ? parseInt(parts[1]) : 0;
    
    const session = getSesi(userId);
    const items = getBarangDiRak(session.tokoKode, rakName);
    const itemList = Object.entries(items);
    
    if (itemList.length === 0) {
      await kirim(chatId, `📭 Rak *${rakName}* kosong.`, { reply_markup: kbSOAktif() });
      return;
    }
    
    const barangBaruList = getBarangBaruSO(session.tokoKode);
    
    const sortedItems = itemList.map(([kode, itemData]) => {
      const item = DATA_BARANG.find(d => d.kode === kode);
      let nama = item?.nama || kode;
      if (kode.startsWith('NEW_')) {
        const baru = barangBaruList.find(b => b.kode === kode);
        if (baru) nama = baru.nama;
      }
      // Aturan total yang sama dengan rekap & laporan (lihat hitungTotalSO).
      // `rak` disertakan eksplisit: hitungTotalSO mengelompokkan per rak, dan entri
      // dari dua rak berbeda TIDAK boleh tergabung (qty salah satu rak akan hilang).
      const totalQty = hitungTotalSO(itemData.entries.map(e => ({ ...e, rak: rakName }))).total;
      return { kode, nama, itemData, totalQty, isBaru: kode.startsWith('NEW_') };
    }).sort((a, b) => a.nama.localeCompare(b.nama, 'id'));
    
    const ITEMS_PER_PAGE = 20;
    const totalPages = Math.ceil(sortedItems.length / ITEMS_PER_PAGE);
    const currentPage = Math.max(0, Math.min(page, totalPages - 1));
    const startIdx = currentPage * ITEMS_PER_PAGE;
    const endIdx = Math.min(startIdx + ITEMS_PER_PAGE, sortedItems.length);
    const pageItems = sortedItems.slice(startIdx, endIdx);
    
    let m = `✏️ *EDIT RAK: ${rakName}*\n${GARIS_TEBAL}\n📦 Total: ${sortedItems.length} jenis barang\n`;
    if (totalPages > 1) m += `📄 Halaman ${currentPage + 1}/${totalPages} (item ${startIdx + 1}-${endIdx})\n`;
    m += `\n`;
    
    const buttons = [];
    pageItems.forEach((si, i) => {
      const globalIdx = startIdx + i + 1;
      const badge = si.isBaru ? ' 🆕' : '';
      m += `*${globalIdx}. ${escapeMd(si.nama)}*${badge}\n   🔖 \`${si.kode}\` | 📊 Total: ${si.totalQty} | ${si.itemData.entries.length} entri\n`;
      si.itemData.entries.forEach(e => {
        const jenisIcon = e.jenis === 'fisik' ? '🏪' : '🏭';
        // Rincian per entry: nama petugas + qty + jam:menit input masing-masing.
        // Entri tidak pernah digabung lagi (lihat tambahQtyItemSO), jadi tiap
        // baris di sini adalah satu input nyata pada jam tertentu.
        m += `      ${escapeMd(e.namaPetugas)}: ${jenisIcon} ${e.jenis} *${e.qty}* | ⏰ ${escapeMd(e.jamInput)}\n`;
      });
      m += '\n';
      buttons.push([{ text: `✏️ ${globalIdx}. ${si.nama} (${si.totalQty})${badge}`, callback_data: `so:edititem:${rakName}:${si.kode}` }]);
    });
    
    if (totalPages > 1) {
      const navButtons = [];
      if (currentPage > 0) navButtons.push({ text: '⬅️ Sebelumnya', callback_data: `so:editrak:${rakName}:${currentPage - 1}` });
      navButtons.push({ text: `📄 ${currentPage + 1}/${totalPages}`, callback_data: `so:pageinfo:${rakName}:${currentPage}` });
      if (currentPage < totalPages - 1) navButtons.push({ text: 'Berikutnya ➡️', callback_data: `so:editrak:${rakName}:${currentPage + 1}` });
      buttons.push(navButtons);
      if (totalPages > 3) {
        const quickJump = [];
        if (currentPage > 0) quickJump.push({ text: '⏮️ Awal', callback_data: `so:editrak:${rakName}:0` });
        if (currentPage < totalPages - 1) quickJump.push({ text: 'Akhir ⏭️', callback_data: `so:editrak:${rakName}:${totalPages - 1}` });
        if (quickJump.length > 0) buttons.push(quickJump);
      }
    }
    
    buttons.push([{ text: '🔙 Kembali', callback_data: 'so:kembali' }]);
    
    await kirim(chatId, m, { reply_markup: { inline_keyboard: buttons } });
    return;
  }
  
  if (data.startsWith('so:pageinfo:')) {
    try { await bot.answerCallbackQuery(query.id, { text: '📄 Klik ⬅️ / ➡️ untuk navigasi', show_alert: false }); } catch(e) {}
    return;
  }
  
  if (data.startsWith('so:quickeditrak:')) {
    const parts = data.replace('so:quickeditrak:', '').split(':');
    const rakName = parts[0];
    const page = parts[1] ? parseInt(parts[1]) : 0;
    const session = getSesi(userId);
    const items = getBarangDiRak(session.tokoKode, rakName);
    const itemList = Object.entries(items);
    if (itemList.length === 0) return kirim(chatId, `📭 Rak ${rakName} kosong.`, { reply_markup: kbSOAktif() });
    
    const barangBaruList = getBarangBaruSO(session.tokoKode);
    
    const sortedItems = itemList.map(([kode, itemData]) => {
      const item = DATA_BARANG.find(d => d.kode === kode);
      let nama = item?.nama || kode;
      if (kode.startsWith('NEW_')) {
        const baru = barangBaruList.find(b => b.kode === kode);
        if (baru) nama = baru.nama;
      }
      // Aturan total yang sama dengan rekap & laporan (lihat hitungTotalSO).
      // `rak` disertakan eksplisit supaya entri dari rak lain tidak ikut tergabung.
      const totalQty = hitungTotalSO(itemData.entries.map(e => ({ ...e, rak: rakName }))).total;
      return { kode, nama, totalQty };
    }).sort((a, b) => a.nama.localeCompare(b.nama, 'id'));
    
    const ITEMS_PER_PAGE = 40;
    const totalPages = Math.ceil(sortedItems.length / ITEMS_PER_PAGE);
    const currentPage = Math.max(0, Math.min(page, totalPages - 1));
    const startIdx = currentPage * ITEMS_PER_PAGE;
    const endIdx = Math.min(startIdx + ITEMS_PER_PAGE, sortedItems.length);
    const pageItems = sortedItems.slice(startIdx, endIdx);
    
    const m = `⚡ *QUICK EDIT: ${rakName}*\n${GARIS_TEBAL}\n📦 ${sortedItems.length} item ${totalPages > 1 ? `| Hal ${currentPage + 1}/${totalPages}` : ''}`;
    const buttons = [];
    pageItems.forEach((si, i) => {
      const globalIdx = startIdx + i + 1;
      buttons.push([{ text: `${globalIdx}. ${si.nama} [${si.totalQty}]`, callback_data: `so:edititem:${rakName}:${si.kode}` }]);
    });
    if (totalPages > 1) {
      const nav = [];
      if (currentPage > 0) nav.push({ text: '⬅️', callback_data: `so:quickeditrak:${rakName}:${currentPage - 1}` });
      nav.push({ text: `${currentPage + 1}/${totalPages}`, callback_data: `so:pageinfo:${rakName}:${currentPage}` });
      if (currentPage < totalPages - 1) nav.push({ text: '➡️', callback_data: `so:quickeditrak:${rakName}:${currentPage + 1}` });
      buttons.push(nav);
    }
    buttons.push([{ text: '📋 View Detail', callback_data: `so:editrak:${rakName}:0` }]);
    buttons.push([{ text: '🔙 Kembali', callback_data: 'so:kembali' }]);
    await kirim(chatId, m, { reply_markup: { inline_keyboard: buttons } });
    return;
  }
  
  // ════════════ STOCK OPNAME: EDIT ITEM & ENTRY ════════════
  
  if (data.startsWith('so:edititem:')) {
    const parts = data.replace('so:edititem:', '').split(':');
    const rakName = parts[0];
    const kode = parts[1];
    const session = getSesi(userId);
    const items = getBarangDiRak(session.tokoKode, rakName);
    const itemData = items[kode];
    if (!itemData || !itemData.entries.length) return kirim(chatId, '⚠️ Item tidak ditemukan.', { reply_markup: kbSOAktif() });
    
    const item = DATA_BARANG.find(d => d.kode === kode);
    let nama = item?.nama || kode;
    if (kode.startsWith('NEW_')) {
      const baru = getBarangBaruSO(session.tokoKode).find(b => b.kode === kode);
      if (baru) nama = baru.nama;
    }
    // Aturan total yang sama dengan rekap & laporan (lihat hitungTotalSO).
    // `rak` disertakan eksplisit supaya entri dari rak lain tidak ikut tergabung.
    const totalQty = hitungTotalSO(itemData.entries.map(e => ({ ...e, rak: rakName }))).total;
    
    let m = `✏️ *EDIT ITEM*\n${GARIS_TEBAL}\n📦 ${escapeMd(nama)}\n🔖 \`${kode}\`${kode.startsWith('NEW_') ? ' 🆕' : ''}\n📍 Rak: ${rakName}\n📊 Total: ${totalQty}\n\n`;
    const buttons = [];
    itemData.entries.forEach((entry, i) => {
      // Tanggal + jam:menit lengkap. Sesi SO berjalan seminggu, jadi jam saja
      // tidak cukup untuk membedakan entri hari ini dengan hari sebelumnya.
      // Nama kosong diberi label supaya tidak muncul "**" yang membingungkan.
      const namaEntry = String(entry.namaPetugas == null ? '' : entry.namaPetugas).trim()
        ? escapeMd(entry.namaPetugas)
        : 'TANPA NAMA';
      m += `${i+1}. *${namaEntry}* | ${escapeMd(entry.jenis)} | Qty: *${entry.qty}*\n   📅 ${escapeMd(tanggalEntri(entry))} ⏰ ${escapeMd(jamEntri(entry))}\n\n`;
      buttons.push([{ text: `✏️ Edit #${i+1} (${entry.qty})`, callback_data: `so:editentry:${rakName}:${kode}:${i}` }]);
    });
    buttons.push([{ text: '🗑️ Hapus Semua', callback_data: `so:hapusitem:${rakName}:${kode}` }]);
    buttons.push([{ text: '🔙 Kembali ke Rak', callback_data: `so:editrak:${rakName}:0` }]);
    await kirim(chatId, m, { reply_markup: { inline_keyboard: buttons } });
    return;
  }
  
  if (data.startsWith('so:editentry:')) {
    const parts = data.replace('so:editentry:', '').split(':');
    const rakName = parts[0];
    const kode = parts[1];
    const entryIndex = parseInt(parts[2]);
    const session = getSesi(userId);
    const items = getBarangDiRak(session.tokoKode, rakName);
    const entry = items[kode]?.entries?.[entryIndex];
    if (!entry) return kirim(chatId, '⚠️ Entry tidak ditemukan.', { reply_markup: kbSOAktif() });
    const item = DATA_BARANG.find(d => d.kode === kode);
    let nama = item?.nama || kode;
    if (kode.startsWith('NEW_')) {
      const baru = getBarangBaruSO(session.tokoKode).find(b => b.kode === kode);
      if (baru) nama = baru.nama;
    }
    updateSesi(userId, { soEditMode: true, soEditInfo: { rak: rakName, kode: kode, entryIndex: entryIndex } });
    await kirim(chatId, `✏️ *EDIT QTY*\n${GARIS_TEBAL}\n📦 ${escapeMd(nama)}\n📍 Rak: ${rakName}\n👤 ${entry.namaPetugas}\n📊 Qty saat ini: *${entry.qty}*\n${GARIS_TIPIS}\n\n💬 *Ketik:*\n• Angka baru: \`10\`\n• Tambah: \`+5\`\n• Kurangi: \`-3\`\n• \`0\` atau \`hapus\` untuk hapus`);
    return;
  }
  
  if (data.startsWith('so:hapusitem:')) {
    const parts = data.replace('so:hapusitem:', '').split(':');
    const rakName = parts[0];
    const kode = parts[1];
    const session = getSesi(userId);
    if (typeof hapusItemSO === 'function') hapusItemSO(session.tokoKode, rakName, kode);
    const item = DATA_BARANG.find(d => d.kode === kode);
    let nama = item?.nama || kode;
    if (kode.startsWith('NEW_')) {
      const baru = getBarangBaruSO(session.tokoKode).find(b => b.kode === kode);
      if (baru) nama = baru.nama;
    }
    await kirim(chatId, `🗑️ *${escapeMd(nama)}* dihapus dari ${rakName}!`, { reply_markup: kbSOAktif() });
    return;
  }
  
  // ════════════ STOCK OPNAME: EXPORT / SELESAI ════════════
  
  if (data === 'so:exportgabungan') {
    const session = getSesi(userId);
    if (!session.tokoKode) return;
    const namaToko = NAMA_TOKO[session.tokoKode];
    await kirim(chatId, '📊 _Membuat laporan & Excel gabungan (dengan foto)..._\n_Ini mungkin memakan waktu jika banyak foto._');
    try {
      const laporan = await generateLaporanSOGabungan(session.tokoKode, namaToko);
      await kirim(chatId, laporan);
      const excelPath = await generateExcelSOGabungan(session.tokoKode, namaToko);
      await bot.sendDocument(chatId, excelPath, {}, { filename: `SO_Gabungan_${session.tokoKode.toUpperCase()}_${getTanggalSlash(false).replace(/\//g, '-')}.xlsx` });
      try { fs.unlinkSync(excelPath); } catch(e) {}
      await kirim(chatId, '✅ *Excel gabungan terkirim!*\n📸 Foto barang baru sudah embedded di Excel.', { reply_markup: kbSOAktif() });
    } catch(err) {
      log.error('SO-EXPORT', err.message);
      await kirim(chatId, '❌ Gagal: ' + err.message);
    }
    return;
  }
  
  if (data === 'so:selesaisaya') {
    const session = getSesi(userId);
    if (!session.tokoKode) return;
    const namaToko = NAMA_TOKO[session.tokoKode];
    await kirim(chatId, '📊 _Membuat Excel gabungan (dengan foto)..._');
    try {
      const laporan = await generateLaporanSOGabungan(session.tokoKode, namaToko);
      await kirim(chatId, laporan);
      const excelPath = await generateExcelSOGabungan(session.tokoKode, namaToko);
      await bot.sendDocument(chatId, excelPath, {}, { filename: `SO_Gabungan_${session.tokoKode.toUpperCase()}_${getTanggalSlash(false).replace(/\//g, '-')}.xlsx` });
      try { fs.unlinkSync(excelPath); } catch(e) {}
      if (typeof leaveSesiSO === 'function') leaveSesiSO(session.tokoKode, userId);
      resetSesi(userId);
      await kirim(chatId, '✅ *SO Anda selesai!*\n📥 Excel terkirim (dengan foto).\n💡 Data tetap tersimpan untuk user lain.', { reply_markup: kbMainMenu(userId) });
    } catch(err) {
      log.error('SO-FINISH', err.message);
      await kirim(chatId, '❌ Gagal: ' + err.message);
    }
    return;
  }
  
  if (data === 'so:kembali') {
    const session = getSesi(userId);
    if (!session.soInfo) {
      resetSesi(userId);
      return kirim(chatId, '📋 *MENU UTAMA*', { reply_markup: kbMainMenu(userId) });
    }
    const soInfo = session.soInfo;

    // Layer 1: tambah barang baru (foto → qty → nama → input)
    if (session.soTambahBaruStep === 'foto') {
      updateSesi(userId, { soTambahBaruStep: null, soBaruNama: null, soBaruKode: null });
      return kirim(chatId, `🔙 *Kembali*\n\n💬 Lanjutkan input barang:`, { reply_markup: kbSOAktif() });
    }
    if (session.soTambahBaruStep === 'qty') {
      updateSesi(userId, { soTambahBaruStep: 'nama', soBaruNama: null });
      return kirim(chatId, `🔙 *Kembali*\n${GARIS_TIPIS}\n\n📝 *STEP 1/3: Nama Barang*\n\nKetik nama barang lengkap:`, { reply_markup: KB_KEMBALI_SO });
    }
    if (session.soTambahBaruStep === 'nama') {
      updateSesi(userId, { soTambahBaruStep: null, soBaruNama: null });
      return kirim(chatId, `🔙 *Kembali*\n\n💬 Lanjutkan input barang:`, { reply_markup: kbSOAktif() });
    }

    // Layer 2: edit qty
    if (session.soEditMode) {
      updateSesi(userId, { soEditMode: false, soEditInfo: null });
      return kirim(chatId, `🔙 *Kembali*\n\n💬 Lanjutkan input barang:`, { reply_markup: kbSOAktif() });
    }

    // Layer 3: pilih barang (menunggu TOKO/GUDANG)
    if (session.pendingBarangKode) {
      updateSesi(userId, { pendingBarangKode: null });
      return kirim(chatId, `🔙 *Kembali*\n\n💬 Ketik nama/kode barang lain:`, { reply_markup: kbSOAktif() });
    }

    // Layer 4: wizard setup (jam → rak → petugas → pilih toko)
    if (session.soSetupStep === 'jam') {
      updateSesi(userId, { soSetupStep: 'rak' });
      const buttons = [];
      Object.keys(getAllRacks(session.tokoKode)).forEach(rak => {
        const items = Object.keys(getBarangDiRak(session.tokoKode, rak)).length;
        buttons.push([{ text: `📦 ${rak} (${items} barang)`, callback_data: `so:pilihrak:${rak}` }]);
      });
      buttons.push([{ text: '🆕 Buat Rak Baru', callback_data: 'so:rakbaru' }]);
      buttons.push([{ text: '🔙 Kembali', callback_data: 'so:kembali' }]);
      return kirim(chatId, `🔙 *Kembali*\n${GARIS_TIPIS}\n\n✅ Petugas: *${escapeMd((soInfo.petugas || []).join(', '))}*\n\n📦 *STEP 2/3: Pilih/Buat Rak*`, { reply_markup: { inline_keyboard: buttons } });
    }
    if (session.soSetupStep === 'rak' || session.soSetupStep === 'rak_input') {
      updateSesi(userId, { soSetupStep: 'petugas' });
      return kirim(chatId, `🔙 *Kembali*\n${GARIS_TIPIS}\n\n👥 *STEP 1/3: Nama Petugas*\n\nKetik nama petugas.\n*Contoh:* \`Budi\` atau \`Budi, Sari\``, { reply_markup: KB_KEMBALI_SO });
    }
    if (session.soSetupStep === 'petugas') {
      updateSesi(userId, { soSetupStep: null, mode: null });
      return kirim(chatId, `🔙 *Kembali*\n\n🏦 Pilih toko untuk Stock Opname:`, { reply_markup: kbPilihToko(5) });
    }
    if (session.soSetupStep === 'pindahrak_namabaru' || session.soSetupStep === 'rak_input_pindah') {
      updateSesi(userId, { soSetupStep: null });
      return kirim(chatId, `🔙 *Kembali*\n\n💬 Lanjutkan input di rak *${escapeMd(soInfo.rakAktif)}*:`, { reply_markup: kbSOAktif() });
    }
    if (session.soScanRakPending || session.soScanRakPindahPending) {
      updateSesi(userId, { soScanRakPending: null, soScanRakPindahPending: null });
      return kirim(chatId, `🔙 *Kembali*\n\n💬 Lanjutkan input barang:`, { reply_markup: kbSOAktif() });
    }

    // Root: input barang
    return kirim(chatId, `🔙 *Kembali*\n📍 Rak: *${escapeMd(soInfo.rakAktif)}*\n\n💬 Ketik nama/kode barang...`, { reply_markup: kbSOAktif() });
  }
  
  // ════════════ STOCK OPNAME: SCAN RAK ════════════
  
  if (data === 'so:scanrak:pakai') {
    const session = getSesi(userId);
    const namaRak = session.soScanRakPending;
    if (!namaRak) return kirim(chatId, '⚠️ Data scan hilang.');
    const tokoKode = session.tokoKode;
    if (session.soSetupStep === 'rak' || session.soSetupStep === 'rak_input') {
      session.soInfo.rakAktif = namaRak;
      updateSesi(userId, { soInfo: session.soInfo, soSetupStep: 'jam', soScanRakPending: null });
      await kirim(chatId, `✅ *Rak: ${escapeMd(namaRak)}*\n${GARIS_TIPIS}\n\n⏰ *STEP 3/3: Jam Mulai*\nFormat: \`HH:MM\` atau *sekarang* (${getJamSekarang()})`, { reply_markup: KB_KEMBALI_SO });
    } else if (session.soSetupStep === 'pindahrak_namabaru' || session.soSetupStep === 'rak_input_pindah') {
      session.soInfo.rakAktif = namaRak;
      updateSesi(userId, { soInfo: session.soInfo, soSetupStep: null, soScanRakPending: null });
      if (typeof updateUserRakSO === 'function') updateUserRakSO(tokoKode, userId, namaRak);
      const existingItems = Object.keys(getBarangDiRak(tokoKode, namaRak)).length;
      await kirim(chatId, `✅ *Pindah ke: ${escapeMd(namaRak)}*\n${existingItems > 0 ? `📊 ${existingItems} barang ada.\n` : '🆕 Rak baru.\n'}\n📝 Lanjutkan input...`, { reply_markup: kbSOAktif() });
    } else {
      session.soInfo.rakAktif = namaRak;
      updateSesi(userId, { soInfo: session.soInfo, soSetupStep: 'jam', soScanRakPending: null });
      await kirim(chatId, `✅ *Rak: ${escapeMd(namaRak)}*\n\n⏰ Ketik jam mulai atau *sekarang*`, { reply_markup: KB_KEMBALI_SO });
    }
    return;
  }
  
  if (data === 'so:scanrak:baru' || data === 'so:scanrak:edit') {
    const session = getSesi(userId);
    updateSesi(userId, { soScanRakPending: null });
    const step = (session.soSetupStep === 'rak' || session.soSetupStep === 'rak_input') ? 'rak_input' : 'rak_input_pindah';
    updateSesi(userId, { soSetupStep: step });
    await kirim(chatId, `📦 Ketik nama rak ${data.includes('edit') ? 'yang benar' : 'baru'}:\n\n*Contoh:* \`Rak A1\``, { reply_markup: KB_KEMBALI_SO });
    return;
  }
  
  if (data === 'so:scanrak:pindah') {
    const session = getSesi(userId);
    const targetRak = session.soScanRakPindahPending;
    if (!targetRak) return kirim(chatId, '⚠️ Data hilang.', { reply_markup: kbSOAktif() });
    session.soInfo.rakAktif = targetRak;
    updateSesi(userId, { soInfo: session.soInfo, soScanRakPindahPending: null });
    if (typeof updateUserRakSO === 'function') updateUserRakSO(session.tokoKode, userId, targetRak);
    const existingItems = Object.keys(getBarangDiRak(session.tokoKode, targetRak)).length;
    await kirim(chatId, `✅ *Pindah ke: ${escapeMd(targetRak)}*\n${existingItems > 0 ? `📊 ${existingItems} barang ada.\n` : '🆕 Rak baru.\n'}\n📝 Lanjutkan input...`, { reply_markup: kbSOAktif() });
    return;
  }
  
  if (data === 'so:scanrak:batal') {
    updateSesi(userId, { soScanRakPending: null, soScanRakPindahPending: null });
    const session = getSesi(userId);
    if (session.soSetupStep) await kirim(chatId, '🔙 Batal. Kirim foto lagi atau ketik nama manual.');
    else await kirim(chatId, '🔙 Batal.', { reply_markup: kbSOAktif() });
    return;
  }
  
  // ════════════ BERITA ACARA ACTIONS ════════════
  
  if (data.startsWith('ba:section:')) {
    const sectionNo = parseInt(data.split(':')[2]);
    updateSesi(userId, { baSection: sectionNo });
    const formats = {
      1: { title: '📥 PENAMBAHAN STOK KASIR', format: 'NAMA | QTY | KET', contoh: 'PIRING BT PAUS BIRU | 1 PCS | SELISIH', scanable: true },
      2: { title: '➕ PENYESUAIAN TAMBAH', format: 'NAMA | QTY | KET', contoh: 'WAJAN ALM 22 CM | 12 PCS | TAMBAH', scanable: true },
      3: { title: '➖ PENYESUAIAN KURANGI', format: 'NAMA | QTY | KET', contoh: 'WAJAN ALM 22 CM | 2 PCS | RUSAK', scanable: true },
      4: { title: '🔄 SALAH KETIK/RETUR', format: 'NO_NOTA | NAMA | QTY | NAMA_TUKAR | QTY_TUKAR | KET', contoh: '001103 | DISPENSER | 1 | DISPENSER B | 1 | TUKAR', scanable: false },
      5: { title: '📦 BARANG MASUK', format: 'NAMA | QTY_NOTA | FISIK_MASUK | QTY_MASUK | KET', contoh: 'PANCI 24 | 10 | PANCI 26 | 10 | SALAH', scanable: false },
      6: { title: '✏️ DICORET GUDANG', format: 'NAMA | QTY_AWAL | RUBAH | QTY_KOREKSI | KET', contoh: 'TEKO 1.8L | 5 | TEKO 2L | 5 | UPGRADE', scanable: false },
    };
    const f = formats[sectionNo];
    let m = `${f.title}\n${GARIS_TEBAL}\n\n`;
    if (f.scanable) m += `📸 *Bisa scan foto tabel iPos!*\n\n`;
    m += `📝 *Format:*\n\`${f.format}\`\n\n*Contoh:*\n\`${f.contoh}\``;
    try { await bot.editMessageText(m, { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '🔙 Menu BA', callback_data: 'ba:menu' }]] } }); }
    catch(e) { await kirim(chatId, m, { reply_markup: { inline_keyboard: [[{ text: '🔙 Menu BA', callback_data: 'ba:menu' }]] } }); }
    return;
  }
  
  if (data === 'ba:menu') {
    const session = getSesi(userId);
    updateSesi(userId, { baSection: null });
    try { await bot.editMessageText(`📋 *MENU BERITA ACARA*\n🏦 ${NAMA_TOKO[session.tokoKode]}\n🆔 ${session.baData.nomorBA}`, { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: kbBaSection(session.baData) }); }
    catch(e) { await kirim(chatId, `📋 *MENU BA*\n🆔 ${session.baData?.nomorBA}`, { reply_markup: kbBaSection(session.baData) }); }
    return;
  }
  
  if (data === 'ba:review' || data === 'ba:selesai') {
    const session = getSesi(userId);
    await handleBeritaAcaraMode(chatId, userId, data.split(':')[1], session);
    return;
  }
  
  if (data === 'ba:scan:keterangan') {
    const session = getSesi(userId);
    if (!session.baScanPending || session.baScanPending.length === 0) return;
    const item = session.baScanPending[0];
    updateSesi(userId, { baInputKeterangan: true });
    await kirim(chatId, `📝 *Input Keterangan*\n${GARIS_TEBAL}\n\n*Item 1/${session.baScanPending.length}:*\n📦 ${escapeMd(item.nama)}\n📊 ${item.qty} ${item.satuan}\n\n${GARIS_TIPIS}\n💬 Ketik keterangan atau *skip*`);
    return;
  }
  
  if (data === 'ba:scan:simpansemua') {
    const session = getSesi(userId);
    if (!session.baScanPending) return;
    const sectionField = { 1: 'penambahanKasir', 2: 'penyesuaianTambah', 3: 'penyesuaianKurang' }[session.baSection];
    if (!session.baData[sectionField]) session.baData[sectionField] = [];
    session.baScanPending.forEach(item => { session.baData[sectionField].push({ nama: item.nama, qty: `${item.qty} ${item.satuan}`, keterangan: '' }); });
    const total = session.baScanPending.length;
    updateSesi(userId, { baData: session.baData, baScanPending: null, baScanIndex: 0 });
    await kirim(chatId, `✅ *${total} item tersimpan!*\n📊 Total section: *${session.baData[sectionField].length}*`, { reply_markup: { inline_keyboard: [[{ text: '🔙 Menu BA', callback_data: 'ba:menu' }, { text: '📊 Review', callback_data: 'ba:review' }]] } });
    return;
  }
  
  if (data === 'ba:scan:batal') {
    updateSesi(userId, { baScanPending: null, baScanIndex: 0, baInputKeterangan: null });
    await kirim(chatId, '🔙 Scan dibatalkan.');
    return;
  }
  
  // ════════════ ADMIN ACTIONS ════════════
  
  if (data === 'admin:listmember' && isAdmin(userId)) {
    let m = `👥 *MEMBERS (${MEMBERS.length})*\n${GARIS_TEBAL}\n\n`;
    if (MEMBERS.length === 0) m += '_Belum ada._';
    else MEMBERS.forEach((id, i) => { m += `${i+1}. ${escapeMd(KONTAK[id] || 'Unknown')}\n   🆔 \`${id}\`\n\n`; });
    try { await bot.editMessageText(m, { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '🔙 Admin', callback_data: 'menu:9' }]] } }); }
    catch(e) { await kirim(chatId, m, { reply_markup: { inline_keyboard: [[{ text: '🔙 Admin', callback_data: 'menu:9' }]] } }); }
    return;
  }
  
  if (data === 'admin:listkontak' && isAdmin(userId)) {
    let m = `📒 *KONTAK TERSIMPAN (${Object.keys(KONTAK).length})*\n${GARIS_TEBAL}\n\n`;
    const kontakEntries = Object.entries(KONTAK);
    if (kontakEntries.length === 0) m += '_Belum ada._';
    else {
      kontakEntries.slice(0, 25).forEach(([id, nama], i) => {
        const isMemberStatus = MEMBERS.includes(id) ? '✅' : '⚠️';
        m += `${i+1}. ${isMemberStatus} *${escapeMd(nama)}*\n   🆔 \`${id}\`\n\n`;
      });
      if (kontakEntries.length > 25) m += `_... +${kontakEntries.length - 25} lainnya_\n\n`;
    }
    m += `${GARIS_TIPIS}\n💡 *Kelola:*\n• \`/setnama [ID] [nama]\`\n• \`/carimember [nama]\`\n• \`/hapuskontak [ID]\``;
    try { await bot.editMessageText(m, { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '🔙 Admin', callback_data: 'menu:9' }]] } }); }
    catch(e) { await kirim(chatId, m, { reply_markup: { inline_keyboard: [[{ text: '🔙 Admin', callback_data: 'menu:9' }]] } }); }
    return;
  }
  
  if (data === 'admin:pending' && isAdmin(userId)) {
    const list = Object.entries(PENDING);
    let m = `🔔 *PENDING (${list.length})*\n${GARIS_TEBAL}\n\n`;
    if (list.length === 0) m += '_Tidak ada._';
    else list.forEach(([id, d], i) => { m += `${i+1}. ${escapeMd(d.nama)}\n   🆔 \`${id}\`\n   ✅ /approve ${id}\n   ❌ /reject ${id}\n\n`; });
    try { await bot.editMessageText(m, { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '🔙 Admin', callback_data: 'menu:9' }]] } }); }
    catch(e) { await kirim(chatId, m, { reply_markup: { inline_keyboard: [[{ text: '🔙 Admin', callback_data: 'menu:9' }]] } }); }
    return;
  }
  
  if (data === 'admin:stats' && isAdmin(userId)) {
    const top5 = Object.entries(STATS.topSearches).sort((a, b) => b[1] - a[1]).slice(0, 5);
    let m = `📊 *STATISTICS*\n${GARIS_TEBAL}\n💬 ${STATS.chats}\n👥 ${STATS.users.size}\n🔍 ${STATS.searches}\n🤖 ${STATS.aiQueries}\n🎙️ ${STATS.voiceNotes}\n📸 ${STATS.photos}\n\n`;
    if (top5.length) { m += `🔝 *Top:*\n`; top5.forEach((s, i) => m += `${i+1}. ${s[0]} (${s[1]}x)\n`); }
    try { await bot.editMessageText(m, { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '🔙 Admin', callback_data: 'menu:9' }]] } }); }
    catch(e) { await kirim(chatId, m, { reply_markup: { inline_keyboard: [[{ text: '🔙 Admin', callback_data: 'menu:9' }]] } }); }
    return;
  }
  
  if (data === 'admin:reload' && isAdmin(userId)) {
    // Non-blocking: beri tahu dulu, lalu parse di worker thread.
    try { await bot.answerCallbackQuery(query.id, { text: 'Reload Excel...' }); } catch(e) {}
    await loadExcelAsync({ syncIpos: false });
    try { await bot.editMessageText(`✅ *Reloaded!*\n📦 ${DATA_BARANG.length} barang`, { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '🔙 Admin', callback_data: 'menu:9' }]] } }); }
    catch(e) { await kirim(chatId, `✅ Reloaded! ${DATA_BARANG.length} barang`); }
    return;
  }
  
  if (data === 'admin:info' && isAdmin(userId)) {
    const uptime = Math.floor(process.uptime());
    try { await bot.editMessageText(`ℹ️ *INFO SISTEM*\n${GARIS_TEBAL}\n🤖 ${CONFIG.appName}\n📦 ${DATA_BARANG.length}\n👥 ${MEMBERS.length}/${CONFIG.maxMember}\n⏱️ ${Math.floor(uptime / 3600)}j ${Math.floor((uptime % 3600) / 60)}m\n💬 ${STATS.chats}`, { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '🔙 Admin', callback_data: 'menu:9' }]] } }); } catch(e) {}
    return;
  }
  
  if (data === 'admin:broadcast' && isAdmin(userId)) {
    try { await bot.editMessageText('📢 *Broadcast*\n\nKetik: `/broadcast [pesan]`', { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '🔙 Admin', callback_data: 'menu:9' }]] } }); } catch(e) {}
    return;
  }
  
  // ════════════ APPROVE/REJECT ════════════
  
  if (data.startsWith('approve:') && isAdmin(userId)) {
    approveUser(chatId, data.replace('approve:', ''));
    try { await bot.editMessageReplyMarkup({ inline_keyboard: [[{ text: '✅ Approved', callback_data: 'noop' }]] }, { chat_id: chatId, message_id: msgId }); } catch(e) {}
    return;
  }
  
  if (data.startsWith('reject:') && isAdmin(userId)) {
    rejectUser(chatId, data.replace('reject:', ''));
    try { await bot.editMessageReplyMarkup({ inline_keyboard: [[{ text: '❌ Rejected', callback_data: 'noop' }]] }, { chat_id: chatId, message_id: msgId }); } catch(e) {}
    return;
  }
  
  if (data === 'noop') return;
  
}); // END callback_query handler

// ════════════════════════════════════════════════════════════════
//   38. WEB DASHBOARD (LENGKAP DENGAN CHAT LOG)
// ════════════════════════════════════════════════════════════════

const webApp = express();

// Keep watchdog health checks ahead of body/session middleware: no body parsing,
// session I/O, or dashboard routing on the liveness path.
webApp.get('/health', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.set('Connection', 'close');
  res.set('Content-Type', 'application/json; charset=utf-8');
  if (req.method !== 'GET') return res.sendStatus(405);
  let polling = false;
  try { polling = bot.isPolling(); } catch (e) {}
  // Status iPos per toko. Hanya metadata (online/SSE/umur data), TIDAK pernah
  // memuat key. Tanpa ini, "data terakhir N menit lalu" tidak bisa dibuktikan
  // dari luar proses dan diagnosa realtime selalu menebak.
  const iposRingkas = (b) => {
    if (!b || typeof b.status !== 'function') return null;
    try {
      const s = b.status();
      let alasan = null;
      try { alasan = require('./boot/status-jujur').alasanTidakSegar(s); } catch (e) {}
      return {
        online: !!s.online,
        sse: !!String(s.sse || '').includes('realtime'),
        total: s.total,
        umurDetik: s.umurDetik,
        umurKoneksiDetik: s.umurKoneksiDetik,
        // Kesegaran DATA ITEM (harga/stok) — beda dari kesegaran koneksi.
        // `itemSegar:false` berarti angka harga/stok yang ditampilkan mungkin
        // sudah tidak sama dengan iPos, meski koneksi masih "hidup".
        umurItemDetik: s.umurItemDetik,
        itemSegar: s.itemSegar,
        // Kesegaran DATA PENJUALAN — TERPISAH dari item. Sumber bisa mati
        // sementara katalog tetap segar (persis kasus CP 2026-11-14: item umur
        // 83 dtk, laporan beku 146 menit). Tanpa ini /health berbohong "segar".
        laporanUmurDetik: s.laporanUmurDetik === undefined ? null : s.laporanUmurDetik,
        laporanBasi: s.laporanBasi === undefined ? null : s.laporanBasi,
        laporanUpdate: s.laporanUpdate === undefined ? null : s.laporanUpdate,
        laporanErr: s.laporanErr || null,
        laporanDiperiksaDetik: s.laporanDiperiksaDetik === undefined ? null : s.laporanDiperiksaDetik,
        // SEBAB data tidak segar, dalam bahasa manusia. null bila segar.
        alasanTidakSegar: alasan,
        notaTanpaItemDetik: s.notaTanpaItemDetik,
        lastError: s.lastError || null,
        toko: s.toko,
        url: s.url,
        // Jalur yang sedang dipakai: proxy Tailscale aktif? utama atau cadangan?
        // Tanpa ini, saat Tailscale bermasalah kita hanya bisa menebak.
        jalur: (() => { try { return b.jalurStatus ? b.jalurStatus() : null; } catch (e) { return null; } })(),
      };
    } catch (e) { return null; }
  };
  res.json({
    status: 'OK', uptime: process.uptime(),
    barang: DATA_BARANG.length, members: MEMBERS.length,
    pid: process.pid,
    rssMB: Math.round(process.memoryUsage().rss / 1048576),
    polling,
    telegramLastPollOkAt,
    telegramLastPollErrorAt,
    telegramPollErrorStreak,
    telegramLastPollAgoSec: telegramLastPollOkAt
      ? Math.max(0, Math.round((Date.now() - telegramLastPollOkAt) / 1000))
      : (process.uptime() > 120 ? Math.round(process.uptime()) : null),
    // Diagnosa: tanpa allowed_updates yang benar, klik tombol tidak pernah
    // sampai ke bot padahal pesan teks normal. Tampilkan agar tidak buta lagi.
    telegramAllowedUpdates: POLL_ALLOWED_UPDATES,
    telegramCallbackCount: _callbackCount,
    telegramLastCallbackAt,
    // Volume persisten: di Railway, false berarti volume /data tidak terpasang
    // dan SEMUA data akan hilang saat redeploy.
    volumeOk,
    volumeAlasan,
    // Nota yang belum berhasil masuk folder share. Bila angka ini terus naik,
    // share sedang tidak terjangkau dan nota menumpuk di penyimpanan bot.
    notaTertunda,
    notaTertundaTerakhir,
    // Bukti PC benar-benar menjemput antrean nota. Tanpa ini, "antrean kosong"
    // dan "antrean tidak pernah tersapu" tampak sama dari luar.
    notaJemput: (() => {
      const j = webApp._notaJemput || {};
      const umur = j.terakhir ? Math.max(0, Math.round((Date.now() - j.terakhir) / 1000)) : null;
      return { daftar: j.daftar || 0, isi: j.isi || 0, selesai: j.selesai || 0, umurDetik: umur };
    })(),
    db: botDb.stats(),
    loopLagMs,
    loopLagMax60s: _lagHist.length ? Math.max(..._lagHist) : 0,
    ipos: {
      cp: iposRingkas(typeof iposBridge !== 'undefined' ? iposBridge : null),
      nk: iposRingkas(typeof iposNk !== 'undefined' ? iposNk : null),
      kefa: iposRingkas(typeof iposKefa !== 'undefined' ? iposKefa : null),
    },
    // ── JALUR TAILSCALE ────────────────────────────────────────────────
    // Tanpa ini, saat iPos mati kita tidak bisa membedakan tiga hal yang
    // sangat berbeda: (a) proxy tailnet tidak jalan, (b) node belum join
    // tailnet, (c) sumber iPos-nya sendiri yang mati. Tiga-tiganya butuh
    // tindakan berbeda, jadi harus terlihat dari luar.
    //
    // `siap` sengaja HANYA melihat apakah proxy dikonfigurasi DAN bisa
    // dihubungi. Keberhasilan iPos tetap dilaporkan terpisah di ipos.*.
    tailscale: (() => {
      try {
        const proxy = String(process.env.IPOS_TAILSCALE_PROXY || '').trim();
        return {
          proxyDikonfigurasi: !!proxy,
          proxy: proxy || null,
          // `TS_AUTHKEY` hanya dilaporkan ada/tidak — nilainya tidak pernah.
          kunciAda: !!String(process.env.TS_AUTHKEY || '').trim(),
          hostname: process.env.TS_HOSTNAME || 'bcode-railway',
        };
      } catch (e) {
        return { proxyDikonfigurasi: false, error: String((e && e.message) || e).slice(0, 100) };
      }
    })(),
    // ── DORONGAN iPos DARI PC ──────────────────────────────────────────
    // Sumber kebenaran TENTANG DATA, bukan tentang koneksi. `umurDetik` besar
    // berarti PC berhenti mengirim — beda hal dari "bot mati".
    // Tidak memuat token dan tidak memuat isi data.
    push: {
      // `aktif:false` berarti PUSH_TOKEN belum diisi -> endpoint menolak semua.
      aktif: pushGudang.aktif(),
      cp: pushGudang.status('cp'),
      nk: pushGudang.status('nk'),
      kefa: pushGudang.status('kefa'),
      // Bukti PC MENJEMPUT pesanan laporan tanggal lampau. Tanpa ini,
      // "PC hidup" dan "PC menjemput pesanan" tidak bisa dibedakan dari luar.
      jemput: (() => {
        const hasil = {};
        const j = webApp._jemput || {};
        for (const t of ['cp', 'nk', 'kefa']) {
          const x = j[t];
          hasil[t] = x
            ? { jumlah: x.jumlah, umurDetik: Math.max(0, Math.round((Date.now() - x.terakhir) / 1000)) }
            : { jumlah: 0, umurDetik: null };
        }
        return hasil;
      })(),
    },
  });
});

webApp.use(express.json({ limit: '10mb' }));
webApp.use(express.urlencoded({ extended: true, limit: '10mb' }));

// ── PENERIMA DORONGAN iPos ───────────────────────────────────────────────
// PC (sumber data) mengirim ke sini lewat HTTPS publik. Tidak ada sambungan
// yang harus dijaga: kalau kiriman gagal, PC mengulang. Inilah yang membuat
// iPos "tidak pernah putus" — tidak ada tunnel yang bisa mati, tidak ada
// relay yang bisa timeout.
//
// WAJIB setelah express.json: tanpa itu req.body kosong dan setiap kiriman
// ditolak sebagai "items harus array tidak kosong" — kegagalan yang
// membingungkan karena terlihat seperti kesalahan data.
webApp.post('/api/ipos/push', (req, res) => {
  const hasil = pushGudang.terima(req.body, req.get('x-push-token'));
  if (hasil.status === 200) {
    const b = hasil.body;
    console.log('[PUSH] ' + b.toko + '/' + b.jenis + ' diterima: ' +
      (b.jumlah == null ? 'laporan' : b.jumlah + ' item'));
  } else if (hasil.status === 401 || hasil.status === 503) {
    // Kegagalan konfigurasi: laporkan sekali, jangan banjiri log.
    if (!webApp._pushPeringatan || Date.now() - webApp._pushPeringatan > 60000) {
      webApp._pushPeringatan = Date.now();
      console.warn('[PUSH] ditolak: ' + hasil.body.err);
    }
  }
  res.status(hasil.status).json(hasil.body);
});

/**
 * PC MENJEMPUT PESANAN LAPORAN.
 *
 * KENAPA ARAHNYA "JEMPUT", BUKAN SERVER MEMINTA
 * ---------------------------------------------
 * Railway tidak bisa menjangkau iPos di toko (CGNAT), dan PC tidak bisa
 * dijangkau dari luar. Jadi server tidak mungkin "memerintah" PC. Yang bisa
 * dilakukan: server menaruh pesanan, dan PC — yang punya jalur ke iPos —
 * menjemputnya sendiri secara berkala. Tidak ada koneksi masuk ke PC, jadi
 * tidak ada yang perlu dijaga tetap hidup.
 *
 * Dipakai untuk laporan TANGGAL LAMPAU (mis. marketplace CP 14/11/2026).
 * Laporan hari ini tetap lewat jalur dorongan biasa.
 */
webApp.get('/api/ipos/perlu', (req, res) => {
  const tokenDikirim = req.get('x-push-token') || req.query.token;
  if (!pushGudang.aktif()) {
    return res.status(503).json({ ok: false, err: 'PUSH_TOKEN belum diisi di server' });
  }
  const tokenSah = String(process.env.PUSH_TOKEN || '');
  if (!tokenSah || String(tokenDikirim || '') !== tokenSah) {
    return res.status(401).json({ ok: false, err: 'token salah' });
  }
  const toko = String(req.query.toko || '').toLowerCase();
  if (!toko) return res.status(400).json({ ok: false, err: 'toko wajib diisi' });
  // Penghitung penjemputan: bukti bahwa PC benar-benar menjemput pesanan.
  // Tanpa ini, "PC hidup" dan "PC menjemput pesanan" tidak bisa dibedakan dari
  // luar — dan fitur laporan tanggal lampau akan tampak rusak tanpa sebab.
  if (!webApp._jemput) webApp._jemput = {};
  const kini = Date.now();
  const j = webApp._jemput[toko] || { jumlah: 0, terakhir: 0 };
  j.jumlah++;
  j.terakhir = kini;
  webApp._jemput[toko] = j;
  const daftar = pushGudang.jemputPermintaan(toko);
  res.json({ ok: true, toko, permintaan: daftar });
});

// ── ANTREAN NOTA: DIBACA & DIKIRIM OLEH PC ──────────────────────────────
//
// KENAPA HARUS LEWAT PC
// ---------------------
// Tujuan nota adalah share Windows `\\100.125.99.99\E\...`. Bot berjalan di
// container Linux, dan di Linux path UNC bukan path absolut — jadi sapuan di
// sisi bot TIDAK AKAN PERNAH berhasil. Nota masuk antrean dan menumpuk di
// volume selamanya, sementara pesan ke pengguna menjanjikan "akan dipindahkan
// otomatis ke folder share".
//
// Arahnya sama seperti laporan tanggal lampau: server tidak bisa menjangkau
// jaringan toko, jadi PC yang menjemput. Tiga endpoint di bawah adalah sisi
// server dari jalur itu. Tanpa ketiganya, janji di pesan itu bohong.
//
// Token: sama dengan PUSH_TOKEN, karena hanya agen PC yang boleh memakainya.

/** Validasi token jalur jemput. Mengembalikan true bila boleh lanjut. */
function tokenJemputSah(req) {
  const dikirim = req.get('x-push-token') || req.query.token;
  const sah = String(process.env.PUSH_TOKEN || '');
  if (!sah) return { ok: false, status: 503, err: 'PUSH_TOKEN belum diisi di server' };
  if (String(dikirim || '') !== sah) return { ok: false, status: 401, err: 'token salah' };
  return { ok: true };
}

/** Catat aktivitas jemput nota supaya /health bisa membuktikannya. */
function catatJemputNota(jenis) {
  if (!webApp._notaJemput) webApp._notaJemput = { daftar: 0, isi: 0, selesai: 0, terakhir: 0 };
  webApp._notaJemput[jenis]++;
  webApp._notaJemput.terakhir = Date.now();
}

/** Daftar nota yang menunggu dikirim ke share. */
webApp.get('/api/ipos/nota', (req, res) => {
  const t = tokenJemputSah(req);
  if (!t.ok) return res.status(t.status).json({ ok: false, err: t.err });
  const notaMod = require('./boot/nota-simpan');
  const dir = path.join(CONFIG.paths.storage, 'nota-gagal');
  const daftar = notaMod.daftarAntrean(dir);
  // Penghitung ini yang membedakan "PC hidup" dari "PC benar-benar menjemput
  // nota". Tanpa itu, antrean yang tidak pernah tersapu terlihat sama saja
  // dengan antrean yang sedang kosong.
  catatJemputNota('daftar');
  notaTertunda = daftar.length;
  res.json({ ok: true, jumlah: daftar.length, nota: daftar });
});

/** Isi satu nota (byte mentah) supaya PC bisa menuliskannya ke share. */
webApp.get('/api/ipos/nota/isi', (req, res) => {
  const t = tokenJemputSah(req);
  if (!t.ok) return res.status(t.status).json({ ok: false, err: t.err });
  const notaMod = require('./boot/nota-simpan');
  const nama = String(req.query.nama || '');
  // Nama divalidasi ulang di sini: query string adalah masukan dari luar, dan
  // `path.join` akan menelusuri `..` bila nama tidak disaring.
  if (!nama || notaMod.namaAman(nama) !== nama) {
    return res.status(400).json({ ok: false, err: 'nama nota tidak sah' });
  }
  const jalur = path.join(CONFIG.paths.storage, 'nota-gagal', nama);
  let isi;
  try {
    isi = fs.readFileSync(jalur);
  } catch (e) {
    return res.status(404).json({ ok: false, err: 'nota tidak ada di antrean' });
  }
  catatJemputNota('isi');
  res.setHeader('content-type', 'application/octet-stream');
  res.setHeader('content-length', isi.length);
  res.end(isi);
});

/**
 * Hapus nota dari antrean SETELAH PC memastikan nota benar-benar tersimpan.
 *
 * Sengaja dipisah dari endpoint isi: nota hanya boleh hilang dari antrean bila
 * tulis ke share sudah terbukti berhasil. Kalau pengiriman dan penghapusan
 * digabung, koneksi yang putus di tengah bisa menghapus nota yang belum sampai.
 */
webApp.post('/api/ipos/nota/selesai', (req, res) => {
  const t = tokenJemputSah(req);
  if (!t.ok) return res.status(t.status).json({ ok: false, err: t.err });
  const notaMod = require('./boot/nota-simpan');
  const nama = String((req.body && req.body.nama) || '');
  const hasil = notaMod.hapusDariAntrean(path.join(CONFIG.paths.storage, 'nota-gagal'), nama);
  if (!hasil.ok) return res.status(400).json({ ok: false, err: hasil.error });
  catatJemputNota('selesai');
  const sisa = notaMod.daftarAntrean(path.join(CONFIG.paths.storage, 'nota-gagal')).length;
  notaTertunda = sisa;
  notaTertundaTerakhir = new Date().toISOString();
  log.info('NOTA', `Antrean: ${nama} dipindahkan ke folder share oleh PC (sisa ${sisa})`);

  // Balas agen PC DULU. Agen menunggu balasan ini sebelum lanjut ke nota
  // berikutnya; menahan balasan demi mengirim pesan Telegram akan memperlambat
  // seluruh antrean hanya untuk sesuatu yang tidak ia butuhkan.
  res.json({ ok: true, sisa });

  // ── BERI TAHU PENGIRIM FOTO: notanya SUDAH masuk folder ────────────────
  // Sampai di sini nota benar-benar sudah tertulis di share (agen hanya
  // memanggil endpoint ini setelah tulis ke share terbukti berhasil). Itulah
  // momen yang ditunggu pengguna, dan sebelumnya TIDAK diberitahukan sama
  // sekali: foto diterima, lalu diam.
  const meta = hasil.meta || null;
  const chatTujuan = meta && meta.chatId ? String(meta.chatId) : '';
  if (chatTujuan) {
    const folderTujuan = meta.tujuan ? path.basename(String(meta.tujuan)) : '';
    const umurMs = meta.waktu ? (Date.now() - new Date(meta.waktu).getTime()) : null;
    const lamaTeks = (Number.isFinite(umurMs) && umurMs >= 0) ? formatLama(umurMs) : null;
    // Dikirim tanpa ditunggu: kegagalan Telegram tidak boleh menggagalkan
    // pemindahan nota yang sudah berhasil.
    void bot.sendMessage(chatTujuan,
      '📁 *NOTA BERHASIL MASUK FOLDER*\n' + GARIS_TEBAL +
      `\n🔖 ${escapeMd(nama)}` +
      (folderTujuan ? `\n📂 ${escapeMd(folderTujuan)}` : '') +
      (lamaTeks ? `\n⚡ Selesai dalam ${lamaTeks} sejak foto dikirim` : '') +
      '\n\n✅ Berkas sudah ada di folder share toko.',
      { parse_mode: 'Markdown' }
    ).catch((e) => {
      log.warn('NOTA', 'Notifikasi "masuk folder" gagal: ' + (e && e.message ? e.message : String(e)));
    });
  }
});

webApp.use(session({
  secret: CONFIG.sessionSecret,
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 7 * 24 * 60 * 60 * 1000, secure: false, httpOnly: true },
  name: 'botSession',
}));

webApp.set('trust proxy', 1);

// Suppress MemoryStore warning
const _origWarn = console.warn;
console.warn = function(...args) {
  const msg = args.join(' ');
  if (msg.includes('MemoryStore') || msg.includes('connect.session')) return;
  _origWarn.apply(console, args);
};

function requireLogin(req, res, next) {
  if (req.session && req.session.loggedIn) return next();
  res.redirect('/login');
}

const loginAttempts = {};

// ── ENHANCED CHAT LOG STORAGE ──

const CHAT_LOG = [];
const MAX_CHAT_LOG = 1000;

function addChatLog(userId, userName, username, messageText, messageType, direction = 'incoming') {
  const entry = {
    id: Date.now() + '_' + Math.random().toString(36).substr(2, 5),
    userId: String(userId),
    userName: userName || 'Unknown',
    username: username || '-',
    message: String(messageText || '').substring(0, 500),
    type: messageType || 'text',
    direction: direction,
    timestamp: Date.now(),
    date: getJamSekarang(),
    fullDate: getTanggalIndonesia(),
  };
  
  CHAT_LOG.push(entry);
  if (CHAT_LOG.length > MAX_CHAT_LOG) CHAT_LOG.shift();
  
  // Update STATS juga
  STATS.recentChats.push({
    userId: entry.userId, name: entry.userName,
    message: entry.message.substring(0, 100), type: entry.type, time: entry.timestamp,
  });
  if (STATS.recentChats.length > 100) STATS.recentChats.shift();
}

// Override trackChat untuk juga log ke CHAT_LOG
const _origTrackChat = trackChat;
function trackChat(userId, message, type = 'text') {
  STATS.chats++;
  STATS.users.add(String(userId));
  if (type === 'voice') STATS.voiceNotes++;
  if (type === 'photo') STATS.photos++;
  if (type === 'ai') STATS.aiQueries++;
  
  const nama = KONTAK[String(userId)] || 'User';
  addChatLog(userId, nama, '', message, type, 'incoming');
}

// ── CSS STYLES ──

const DASHBOARD_CSS = `
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: 'Segoe UI', Arial, sans-serif; background: #0f0f1a; color: #e0e0e0; }
  
  .navbar { background: linear-gradient(135deg, #667eea, #764ba2); padding: 15px 30px; display: flex; justify-content: space-between; align-items: center; position: sticky; top: 0; z-index: 100; box-shadow: 0 4px 15px rgba(0,0,0,0.3); }
  .navbar h1 { font-size: 20px; color: white; }
  .navbar a { color: white; text-decoration: none; padding: 8px 16px; border-radius: 8px; background: rgba(255,255,255,0.15); font-size: 14px; }
  .navbar a:hover { background: rgba(255,255,255,0.25); }
  .nav-links { display: flex; gap: 10px; align-items: center; }
  
  .container { max-width: 1400px; margin: 0 auto; padding: 20px; }
  
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 15px; margin: 20px 0; }
  .stat { background: #1a1a2e; padding: 20px; border-radius: 12px; text-align: center; border-left: 4px solid #667eea; transition: transform 0.2s; }
  .stat:hover { transform: translateY(-3px); }
  .stat h2 { margin: 0; color: #4ade80; font-size: 28px; }
  .stat p { margin: 5px 0 0; color: #888; font-size: 12px; }
  
  .section { background: #1a1a2e; border-radius: 12px; padding: 20px; margin: 20px 0; box-shadow: 0 4px 15px rgba(0,0,0,0.2); }
  .section h2 { color: #667eea; margin-bottom: 15px; font-size: 18px; }
  
  .tabs { display: flex; gap: 5px; margin-bottom: 15px; flex-wrap: wrap; }
  .tab { padding: 8px 16px; border-radius: 8px; background: #16213e; color: #888; cursor: pointer; border: none; font-size: 13px; transition: all 0.2s; }
  .tab:hover { background: #1e3a5f; color: white; }
  .tab.active { background: #667eea; color: white; }
  
  .search-bar { display: flex; gap: 10px; margin-bottom: 15px; flex-wrap: wrap; }
  .search-bar input, .search-bar select { padding: 10px 14px; border-radius: 8px; border: 2px solid #2a2a4a; background: #16213e; color: white; font-size: 13px; outline: none; }
  .search-bar input:focus, .search-bar select:focus { border-color: #667eea; }
  .search-bar input { flex: 1; min-width: 200px; }
  .search-bar select { min-width: 120px; }
  .search-bar button { padding: 10px 20px; background: #667eea; color: white; border: none; border-radius: 8px; cursor: pointer; font-size: 13px; }
  .search-bar button:hover { background: #5a6fd6; }
  
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th { background: #0f3460; color: #667eea; padding: 12px 10px; text-align: left; position: sticky; top: 60px; font-size: 12px; text-transform: uppercase; letter-spacing: 0.5px; }
  td { padding: 10px; border-bottom: 1px solid #1e1e3a; vertical-align: top; }
  tr:hover { background: #16213e; }
  
  .badge { display: inline-block; padding: 3px 8px; border-radius: 12px; font-size: 11px; font-weight: bold; }
  .badge-text { background: #1e3a5f; color: #60a5fa; }
  .badge-voice { background: #1e3a2e; color: #4ade80; }
  .badge-photo { background: #3a2e1e; color: #fbbf24; }
  .badge-command { background: #3a1e3a; color: #c084fc; }
  .badge-ai { background: #1e2e3a; color: #22d3ee; }
  .badge-incoming { background: #1a3a1a; color: #4ade80; }
  .badge-outgoing { background: #1a1a3a; color: #60a5fa; }
  
  .msg-text { max-width: 400px; word-wrap: break-word; line-height: 1.4; }
  .msg-text .highlight { background: #667eea33; padding: 1px 4px; border-radius: 3px; }
  
  .user-info { display: flex; flex-direction: column; gap: 2px; }
  .user-name { font-weight: bold; color: #e0e0e0; }
  .user-id { font-size: 11px; color: #666; font-family: monospace; }
  .user-username { font-size: 11px; color: #888; }
  
  .time-info { display: flex; flex-direction: column; gap: 2px; font-size: 12px; }
  .time-date { color: #888; }
  .time-clock { color: #4ade80; font-weight: bold; font-family: monospace; }
  
  .pagination { display: flex; justify-content: center; gap: 5px; margin-top: 15px; flex-wrap: wrap; }
  .pagination a { padding: 8px 14px; border-radius: 8px; background: #16213e; color: #888; text-decoration: none; font-size: 13px; }
  .pagination a:hover { background: #1e3a5f; color: white; }
  .pagination a.active { background: #667eea; color: white; }
  
  .empty { text-align: center; padding: 40px; color: #666; }
  .member-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(250px, 1fr)); gap: 10px; }
  .member-card { background: #16213e; padding: 12px; border-radius: 8px; border-left: 3px solid #667eea; }
  .member-card .name { font-weight: bold; color: #e0e0e0; }
  .member-card .id { font-size: 11px; color: #888; font-family: monospace; }
  .member-card .role { font-size: 11px; color: #4ade80; }
  
  .refresh-info { text-align: center; padding: 10px; color: #666; font-size: 12px; }
  
  @media (max-width: 768px) {
    .container { padding: 10px; }
    .grid { grid-template-columns: repeat(2, 1fr); gap: 8px; }
    .stat { padding: 12px; }
    .stat h2 { font-size: 22px; }
    .navbar h1 { font-size: 16px; }
    .msg-text { max-width: 200px; }
    th, td { padding: 6px 4px; font-size: 11px; }
  }
`;

// ── ROUTES ──

webApp.get('/', (req, res) => {
  res.send(`<html><head><title>${escapeHtml(CONFIG.appName)}</title>
<style>body{font-family:Arial;background:linear-gradient(135deg,#667eea,#764ba2);min-height:100vh;display:flex;align-items:center;justify-content:center;margin:0}
.box{background:white;padding:50px;border-radius:20px;box-shadow:0 20px 60px rgba(0,0,0,0.3);text-align:center;max-width:600px}
h1{color:#667eea}.stat{display:inline-block;margin:10px;padding:15px;background:#f5f5f5;border-radius:10px;min-width:100px}
.stat b{color:#667eea;font-size:24px}a{color:#667eea;font-weight:bold}</style></head>
<body><div class="box"><h1>🤖 ${escapeHtml(CONFIG.appName)}</h1>
<p>📱 Bot: <a href="https://t.me/${escapeHtml(CONFIG.botUsername)}" target="_blank">@${escapeHtml(CONFIG.botUsername)}</a></p>
<div><div class="stat"><b>${DATA_BARANG.length}</b><br>📦 Barang</div>
<div class="stat"><b>${MEMBERS.length}</b><br>👥 Members</div>
<div class="stat"><b>${STATS.chats}</b><br>💬 Chats</div></div>
<p><a href="/login">🔐 Login Dashboard</a></p></div></body></html>`);
});

webApp.get('/login', (req, res) => {
  const error = req.query.error ? '<p style="color:red;margin-top:10px">❌ Username atau password salah</p>' : '';
  res.send(`<html><head><title>Login</title><style>body{font-family:Arial;background:linear-gradient(135deg,#667eea,#764ba2);min-height:100vh;display:flex;align-items:center;justify-content:center;margin:0}
.box{background:white;padding:40px;border-radius:20px;width:350px}h2{color:#667eea}
input{width:100%;padding:12px;margin:8px 0;border:2px solid #e0e0e0;border-radius:8px;box-sizing:border-box;font-size:14px}
input:focus{border-color:#667eea;outline:none}
button{width:100%;padding:12px;background:linear-gradient(135deg,#667eea,#764ba2);color:white;border:none;border-radius:8px;font-weight:bold;cursor:pointer;font-size:14px}
button:hover{opacity:0.9}</style></head>
<body><div class="box"><h2>🔐 Admin Login</h2><form method="POST" action="/login">
<input name="username" placeholder="Username" required><input name="password" type="password" placeholder="Password" required>
<button>Login</button></form>${error}</div></body></html>`);
});

webApp.post('/login', (req, res) => {
  const ip = req.ip || '';
  const now = Date.now();
  if (!loginAttempts[ip]) loginAttempts[ip] = { count: 0, firstAttempt: now };
  if (now - loginAttempts[ip].firstAttempt > 15 * 60 * 1000) loginAttempts[ip] = { count: 0, firstAttempt: now };
  
  if (loginAttempts[ip].count >= 5) {
    // ★ ALERT ADMIN kalau ada brute force!
    if (CONFIG.adminId && loginAttempts[ip].count === 5) {
      try {
        bot.sendMessage(CONFIG.adminId, 
          `🚨 *SECURITY ALERT*\n\n⚠️ Brute force login attempt!\n🌐 IP: \`${ip}\`\n🕐 ${getJamSekarang()}\n\nAccount temporarily locked.`,
          { parse_mode: 'Markdown' }
        );
      } catch(e) {}
    }
    return res.status(429).send('<h1>⛔ Too Many Attempts</h1>');
  }
  
  if (req.body.username === CONFIG.dashboardUser && req.body.password === CONFIG.dashboardPass) {
    loginAttempts[ip] = { count: 0, firstAttempt: now };
    req.session.loggedIn = true;
    log.info('LOGIN', `✅ Success from IP: ${ip}`);
    return res.redirect('/dashboard');
  }
  
  loginAttempts[ip].count++;
  log.warn('LOGIN', `❌ Failed from IP: ${ip} (attempt ${loginAttempts[ip].count})`);
  res.redirect('/login?error=1');
});

// ── MAIN DASHBOARD ──

webApp.get('/dashboard', requireLogin, (req, res) => {
  const uptime = Math.floor(process.uptime());
  const uptimeStr = `${Math.floor(uptime/3600)}j ${Math.floor((uptime%3600)/60)}m`;
  const top10 = Object.entries(STATS.topSearches).sort((a,b) => b[1]-a[1]).slice(0, 10);
  
  res.send(`<html><head><title>Dashboard</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="15">
<style>${DASHBOARD_CSS}</style></head>
<body>
<div class="navbar">
  <h1>📊 ${escapeHtml(CONFIG.appName)}</h1>
  <div class="nav-links">
    <a href="/database">Database</a><a href="/dashboard">📊 Stats</a>
    <a href="/dashboard/chats">💬 Chat Log</a>
    <a href="/dashboard/members">👥 Members</a>
    <a href="/dashboard/searches">🔍 Searches</a>
    <a href="/logout">🚪 Logout</a>
  </div>
</div>
<div class="container">
  <div class="grid">
    <div class="stat"><h2>${STATS.chats}</h2><p>💬 Total Chats</p></div>
    <div class="stat"><h2>${STATS.users.size}</h2><p>👥 Active Users</p></div>
    <div class="stat"><h2>${STATS.searches}</h2><p>🔍 Searches</p></div>
    <div class="stat"><h2>${STATS.aiQueries}</h2><p>🤖 AI Queries</p></div>
    <div class="stat"><h2>${STATS.voiceNotes}</h2><p>🎙️ Voice</p></div>
    <div class="stat"><h2>${STATS.photos}</h2><p>📸 Photos</p></div>
    <div class="stat"><h2>${MEMBERS.length}</h2><p>👥 Members</p></div>
    <div class="stat"><h2>${DATA_BARANG.length}</h2><p>📦 Barang</p></div>
    <div class="stat"><h2>${uptimeStr}</h2><p>⏱️ Uptime</p></div>
  </div>
  
  <div class="section">
    <h2>🔝 Top Searches</h2>
    <table><tr><th>#</th><th>Keyword</th><th>Count</th></tr>
    ${top10.length === 0 ? '<tr><td colspan="3" class="empty">No data</td></tr>' : top10.map((s,i) => `<tr><td>${i+1}</td><td>${escapeHtml(s[0])}</td><td><b>${s[1]}</b></td></tr>`).join('')}
    </table>
  </div>
  
  <div class="section">
    <h2>💬 Recent Chats (Last 20)</h2>
    <table><tr><th>Time</th><th>User</th><th>Type</th><th>Message</th></tr>
    ${CHAT_LOG.slice(-20).reverse().map(c => `<tr>
      <td class="time-info"><span class="time-clock">${escapeHtml(c.date)}</span></td>
      <td class="user-info"><span class="user-name">${escapeHtml(c.userName)}</span><span class="user-id">${escapeHtml(c.userId)}</span></td>
      <td><span class="badge badge-${c.type}">${escapeHtml(c.type)}</span></td>
      <td class="msg-text">${escapeHtml(c.message)}</td>
    </tr>`).join('')}
    </table>
    <p style="text-align:center;margin-top:10px"><a href="/dashboard/chats" style="color:#667eea">Lihat Semua Chat →</a></p>
  </div>
  
  <div class="refresh-info">Auto-refresh 15 detik | ${getJamSekarang()} WITA</div>
</div></body></html>`);
});

// ── CHAT LOG PAGE (FULL) ──

webApp.get('/dashboard/chats', requireLogin, (req, res) => {
  const page = parseInt(req.query.page || '1');
  const search = (req.query.search || '').trim();
  const typeFilter = req.query.type || '';
  const userFilter = req.query.user || '';
  const perPage = 50;
  
  // Filter chat log
  let filtered = [...CHAT_LOG];
  
  if (search) {
    const searchLow = search.toLowerCase();
    filtered = filtered.filter(c => 
      c.message.toLowerCase().includes(searchLow) ||
      c.userName.toLowerCase().includes(searchLow) ||
      c.userId.includes(search) ||
      (c.username && c.username.toLowerCase().includes(searchLow))
    );
  }
  
  if (typeFilter) {
    filtered = filtered.filter(c => c.type === typeFilter);
  }
  
  if (userFilter) {
    filtered = filtered.filter(c => c.userId === userFilter);
  }
  
  // Sort newest first
  filtered.sort((a, b) => b.timestamp - a.timestamp);
  
  // Pagination
  const totalItems = filtered.length;
  const totalPages = Math.ceil(totalItems / perPage) || 1;
  const currentPage = Math.max(1, Math.min(page, totalPages));
  const startIdx = (currentPage - 1) * perPage;
  const pageItems = filtered.slice(startIdx, startIdx + perPage);
  
  // Unique users for filter dropdown
  const uniqueUsers = {};
  CHAT_LOG.forEach(c => {
    if (!uniqueUsers[c.userId]) uniqueUsers[c.userId] = c.userName;
  });
  
  // Build pagination links
  let paginationHtml = '';
  if (totalPages > 1) {
    const params = new URLSearchParams();
    if (search) params.set('search', search);
    if (typeFilter) params.set('type', typeFilter);
    if (userFilter) params.set('user', userFilter);
    
    paginationHtml = '<div class="pagination">';
    if (currentPage > 1) {
      params.set('page', '1');
      paginationHtml += `<a href="/dashboard/chats?${params}">⏮️</a>`;
      params.set('page', String(currentPage - 1));
      paginationHtml += `<a href="/dashboard/chats?${params}">⬅️</a>`;
    }
    
    const startPage = Math.max(1, currentPage - 3);
    const endPage = Math.min(totalPages, currentPage + 3);
    for (let i = startPage; i <= endPage; i++) {
      params.set('page', String(i));
      paginationHtml += `<a href="/dashboard/chats?${params}" class="${i === currentPage ? 'active' : ''}">${i}</a>`;
    }
    
    if (currentPage < totalPages) {
      params.set('page', String(currentPage + 1));
      paginationHtml += `<a href="/dashboard/chats?${params}">➡️</a>`;
      params.set('page', String(totalPages));
      paginationHtml += `<a href="/dashboard/chats?${params}">⏭️</a>`;
    }
    paginationHtml += '</div>';
  }
  
  res.send(`<html><head><title>Chat Log</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>${DASHBOARD_CSS}</style></head>
<body>
<div class="navbar">
  <h1>💬 Chat Log</h1>
  <div class="nav-links">
    <a href="/database">Database</a><a href="/dashboard">📊 Stats</a>
    <a href="/dashboard/chats" style="background:rgba(255,255,255,0.3)">💬 Chats</a>
    <a href="/dashboard/members">👥 Members</a>
    <a href="/logout">🚪</a>
  </div>
</div>
<div class="container">
  <div class="section">
    <h2>💬 Semua Chat (${totalItems} pesan)</h2>
    
    <form method="GET" action="/dashboard/chats" class="search-bar">
      <input name="search" placeholder="🔍 Cari pesan, nama, atau ID..." value="${escapeHtml(search)}">
      <select name="type">
        <option value="">Semua Tipe</option>
        <option value="text" ${typeFilter === 'text' ? 'selected' : ''}>💬 Text</option>
        <option value="voice" ${typeFilter === 'voice' ? 'selected' : ''}>🎙️ Voice</option>
        <option value="photo" ${typeFilter === 'photo' ? 'selected' : ''}>📸 Photo</option>
        <option value="command" ${typeFilter === 'command' ? 'selected' : ''}>⚡ Command</option>
        <option value="ai" ${typeFilter === 'ai' ? 'selected' : ''}>🤖 AI</option>
      </select>
      <select name="user">
        <option value="">Semua User</option>
        ${Object.entries(uniqueUsers).map(([id, nama]) => 
          `<option value="${escapeHtml(id)}" ${userFilter === id ? 'selected' : ''}>${escapeHtml(nama)} (${id})</option>`
        ).join('')}
      </select>
      <button type="submit">🔍 Filter</button>
      <a href="/dashboard/chats" style="padding:10px 16px;background:#16213e;color:#888;border-radius:8px;text-decoration:none;font-size:13px">🔄 Reset</a>
    </form>
    
    <div style="overflow-x:auto">
    <table>
      <tr>
        <th style="width:60px">#</th>
        <th style="width:140px">📅 Waktu</th>
        <th style="width:180px">👤 User</th>
        <th style="width:80px">📎 Tipe</th>
        <th>💬 Pesan</th>
      </tr>
      ${pageItems.length === 0 ? '<tr><td colspan="5" class="empty">Tidak ada chat ditemukan</td></tr>' : 
        pageItems.map((c, i) => {
          const rowNum = startIdx + i + 1;
          const dateObj = new Date(c.timestamp);
          const dateStr = dateObj.toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Makassar' });
          const timeStr = dateObj.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZone: 'Asia/Makassar' });
          
          let msgHtml = escapeHtml(c.message);
          if (search) {
            const regex = new RegExp(`(${search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi');
            msgHtml = msgHtml.replace(regex, '<span class="highlight">$1</span>');
          }
          
          return `<tr>
            <td style="color:#666">${rowNum}</td>
            <td class="time-info">
              <span class="time-date">${dateStr}</span>
              <span class="time-clock">${timeStr}</span>
            </td>
            <td class="user-info">
              <span class="user-name">${escapeHtml(c.userName)}</span>
              <span class="user-id">ID: ${escapeHtml(c.userId)}</span>
              ${c.username && c.username !== '-' ? `<span class="user-username">@${escapeHtml(c.username)}</span>` : ''}
            </td>
            <td><span class="badge badge-${c.type}">${escapeHtml(c.type)}</span></td>
            <td class="msg-text">${msgHtml}</td>
          </tr>`;
        }).join('')
      }
    </table>
    </div>
    
    ${paginationHtml}
    
    <div class="refresh-info">
      Halaman ${currentPage}/${totalPages} | Total ${totalItems} pesan | 
      Log max ${MAX_CHAT_LOG} pesan | ${getJamSekarang()} WITA
    </div>
  </div>
</div></body></html>`);
});

// ── MEMBERS PAGE ──

webApp.get('/dashboard/members', requireLogin, (req, res) => {
  res.send(`<html><head><title>Members</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>${DASHBOARD_CSS}</style></head>
<body>
<div class="navbar">
  <h1>👥 Members</h1>
  <div class="nav-links">
    <a href="/database">Database</a><a href="/dashboard">📊 Stats</a>
    <a href="/dashboard/chats">💬 Chats</a>
    <a href="/dashboard/members" style="background:rgba(255,255,255,0.3)">👥 Members</a>
    <a href="/logout">🚪</a>
  </div>
</div>
<div class="container">
  <div class="section">
    <h2>👥 Members (${MEMBERS.length}/${CONFIG.maxMember})</h2>
    <div class="member-list">
      ${MEMBERS.length === 0 ? '<p class="empty">Belum ada member</p>' :
        MEMBERS.map((id, i) => {
          const nama = KONTAK[id] || 'Unknown';
          const role = isAdmin(id) ? '👑 Admin' : ROLE_LAPORAN.includes(id) ? '📊 Staff' : '✅ Member';
          const chatCount = CHAT_LOG.filter(c => c.userId === id).length;
          return `<div class="member-card">
            <div class="name">${i+1}. ${escapeHtml(nama)}</div>
            <div class="id">ID: ${id}</div>
            <div class="role">${role} | 💬 ${chatCount} chat</div>
          </div>`;
        }).join('')
      }
    </div>
  </div>
  
  ${Object.keys(PENDING).length > 0 ? `
  <div class="section">
    <h2>🔔 Pending Approval (${Object.keys(PENDING).length})</h2>
    <div class="member-list">
      ${Object.entries(PENDING).map(([id, d]) => `
        <div class="member-card" style="border-left-color: #fbbf24">
          <div class="name">${escapeHtml(d.nama)}</div>
          <div class="id">ID: ${id}</div>
          <div class="role">⏳ Pending | @${escapeHtml(d.username || '-')}</div>
        </div>
      `).join('')}
    </div>
  </div>` : ''}
  
  <div class="section">
    <h2>📊 Staff Laporan (${ROLE_LAPORAN.length})</h2>
    ${ROLE_LAPORAN.length === 0 ? '<p class="empty">Belum ada staff laporan</p>' :
      `<div class="member-list">${ROLE_LAPORAN.map(id => `
        <div class="member-card" style="border-left-color: #4ade80">
          <div class="name">${escapeHtml(KONTAK[id] || 'Unknown')}</div>
          <div class="id">ID: ${id}</div>
          <div class="role">📊 Staff Laporan</div>
        </div>
      `).join('')}</div>`
    }
  </div>
</div></body></html>`);
});

// ── SEARCH ANALYTICS PAGE ──

webApp.get('/dashboard/searches', requireLogin, (req, res) => {
  const allSearches = Object.entries(STATS.topSearches).sort((a,b) => b[1]-a[1]);
  
  res.send(`<html><head><title>Search Analytics</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>${DASHBOARD_CSS}</style></head>
<body>
<div class="navbar">
  <h1>🔍 Search Analytics</h1>
  <div class="nav-links">
    <a href="/database">Database</a><a href="/dashboard">📊 Stats</a>
    <a href="/dashboard/chats">💬 Chats</a>
    <a href="/dashboard/searches" style="background:rgba(255,255,255,0.3)">🔍 Searches</a>
    <a href="/logout">🚪</a>
  </div>
</div>
<div class="container">
  <div class="section">
    <h2>🔍 Search Analytics (${allSearches.length} keywords, ${STATS.searches} total)</h2>
    <table>
      <tr><th>#</th><th>Keyword</th><th>Count</th><th>Bar</th></tr>
      ${allSearches.length === 0 ? '<tr><td colspan="4" class="empty">No searches yet</td></tr>' :
        allSearches.slice(0, 100).map((s, i) => {
          const maxCount = allSearches[0][1];
          const barWidth = Math.max(5, Math.floor((s[1] / maxCount) * 200));
          return `<tr>
            <td>${i+1}</td>
            <td><b>${escapeHtml(s[0])}</b></td>
            <td>${s[1]}x</td>
            <td><div style="width:${barWidth}px;height:18px;background:linear-gradient(90deg,#667eea,#764ba2);border-radius:4px"></div></td>
          </tr>`;
        }).join('')
      }
    </table>
  </div>
</div></body></html>`);
});

// ── API ENDPOINTS ──

webApp.get('/api/chats', requireLogin, (req, res) => {
  const limit = parseInt(req.query.limit || '50');
  const offset = parseInt(req.query.offset || '0');
  res.json({
    total: CHAT_LOG.length,
    offset, limit,
    data: CHAT_LOG.slice(-limit - offset, CHAT_LOG.length - offset).reverse(),
  });
});

webApp.get('/api/stats', requireLogin, (req, res) => {
  res.json({
    chats: STATS.chats, users: STATS.users.size, searches: STATS.searches,
    ai: STATS.aiQueries, voice: STATS.voiceNotes, photos: STATS.photos,
    members: MEMBERS.length, barang: DATA_BARANG.length,
    uptime: process.uptime(),
  });
});

// ── Telemetri lag event loop (dibaca /health oleh watchdog) ──
let loopLagMs = 0;
const _lagHist = [];
{
  let terakhir = Date.now();
  const t = setInterval(() => {
    const now = Date.now();
    const lag = Math.max(0, now - terakhir - 500);
    terakhir = now;
    loopLagMs = lag;
    _lagHist.push(lag);
    if (_lagHist.length > 120) _lagHist.shift(); // ~60 detik @500ms
  }, 500);
  if (t.unref) t.unref();
}

// ── Database lokal: riwayat pesan, event, file, sesi, backup, kredensial ──
webApp.get('/database', requireLogin, (req, res) => {
  const tabs = ['messages', 'events', 'files', 'sessions', 'backups', 'outbox', 'tasks', 'credentials'];
  const tab = tabs.includes(String(req.query.tab || '')) ? String(req.query.tab) : 'messages';
  const limit = Math.max(1, Math.min(500, parseInt(req.query.limit || '100', 10) || 100));
  const fmt = (ts) => ts ? new Date(Number(ts)).toLocaleString('id-ID', { timeZone: 'Asia/Makassar' }) : '-';
  const esc = (s) => String(s === undefined || s === null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const st = botDb.stats();
  let rows = '';
  let headers = '';

  if (tab === 'messages') {
    headers = '<th>Waktu</th><th>Arah</th><th>Chat/User</th><th>Tipe</th><th>Isi</th>';
    rows = botDb.recentMessages(limit).map(r => `<tr>
      <td class="time-info">${esc(fmt(r.created_at))}</td>
      <td>${esc(r.direction)}</td>
      <td>${esc(r.chat_id)}${r.user_id ? ' / ' + esc(r.user_id) : ''}</td>
      <td>${esc(r.type)}</td>
      <td class="msg-text">${esc(String(r.text || r.caption || '').slice(0, 500))}</td>
    </tr>`).join('');
  } else if (tab === 'events') {
    headers = '<th>Waktu</th><th>Level</th><th>Kategori</th><th>Pesan</th>';
    rows = botDb.recentEvents(limit).map(r => `<tr>
      <td class="time-info">${esc(fmt(r.ts))}</td>
      <td><span class="badge">${esc(r.level)}</span></td>
      <td>${esc(r.category)}</td>
      <td class="msg-text">${esc(String(r.message || '').slice(0, 700))}</td>
    </tr>`).join('');
  } else if (tab === 'files') {
    headers = '<th>Waktu</th><th>Arah</th><th>Chat</th><th>Nama</th><th>Ukuran</th><th>Status</th><th>Path</th>';
    rows = botDb.recentFiles(limit).map(r => `<tr>
      <td class="time-info">${esc(fmt(r.created_at))}</td>
      <td>${esc(r.direction)}</td>
      <td>${esc(r.chat_id)}</td>
      <td>${esc(r.file_name)}</td>
      <td>${r.size ? (Number(r.size) / 1024).toFixed(1) + ' KB' : '-'}</td>
      <td>${esc(r.status)}</td>
      <td>${r.local_path ? `<a href="/database/file/${r.id}">buka</a>` : '-'}</td>
    </tr>`).join('');
  } else if (tab === 'sessions') {
    headers = '<th>User</th><th>Chat</th><th>Pesan terakhir</th><th>Intent</th><th>Diperbarui</th><th>State</th>';
    rows = botDb.recentSessions(limit).map(r => `<tr>
      <td>${esc(r.user_id)}</td><td>${esc(r.chat_id)}</td>
      <td class="msg-text">${esc(String(r.last_message || '').slice(0, 250))}</td>
      <td>${esc(r.last_intent)}</td><td class="time-info">${esc(fmt(r.updated_at))}</td>
      <td class="msg-text">${esc(String(r.state || '').slice(0, 400))}</td>
    </tr>`).join('');
  } else if (tab === 'backups') {
    headers = '<th>Waktu</th><th>Jenis</th><th>File</th><th>Ukuran</th><th>SHA256</th><th>Status</th>';
    rows = botDb.recentBackups(limit).map(r => `<tr>
      <td class="time-info">${esc(fmt(r.created_at))}</td><td>${esc(r.kind)}</td>
      <td class="msg-text">${esc(r.backup_path)}</td>
      <td>${r.size ? (Number(r.size) / 1048576).toFixed(2) + ' MB' : '-'}</td>
      <td class="msg-text">${esc(String(r.sha256 || '').slice(0, 16))}</td><td>${esc(r.status)}</td>
    </tr>`).join('');
  } else if (tab === 'outbox') {
    headers = '<th>Waktu</th><th>Chat</th><th>Jenis</th><th>Status</th><th>Percobaan</th><th>Error</th><th>Payload</th>';
    rows = botDb.recentOutbox(limit).map(r => `<tr>
      <td class="time-info">${esc(fmt(r.created_at))}</td><td>${esc(r.chat_id)}</td>
      <td>${esc(r.kind)}</td><td>${esc(r.status)}</td><td>${esc(r.attempts)}</td>
      <td class="msg-text">${esc(r.last_error)}</td><td class="msg-text">${esc(String(r.payload || '').slice(0, 350))}</td>
    </tr>`).join('');
  } else if (tab === 'tasks') {
    headers = '<th>Waktu</th><th>User</th><th>Chat</th><th>Aksi</th><th>Status</th><th>Payload</th>';
    rows = botDb.recentTasks(limit).map(r => `<tr>
      <td class="time-info">${esc(fmt(r.created_at))}</td><td>${esc(r.user_id)}</td><td>${esc(r.chat_id)}</td>
      <td>${esc(r.action)}</td><td>${esc(r.status)}</td><td class="msg-text">${esc(String(r.payload || '').slice(0, 350))}</td>
    </tr>`).join('');
  } else if (tab === 'credentials') {

    rows = botDb.recentCredentials(limit).map(r => `<tr>
      <td>${esc(r.name)}</td><td class="msg-text">${esc(r.source_path)}</td>
      <td class="msg-text">${esc(r.backup_path)}</td><td>${esc(r.size)}</td>
      <td class="time-info">${esc(fmt(r.updated_at))}</td><td>${esc(r.note)}</td>
    </tr>`).join('');
  }

  const tabLinks = tabs.map(t => `<a href="/database?tab=${t}" style="${t === tab ? 'background:rgba(255,255,255,0.3)' : ''}">${t}</a>`).join('');
  res.send(`<!doctype html><html><head><meta charset="utf-8"><title>Database Bot</title>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style>${DASHBOARD_CSS}
  table{width:100%;border-collapse:collapse} th,td{padding:8px;border-bottom:1px solid #333;text-align:left;vertical-align:top}
  .msg-text{max-width:520px;word-break:break-word;white-space:pre-wrap}</style></head><body>
  <div class="navbar"><h1>🗄️ Database Lokal</h1><div class="nav-links">
    <a href="/database">Database</a><a href="/dashboard">📊 Stats</a><a href="/dashboard/chats">💬 Chats</a>
    <a href="/database" style="background:rgba(255,255,255,0.3)">🗄️ Database</a>
    <a href="/logout">🚪</a></div></div>
  <div class="container"><div class="section">
    <h2>Ringkasan</h2>
    <p>Pesan: <b>${st.messages || 0}</b> · Sesi: <b>${st.sessions || 0}</b> · Event: <b>${st.events || 0}</b> · File: <b>${st.files || 0}</b> · Outbox: <b>${st.outbox || 0}</b> · Backup: <b>${st.backups || 0}</b></p>
    <p style="color:#888">Database: ${esc(botDb.DB_PATH)} · File: ${esc(botDb.FILES_DIR)}</p>
    <div class="nav-links">${tabLinks}</div>
  </div><div class="section"><h2>${tab} (max ${limit})</h2>
    <table><thead><tr>${headers}</tr></thead><tbody>${rows || '<tr><td colspan="7">Belum ada data</td></tr>'}</tbody></table>
  </div></div></body></html>`);
});

webApp.get('/database/file/:id', requireLogin, (req, res) => {
  const file = botDb.getFile(req.params.id);
  if (!file || !file.local_path) return res.status(404).send('File tidak ditemukan');
  const root = path.resolve(botDb.FILES_DIR) + path.sep;
  const target = path.resolve(file.local_path);
  if (!target.startsWith(root)) return res.status(403).send('Akses ditolak');
  if (!fs.existsSync(target)) return res.status(404).send('File sudah tidak ada di disk');
  // Stream manual: res.download() pernah menggantung di Windows untuk file
  // arsip bot. Pipe + Content-Length eksplisit lebih andal.
  try {
    const st = fs.statSync(target);
    const nama = path.basename(target).replace(/"/g, '');
    res.setHeader('Content-Type', file.mime_type || 'application/octet-stream');
    res.setHeader('Content-Length', st.size);
    res.setHeader('Content-Disposition', `attachment; filename="${nama}"`);
    const stream = fs.createReadStream(target);
    stream.on('error', () => { try { res.destroy(); } catch(e) {} });
    stream.pipe(res);
  } catch (e) {
    res.status(500).send('Gagal membaca file: ' + e.message);
  }
});

webApp.get('/api/db/stats', requireLogin, (req, res) => res.json(botDb.stats()));

// Diagnostik iPos: menjalankan syncStok SUNGGUHAN dari dalam proses bot.
// Dipakai untuk membuktikan apakah kegagalan CP berasal dari state proses ini
// (bukan jaringan). Tidak mengubah data toko selain menyegarkan dari iPos.
// Key tidak pernah dikembalikan.
webApp.get('/api/diag/ipos', requireLogin, async (req, res) => {
  const tk = String(req.query.toko || 'cp').toLowerCase();
  // CP diekspor sebagai fasad modul (fungsi pembungkus), sedangkan instans
  // sebenarnya ada di iposBridge.cp. Diagnostik butuh instans asli agar
  // ujiAmbilItems bisa dipanggil.
  const peta = { cp: (iposBridge && iposBridge.cp) || iposBridge, nk: iposNk, kefa: iposKefa };
  const b = peta[tk];
  if (!b) return res.status(404).json({ error: 'toko tidak dikenal' });
  const hasil = { toko: tk, sebelum: null, sesudah: null, uji: {} };

  const ringkas = (x) => {
    try {
      const s = x.status();
      return { online: s.online, sse: s.sse, total: s.total, umurDetik: s.umurDetik, lastError: s.lastError };
    } catch (e) { return { error: e.message }; }
  };
  hasil.sebelum = ringkas(b);

  // Uji 1: fetch langsung dari proses ini (jalur yang sama dengan ambilItems).
  try {
    const t0 = Date.now();
    const r = await b.ujiAmbilItems();
    hasil.uji.ambilItems = { ok: true, ms: Date.now() - t0, jumlah: r };
  } catch (e) {
    hasil.uji.ambilItems = {
      ok: false,
      ms: null,
      message: String(e && e.message),
      cause: e && e.cause ? (e.cause.code || e.cause.message || String(e.cause)) : null,
      subErrors: e && e.cause && e.cause.errors ? e.cause.errors.map((x) => x.code || x.message) : null,
    };
  }

  // Uji 2: syncStok penuh (verbose agar pesan aslinya tercatat di log).
  try {
    const t0 = Date.now();
    const r = await b.syncStok(DATA_BARANG, { verbose: true });
    hasil.uji.syncStok = { ok: !!r.ok, ms: Date.now() - t0, err: r.err || null, ubah: r.ubah, baru: r.baru, hapus: r.hapus, total: r.total };
  } catch (e) {
    hasil.uji.syncStok = { ok: false, message: String(e && e.message) };
  }

  hasil.sesudah = ringkas(b);
  res.json(hasil);
});

// ─────────────────────────────────────────────────────────────────────────
// AUDIT KESESUAIAN DATA (read-only)
// Membandingkan data yang BOT PAKAI (DATA_BARANG di memori, yaitu yang
// ditampilkan ke user) dengan /api/item-live iPos SAAT ITU JUGA.
// Tujuan: membuktikan ada/tidaknya data basi, bukan mengasumsikannya.
//
// PENTING: item yang TIDAK ADA di DB toko itu (HTTP 404 dari item-live)
// BUKAN data basi — memang barangnya tidak dijual di toko tersebut. Audit
// lama menghitungnya sebagai "gagal" sehingga hasilnya menyesatkan.
// ─────────────────────────────────────────────────────────────────────────
webApp.get('/api/diag/kesesuaian', requireLogin, async (req, res) => {
  const n = Math.max(1, Math.min(50, parseInt(req.query.n || '10', 10) || 10));
  const hanyaToko = String(req.query.toko || '').toLowerCase();
  const peta = { cp: (iposBridge && iposBridge.cp) || iposBridge, nk: iposNk, kefa: iposKefa };
  const daftar = ['cp', 'nk', 'kefa'].filter((tk) => peta[tk] && (!hanyaToko || hanyaToko === tk));
  const hasil = { waktu: Date.now(), jumlahPerToko: n, toko: {} };

  for (const tk of daftar) {
    const b = peta[tk];
    // Sampel diambil dari item yang MEMANG ADA di iPos toko ini (via katalog
    // bridge), bukan sembarang DATA_BARANG. Kalau sampel diambil dari
    // DATA_BARANG, bisa terpilih item milik toko lain yang harga[tk]-nya
    // placeholder — hasilnya "tak-ada-di-toko" padahal bukan masalah.
    let katalogToko = [];
    try {
      katalogToko = await b.ujiAmbilKode ? await b.ujiAmbilKode() : [];
    } catch (e) { katalogToko = []; }
    const milik = DATA_BARANG.filter((d) => d && d.harga && d.harga[tk]
      && (!katalogToko.length || katalogToko.includes(String(d.kode).toUpperCase())));
    const contoh = [];
    if (milik.length) {
      const langkah = Math.max(1, Math.floor(milik.length / n));
      for (let i = 0; i < n && i * langkah < milik.length; i++) contoh.push(milik[i * langkah]);
    }
    const beda = [];
    const tidakAdaDiIpos = [];
    let sama = 0, gagal = 0;
    for (const d of contoh) {
      const kode = String(d.kode);
      try {
        const live = await b.ambilItem(kode);
        if (!live) {
          // ambilItem() = null berarti iPos menjawab 404 (barang memang tidak
          // ada di toko ini) ATAU jaringan gagal. Bedakan lewat satu panggilan
          // langsung: kalau 404 → memang tidak ada (bukan data basi).
          tidakAdaDiIpos.push(kode);
          continue;
        }
        const h = d.harga[tk] || {};
        const selisih = [];
        if (Number(h.ecer) !== Number(live.harga)) selisih.push({ field: 'ecer', bot: h.ecer, ipos: live.harga });
        if (Number(h.ambil) !== Number(live.harga2)) selisih.push({ field: 'ambil', bot: h.ambil, ipos: live.harga2 });
        if (Number(h.stok) !== Number(live.stok)) selisih.push({ field: 'stok', bot: h.stok, ipos: live.stok });
        if (selisih.length) beda.push({ kode, selisih });
        else sama++;
      } catch (e) { gagal++; }
    }
    hasil.toko[tk] = {
      diuji: contoh.length, sama, beda: beda.length,
      tidakAdaDiIpos: tidakAdaDiIpos.length, gagal,
      rincianBeda: beda.slice(0, 20),
      contohTidakAdaDiIpos: tidakAdaDiIpos.slice(0, 10),
      status: b.status ? (() => { const s = b.status(); return { online: s.online, sse: s.sse, total: s.total, umurDetik: s.umurDetik, umurKoneksiDetik: s.umurKoneksiDetik, umurItemDetik: s.umurItemDetik, itemSegar: s.itemSegar, notaTanpaItemDetik: s.notaTanpaItemDetik }; })() : null,
    };
  }
  hasil.ringkasan = Object.fromEntries(Object.entries(hasil.toko).map(([k, v]) => [k, `${v.sama}/${v.diuji} sama, ${v.beda} beda, ${v.tidakAdaDiIpos} tak-ada-di-toko, ${v.gagal} gagal`]));
  // LULUS hanya kalau TIDAK ADA perbedaan nilai dan tidak ada kegagalan nyata.
  hasil.lulus = Object.values(hasil.toko).every((v) => v.beda === 0 && v.gagal === 0);
  res.json(hasil);
});

webApp.get('/api/db/:table', requireLogin, (req, res) => {
  const limit = Math.max(1, Math.min(500, parseInt(req.query.limit || '100', 10) || 100));
  const map = {
    messages: () => botDb.recentMessages(limit),
    events: () => botDb.recentEvents(limit),
    files: () => botDb.recentFiles(limit),
    sessions: () => botDb.recentSessions(limit),
    backups: () => botDb.recentBackups(limit),
    outbox: () => botDb.recentOutbox(limit),
    tasks: () => botDb.recentTasks(limit),
    credentials: () => botDb.recentCredentials(limit),
  };
  if (!map[req.params.table]) return res.status(404).json({ error: 'tabel tidak dikenal' });
  res.json({ table: req.params.table, limit, data: map[req.params.table]() });
});

webApp.get('/api/selftest/ocr', requireLogin, async (req, res) => {
  // Self-test OCR end-to-end: render gambar sintetis berisi angka yang sudah
  // diketahui, kirim ke provider vision, lalu bandingkan hasil bacanya.
  // Hanya membaca; tidak menulis data toko/nota.
  const expected = '15741500';
  const t0 = Date.now();
  try {
    const sharp = require('sharp');
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="260">
      <rect width="900" height="260" fill="#ffffff"/>
      <text x="24" y="60" font-family="Arial" font-size="34" fill="#000000">LAPORAN PENJUALAN HARIAN</text>
      <text x="24" y="120" font-family="Arial" font-size="28" fill="#000000">TOTAL TRANSAKSI</text>
      <text x="560" y="120" font-family="Arial" font-size="40" font-weight="bold" fill="#000000">15.741.500</text>
      <text x="24" y="200" font-family="Arial" font-size="26" fill="#333333">Tunai 12.000.000   Debit 3.741.500</text>
    </svg>`;
    const buf = await sharp(Buffer.from(svg)).jpeg({ quality: 92 }).toBuffer();
    const aiText = await analisaGambarBuffer(buf, SCAN_PROMPTS.total_transaksi);
    const digits = String(aiText || '').replace(/[^0-9]/g, '');
    res.json({
      ok: digits.includes(expected),
      expected,
      aiText: String(aiText || '').slice(0, 200),
      digits,
      imageBytes: buf.length,
      ms: Date.now() - t0,
      providers: {
        gemini: !!(CONFIG.geminiKey || CONFIG.geminiKey2 || CONFIG.geminiKey3),
        openrouter: !!CONFIG.openrouterKey,
      },
    });
  } catch (e) {
    res.status(500).json({ ok: false, expected, error: e.message, ms: Date.now() - t0 });
  }
});

webApp.get('/logout', (req, res) => {
  req.session.destroy();
  res.redirect('/');
});

// ── START WEB SERVER ──

const PORT = process.env.PORT || CONFIG.webPort || 3000;
const HOST = '0.0.0.0';

// Penanda port benar-benar dikuasai proses ini. Dipakai sebagai kunci
// single-instance: proses kedua TIDAK boleh ikut polling Telegram.
// Dideklarasikan di awal modul agar tidak ada risiko TDZ pada poller.
const server = webApp.listen(PORT, HOST, () => {
  webServerListening = true;
  console.log('═'.repeat(60));
  console.log(`🌐 Web Dashboard READY`);
  console.log(`🌐 Listening: ${HOST}:${PORT}`);
  console.log(`🌐 Local: http://localhost:${PORT}`);
  console.log('═'.repeat(60));

  // Beri tahu admin bila volume TIDAK persisten. Ini kondisi paling berbahaya
  // di Railway: bot tampak sehat, tapi semua data akan hilang saat redeploy.
  if (!volumeOk && CONFIG.adminId) {
    Promise.resolve()
      .then(() => bot.sendMessage(CONFIG.adminId,
        '⚠️ *VOLUME TIDAK PERSISTEN*\n\n'
        + escapeMd(volumeAlasan) + '\n\n'
        + 'Semua riwayat chat, sesi, file, dan backup akan HILANG saat redeploy.\n'
        + 'Perbaiki: pasang volume Railway dan mount ke folder data.',
        { parse_mode: 'Markdown' }))
      .catch(() => {});
  }

  // Mulai sapuan antrean nota: kirim ulang nota yang tadi gagal masuk share.
  try { mulaiSapuanNota(); } catch (e) { log.warn('NOTA', 'sapuan antrean tidak dimulai: ' + e.message); }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    // KUNCI SINGLE-INSTANCE. Dulu hanya di-log sehingga proses kedua tetap
    // hidup dan ikut getUpdates dengan token yang sama -> Telegram 409
    // Conflict berulang dan pesan user bisa hilang. Port 3001 dipegang
    // proses lain berarti instance itu yang sah: proses ini harus keluar.
    log.error('WEB', `Port ${PORT} sudah dipakai instance lain - proses ini keluar (cegah poller ganda/409)`);
    try { console.error('🛑 EADDRINUSE: keluar agar tidak ada dua poller Telegram.'); } catch (e) {}
    process.exit(2);
    return;
  }
  log.error('WEB', 'Server error: ' + err.message);
});
// ════════════════════════════════════════════════════════════════
//   39. ERROR HANDLERS & GRACEFUL SHUTDOWN
// ════════════════════════════════════════════════════════════════

let isShuttingDown = false;

// Polling error handler - jangan crash, biarkan auto-retry
let pollingConflictTimer = null;
let pollingRecoveryTimer = null;
let pollingRestartInProgress = false;
let telegramPollingStartedAt = 0;
const pollingErrorBuckets = new Map();

function schedulePollingRecovery(reason, delayOverride) {
  if (isShuttingDown || pollingRestartInProgress || pollingRecoveryTimer || pollingConflictTimer) return;
  if (telegramPollErrorStreak < 2) return;
  const delay = delayOverride || Math.min(15000, 3000 * Math.max(1, telegramPollErrorStreak - 1));
  pollingRecoveryTimer = setTimeout(async () => {
    pollingRecoveryTimer = null;
    if (isShuttingDown || telegramPollErrorStreak === 0) return;
    pollingRestartInProgress = true;
    try {
      log.warn('POLLING', `Recovery ${reason}: ${telegramPollErrorStreak} error berturut-turut, restart polling...`);
      // Batalkan long-poll yang sedang berjalan (hard-destroy socket).
      await hentikanPollingMandiri('Polling recovery');
      // Telegram butuh waktu melepas long-poll lama di sisi server. Harus
      // lebih lama dari params.timeout (25 dtk) agar tidak 409 Conflict.
      await new Promise(r => setTimeout(r, 20000));
      telegramPollErrorStreak = 0;
      await mulaiPollingMandiri();
      log.info('POLLING', 'Polling dipulihkan setelah error jaringan');
    } catch (e) {
      log.error('POLLING', 'Recovery gagal: ' + e.message);
      // Beri jeda panjang: restart beruntun hanya memperbanyak 409.
      telegramPollErrorStreak = 0;
      telegramPollingStartedAt = Date.now();
    } finally {
      // Cooldown: jangan biarkan self-heal/error berikutnya restart lagi
      // sebelum poll pertama selesai.
      const cooldown = setTimeout(() => { pollingRestartInProgress = false; }, 30000);
      if (cooldown.unref) cooldown.unref();
    }
  }, delay);
  if (pollingRecoveryTimer.unref) pollingRecoveryTimer.unref();
}

bot.on('polling_error', (err) => {
  const msg = err.message || err.code || String(err);
  const bucket = `${err.code || ''}:${msg.slice(0, 80)}`;
  const now = Date.now();
  const prior = pollingErrorBuckets.get(bucket) || 0;
  const networkError = /(ETIMEDOUT|ECONNRESET|EFATAL|ESOCKETTIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|network socket disconnected|TLS connection|502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout)/i.test(msg);
  // Error jaringan TIDAK langsung restart polling. Library sudah retry sendiri;
  // restart manual terlalu cepat justru membuat dua long-poll (409 Conflict).
  if (now - prior < 60000) return;
  pollingErrorBuckets.set(bucket, now);
  
  // Error 409 = conflict (ada bot lain running / webhook aktif)
  if (msg.includes('409') || msg.includes('Conflict')) {
    log.error('POLLING', '⚠️ Bot conflict! Restart polling dalam 30 detik...');
    telegramPollErrorStreak = Math.max(telegramPollErrorStreak, 2);
    schedulePollingRecovery('conflict', 30000);
    return;
  }
  
  // Error network: auto-retry, tetapi setelah beberapa kegagalan berturut-turut
  // reset koneksi polling agar tidak menggantung.
  if (networkError) {
    // Satu timeout jaringan bukan kegagalan bot; jangan kotori error log.
    // WARN hanya bila sudah beruntun (butuh perhatian).
    const line = `Network error (${telegramPollErrorStreak}x): ` + msg.substring(0, 100);
    if (telegramPollErrorStreak >= 3) log.warn('POLLING', line);
    else log.info('POLLING', line + ' - retry otomatis');
    return;
  }
  
  log.error('POLLING', msg);
});

bot.on('error', (err) => log.error('BOT', err.message || String(err)));
bot.on('webhook_error', (err) => log.error('WEBHOOK', err.message || String(err)));

// ── Keluar dengan aman setelah error fatal: PM2/watchdog akan menghidupkan ulang bersih ──
let isFatalExiting = false;
async function fatalExit(konteks, err) {
  if (isFatalExiting) return;
  isFatalExiting = true;
  log.error('SYSTEM', `${konteks}: ` + (err && err.message ? err.message : String(err)));
  if (err && err.stack) console.error(err.stack);
  try {
    // Coba emergency backup, tapi jangan pernah menggantung proses
    await Promise.race([emergencyBackup(), new Promise(r => setTimeout(r, 10000))]);
  } catch(e) {}
  console.error('🛑 Proses keluar agar PM2 menghidupkan ulang bersih...');
  process.exit(1);
}

// Jangan crash hanya karena parent/console menutup pipe (mis. task restart).
process.stdout.on('error', (err) => { if (err && err.code === 'EPIPE') return; });
process.stderr.on('error', (err) => { if (err && err.code === 'EPIPE') return; });

// Uncaught errors - log, backup singkat, lalu keluar (hindari proses zombie)
process.on('uncaughtException', (err) => {
  if (err && err.code === 'EPIPE') { log.warn('SYSTEM', 'EPIPE diabaikan (console/parent tertutup)'); return; }
  fatalExit('Uncaught', err);
});

process.on('unhandledRejection', (reason) => {
  if (reason && reason.code === 'EPIPE') { log.warn('SYSTEM', 'EPIPE rejection diabaikan'); return; }
  log.error('SYSTEM', 'Unhandled Rejection: ' + String(reason));
});

// ── Self-heal polling: pulihkan dalam hitungan detik, tanpa menunggu watchdog 2 menit ──
let pollingHealBusy = false;
const pollingHealTimer = setInterval(() => {
  if (isShuttingDown || isFatalExiting || pollingHealBusy) return;
  let hidup = true;
  try { hidup = bot.isPolling(); } catch (e) { hidup = false; }
  if (hidup) return;
  if (!telegramPollingStartedAt || Date.now() - telegramPollingStartedAt < 30000) return;
  pollingHealBusy = true;
  try {
    log.warn('POLLING', 'Loop poller berhenti - start ulang...');
    mulaiPollingMandiri().catch((e) => log.error('POLLING', 'Gagal start ulang poller: ' + e.message));
  } finally {
    pollingHealBusy = false;
  }
}, 30000);
if (pollingHealTimer.unref) pollingHealTimer.unref();

// Startup 6 detik: proses baru bisa saja masih memakai token yang sama.
// Beri jeda supaya long-poll proses lama (maks 25 dtk) lepas dulu -> hindari
// 409 Conflict tepat setelah restart.
setTimeout(() => {
  if (isShuttingDown) return;
  mulaiPollingMandiri().catch((e) => log.error('POLLING', 'Gagal start polling awal: ' + e.message));
}, 6000);

// Inisialisasi data lokal setelah polling hidup. Dibuat bertahap agar startup
// Telegram tidak tertunda oleh VACUUM/impor log, dan tidak menumpuk dalam satu
// detik (host RAM kecil -> hindari stall event loop).
setTimeout(() => { try { backupEnvSecaraAman(); } catch (e) {} }, 20000);
setTimeout(() => { try { imporLogLama(); } catch (e) {} }, 45000);
setTimeout(() => { try { backupDataLokal(); } catch (e) {} }, 70000);
setTimeout(() => { resumeOutbox(); }, 6000);
const dbBackupTimer = setInterval(() => backupDataLokal(), 6 * 60 * 60 * 1000);
if (dbBackupTimer.unref) dbBackupTimer.unref();

process.on('exit', () => {
  try { botDb.backupDatabase(30); } catch(e) {}
  try { botDb.close(); } catch(e) {}
});

// Graceful shutdown function
async function gracefulShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  
  console.log(`\n👋 Received ${signal}, shutting down gracefully...`);
  
  try {
    // 1. Stop polling DULU agar tidak conflict saat restart
    console.log('🛑 Stopping bot polling...');
    try { await bot.stopPolling('Shutdown'); } catch(e) {}
    console.log('✅ Bot polling stopped');
    
    // 2. SIMPAN DATA LOKAL LEBIH DULU (paling penting - cepat & tidak boleh gagal)
    console.log('💾 Saving data...');
    if (sesiSaveTimer) clearTimeout(sesiSaveTimer);
    try { saveJSON(CONFIG.paths.sesi, SESI); } catch(e) {}
    try { saveJSON(CONFIG.paths.soShared, SO_SHARED); } catch(e) {}
    console.log('✅ Data saved');
    
    // 3. Close web server
    if (server) {
      console.log('🛑 Closing web server...');
      await new Promise((resolve) => { server.close(resolve); setTimeout(resolve, 3000); });
      console.log('✅ Web server closed');
    }
    
    // 4. Flush pending GitHub saves (dengan batas waktu agar tidak menggantung)
    console.log('🔄 Flushing GitHub saves...');
    try {
      await Promise.race([flushGitHubSaves(), new Promise(r => setTimeout(r, 15000))]);
    } catch(e) {}
    
    // 5. Emergency backup SO ke admin (batas waktu; PM2 kill_timeout = 10s utk stop)
    console.log('🚨 Emergency backup SO data...');
    try {
      await Promise.race([emergencyBackup(), new Promise(r => setTimeout(r, 5000))]);
    } catch(e) {}
    
    console.log('👋 Goodbye!\n');
    process.exit(0);
  } catch(err) {
    console.error('❌ Error during shutdown:', err.message);
    process.exit(1);
  }
}

// Listen ke berbagai signal shutdown
process.on('SIGINT', () => gracefulShutdown('SIGINT'));   // Ctrl+C
process.on('SIGTERM', () => gracefulShutdown('SIGTERM')); // graceful process-manager/container stop
process.on('SIGHUP', () => gracefulShutdown('SIGHUP'));   // Terminal close

console.log('═'.repeat(60));
// Start auto-backup SO ke admin
if (CONFIG.adminId) {
  startAutoBackup();
  log.info('BACKUP', `✅ Auto-backup SO aktif, target admin: ${CONFIG.adminId}`);
} else {
  log.warn('BACKUP', '⚠️ Admin ID belum diset, auto-backup DISABLED');
}
console.log('🚀 Bot polling started...');
console.log(`📱 Test: https://t.me/${CONFIG.botUsername}`);
console.log('═'.repeat(60));
console.log('');
