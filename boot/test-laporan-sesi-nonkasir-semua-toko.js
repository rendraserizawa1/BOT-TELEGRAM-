// test-laporan-sesi-nonkasir-semua-toko.js
// JAMINAN: sesi NON-KASIR tidak boleh ikut terhitung di SEMUA toko
// (CP, NK, KEFA) — bukan hanya NK/KEFA.
//
// KENAPA TES INI ADA
// ------------------
// Kasus nyata: NK 2 Des 2026 menampilkan Rp 55.896.000 sementara iPos
// Rp 55.230.000 karena sesi DIMAS (ADMIN_psediaan) ikut dijumlahkan.
// Pemindaian riwayat membuktikan ini BUKAN sekali kejadian:
//   NK   : DIMAS muncul di 4 hari berbeda (2 Nov, 6 Nov, 7 Nov, 2 Des)
//   CP   : 32 hari diperiksa, 0 sesi non-kasir (5 sesi, semua KASIR)
//   KEFA : 33 hari diperiksa, 0 sesi non-kasir (2 sesi, semua KASIR)
// Jadi CP/KEFA belum pernah kena HANYA KARENA KEBETULAN: belum ada admin
// yang membuat nota di sana. Begitu ada, bug yang sama akan muncul.
//
// CELAH YANG DITUTUP TES INI
// --------------------------
// Penjagaan sebelumnya hanya aktif untuk NK/KEFA (`isIposCabang`). CP tidak
// dijaga sama sekali: kalau sesi non-kasir muncul di CP, angkanya akan
// membengkak TANPA peringatan apa pun.
//
// YANG DIUJI (perilaku, bukan teks di berkas)
//   A. agen meminta kasir_only=1 untuk KETIGA toko (bukan hanya nk/kefa)
//   B. tiap toko: sesi non-kasir ditampilkan terpisah + diberi peringatan
//   C. tiap toko: sesi non-kasir TIDAK dihitung sebagai "kasir berjualan"
//   D. tiap toko: ada angka total penjualan kasir yang PERSIS (tanpa non-kasir)
//   E. tanpa sesi non-kasir: keluaran CP TIDAK berubah sama sekali
//   F. kelompok kosong / tidak terbaca tidak dituduh non-kasir

'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SUMBER = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
const AGEN = fs.readFileSync(path.join(__dirname, 'push-agen.js'), 'utf8');

let lulus = 0;
let gagal = 0;
const cek = (nama, syarat, detail = '') => {
  if (syarat) { lulus++; console.log('  PASS  ' + nama); }
  else { gagal++; console.log('  FAIL  ' + nama + (detail ? ' -> ' + detail : '')); }
};

// ───────────── ambil fungsi asli dari index.js ─────────────
function posisiRegex(s, idx) {
  for (let j = idx - 1; j >= 0; j--) {
    const ch = s[j];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') continue;
    return '(,=:[!&|?{};+-*%<>~^'.includes(ch);
  }
  return true;
}
function ambilFungsi(nama, src) {
  const pola = new RegExp(`function\\s+${nama}\\s*\\(`);
  const m = pola.exec(src);
  if (!m) throw new Error('fungsi tidak ada: ' + nama);
  let awalKata = m.index;
  if (/async\s$/.test(src.slice(Math.max(0, m.index - 6), m.index))) awalKata = m.index - 6;
  const awal = src.indexOf('{', m.index);
  let dalam = 0, i = awal, mode = null, kelasRegex = false;
  for (; i < src.length; i++) {
    const c = src[i], next = src[i + 1];
    if (mode === null) {
      if (c === '/' && next === '/') { mode = '//'; i++; continue; }
      if (c === '/' && next === '*') { mode = '/*'; i++; continue; }
      if (c === '/' && posisiRegex(src, i)) { mode = 'regex'; kelasRegex = false; continue; }
      if (c === "'" || c === '"' || c === '`') { mode = c; continue; }
      if (c === '{') dalam++;
      else if (c === '}') { dalam--; if (dalam === 0) { i++; break; } }
      continue;
    }
    if (mode === '//') { if (c === '\n') mode = null; continue; }
    if (mode === '/*') { if (c === '*' && next === '/') { mode = null; i++; } continue; }
    if (mode === 'regex') {
      if (c === '\\') { i++; continue; }
      if (c === '[') { kelasRegex = true; continue; }
      if (c === ']') { kelasRegex = false; continue; }
      if (c === '/' && !kelasRegex) mode = null;
      continue;
    }
    if (c === '\\') { i++; continue; }
    if (c === mode) mode = null;
  }
  return src.slice(awalKata, i);
}

// ───────────── jalankan tampilkanLaporanKasir SUNGGUHAN ─────────────
function jalankanLaporan(dataLaporan, toko) {
  const terkirim = [];
  const src = `
    const escapeMd = (s) => String(s == null ? '' : s)
      .replace(/([_*\\[\\]()~\`>#+\\-=|{}.!])/g, '\\\\$1');
    const fmtJml = (n) => String(parseFloat(n) || 0).toLocaleString('id-ID');
    const formatRp = (n) => 'Rp. ' + (parseFloat(n) || 0).toLocaleString('id-ID');
    const emojiNum = (n) => String(n) + '.';
    const GARIS_TEBAL = '====================';
    const ymdLokal = (d) => {
      const t = new Date(Date.UTC(2026, 11, 3));
      t.setUTCDate(t.getUTCDate() + d);
      return t.toISOString().slice(0, 10);
    };
    const labelTanggalYMD = (y) => y;
    const bisaAksesLaporan = () => true;
    const kbLaporanKasir = () => ({ inline_keyboard: [] });
    const kbIsianParkir = () => ({ inline_keyboard: [] });
    const updateSesi = () => {};
    const simpanBackupLaporan = () => {};
    const ambilBackupLaporan = () => null;
    const headerBackup = () => 'BACKUP';
    const peringatanBasiLaporan = () => null;
    const STATUS_TOKO = {};
    const iposNk = { ambilLaporanKasir: async () => arguments[0].data };
    const iposKefa = { ambilLaporanKasir: async () => arguments[0].data };
    const iposBridge = { ambilLaporanKasir: async () => arguments[0].data };
    const bot = { sendChatAction: async () => {} };
    const kirim = (c, teks, opt) => { arguments[0].terkirim.push(String(teks)); return 'OK'; };
    const tampilkanLaporanKasir = ${ambilFungsi('tampilkanLaporanKasir', SUMBER)};
    return tampilkanLaporanKasir('c', 'u', '2026-12-02', { komputer: 0, luar: 0 }, arguments[0].toko)
      .then(() => arguments[0].terkirim);
  `;
  return new Function(src)({ data: dataLaporan, terkirim, toko });
}

// ───────────── pembuat data laporan ─────────────
// angka sengaja sederhana supaya selisihnya bisa diperiksa dengan mata.
const KASIR_A = { user: 'KASSA1', nama: 'KASSA1', kelompok: 'KASIR_GROSIR', nota: 10, item: 10, omzet: 700000, mesin: 'A', jam: '08:00-12:00' };
const KASIR_B = { user: 'KASSA2', nama: 'KASSA2', kelompok: 'KASIR', nota: 5, item: 5, omzet: 300000, mesin: 'B', jam: '08:00-12:00' };
const ADMIN = { user: 'DIMAS', nama: 'DIMAS', kelompok: 'ADMIN_psediaan', nota: 2, item: 2, omzet: 150000, mesin: 'BARCODE-NN', jam: '17:15-18:31' };

function buatLaporan(daftarKasir) {
  const omzet = daftarKasir.reduce((s, k) => s + k.omzet, 0);
  const nota = daftarKasir.reduce((s, k) => s + k.nota, 0);
  const item = daftarKasir.reduce((s, k) => s + k.item, 0);
  return {
    siap: true, dari: '2026-12-02', sampai: '2026-12-02',
    total: { nota, item, omzet, tunai: omzet, debit: 0, kredit: 0 },
    perTipe: {
      KSR: { nota, item, omzet },
      JL: { nota: 0, item: 0, omzet: 0 },
    },
    kasir: daftarKasir,
    promo: { nota: 0, item: 0, omzet: 0, tunai: 0, debit: 0, kredit: 0 },
    promoSiap: true, nonaktif: [],
    jangkauan: { dari: '2026-01-01', sampai: '2026-12-03' },
    update: Date.UTC(2026, 11, 3, 2, 16),
  };
}

const rp = (n) => 'Rp. ' + (Number(n) || 0).toLocaleString('id-ID');

console.log('=== Jaminan: sesi non-kasir tidak ikut terhitung di SEMUA toko ===\n');

// ── A. Agen meminta kasir_only=1 untuk KETIGA toko ────────────────────────
{
  cek('A. push-agen.js punya parameterKasir()', /function parameterKasir\(/.test(AGEN), 'tidak ada');
  const m = /function parameterKasir\(toko\) \{[\s\S]*?\n\}/.exec(AGEN);
  cek('A2. fungsi parameterKasir bisa diekstrak', !!m);
  if (m) {
    const f = new Function(m[0] + '; return parameterKasir;')();
    cek('A3. cp  -> &kasir_only=1 (CP juga harus dijaga)', f('cp') === '&kasir_only=1', JSON.stringify(f('cp')));
    cek('A4. nk  -> &kasir_only=1', f('nk') === '&kasir_only=1', JSON.stringify(f('nk')));
    cek('A5. kefa-> &kasir_only=1', f('kefa') === '&kasir_only=1', JSON.stringify(f('kefa')));
    cek('A6. NK huruf besar juga', f('NK') === '&kasir_only=1', JSON.stringify(f('NK')));
    cek('A7. CP huruf besar juga', f('CP') === '&kasir_only=1', JSON.stringify(f('CP')));
  }
}

(async () => {
  // ── B/C/D. Tiap toko: sesi non-kasir ditangani benar ────────────────────
  const tokoUji = [
    ['cp', 'Central Perabot'],
    ['nk', 'Nasional Kitchen'],
    ['kefa', 'KEFAMENANU'],
  ];

  // Teks pesan Markdown mengandung backslash pelindung (mis. `ADMIN\_psediaan`).
  // Yang dibaca pengguna di Telegram adalah teks TANPA backslash itu, jadi
  // pemeriksaan isi harus memakai bentuk yang sudah "dibersihkan". Kalau tidak,
  // NK/KEFA lolos hanya karena format v2-nya teks polos, padahal pesan
  // Markdown-nya bisa saja tidak menyebut apa pun.
  const bersihkanMarkdown = (s) => String(s).replace(/\\([_*[\]()~`>#+\-=|{}.!])/g, '$1');

  for (const [toko, label] of tokoUji) {
    console.log('\n── toko: ' + toko + ' (' + label + ') ──');
    const data = buatLaporan([KASIR_A, KASIR_B, ADMIN]);
    const pesan = await jalankanLaporan(data, toko);
    const semua = bersihkanMarkdown(pesan.join('\n'));
    // Periksa tiap pesan satu per satu: peringatan harus ada di SETIAP format
    // yang dikirim, bukan hanya di salah satunya.
    const perPesan = pesan.map(bersihkanMarkdown);

    // B. Ditampilkan + diperingatkan (jangan disembunyikan)
    cek(`B-${toko}. sesi DIMAS tetap terlihat`, /DIMAS/.test(semua), 'DIMAS hilang dari laporan');
    cek(`B2-${toko}. ada peringatan NON-KASIR`, /NON-KASIR/.test(semua), 'peringatan tidak ada');
    cek(`B3-${toko}. peringatan menyebut jumlahnya Rp 150.000`, /150\.000/.test(semua), 'jumlah tidak disebut');
    cek(`B4-${toko}. peringatan menyebut kelompoknya`, /ADMIN_psediaan/.test(semua), 'kelompok tidak disebut');
    cek(`B5-${toko}. dijelaskan iPos tidak menghitungnya`, /tidak dihitung iPos/i.test(semua), 'alasan tidak ada');
    cek(`B6-${toko}. peringatan ada di SEMUA format yang dikirim`,
      perPesan.length > 0 && perPesan.every((p) => /NON-KASIR/.test(p)),
      'ada format yang tidak memperingatkan: ' + perPesan.map((p) => /NON-KASIR/.test(p)).join(','));

    // C. Tidak dihitung sebagai kasir berjualan
    cek(`C-${toko}. "kasir berjualan" = 2, bukan 3`, /👥 2 kasir berjualan/.test(semua),
      (semua.match(/👥[^\n]*/) || ['(tidak ada baris)'])[0]);

    // D. Angka total penjualan kasir PERSIS (tanpa non-kasir)
    //    total 1.150.000 − non-kasir 150.000 = 1.000.000
    cek(`D-${toko}. ada total penjualan kasir PERSIS Rp 1.000.000`,
      /1\.000\.000/.test(semua), 'angka kasir bersih tidak muncul');
    cek(`D2-${toko}. angka itu dilabeli jelas sebagai tanpa non-kasir`,
      /(tanpa non-kasir|penjualan kasir)/i.test(semua), 'label tidak jelas');
  }

  // ── E. Tanpa sesi non-kasir: keluaran CP tidak berubah ──────────────────
  console.log('\n── E. tanpa sesi non-kasir (tidak boleh ada perubahan) ──');
  for (const [toko] of tokoUji) {
    const data = buatLaporan([KASIR_A, KASIR_B]);
    const pesan = await jalankanLaporan(data, toko);
    const semua = pesan.join('\n');
    cek(`E-${toko}. tidak ada peringatan NON-KASIR palsu`, !/NON-KASIR/.test(semua), 'peringatan palsu');
    cek(`E2-${toko}. "kasir berjualan" = 2`, /👥 2 kasir berjualan/.test(semua),
      (semua.match(/👥[^\n]*/) || ['(tidak ada)'])[0]);
    cek(`E3-${toko}. total asli tetap tampil (Rp 1.000.000)`, /1\.000\.000/.test(semua), 'total hilang');
  }

  // ── F. Kelompok kosong tidak dituduh non-kasir ──────────────────────────
  console.log('\n── F. kelompok tidak terbaca bukan alasan menuduh ──');
  for (const [toko] of tokoUji) {
    const tanpaKelompok = { ...KASIR_A, kelompok: '' };
    const data = buatLaporan([tanpaKelompok, KASIR_B]);
    const pesan = await jalankanLaporan(data, toko);
    const semua = pesan.join('\n');
    cek(`F-${toko}. kelompok kosong TIDAK dianggap non-kasir`, !/NON-KASIR/.test(semua),
      'salah tuduh');
  }

  // ── G. Toko CP: format v1 saja (tidak berubah) ──────────────────────────
  console.log('\n── G. CP tetap satu pesan (format lama tidak berubah) ──');
  {
    const pesan = await jalankanLaporan(buatLaporan([KASIR_A, KASIR_B]), 'cp');
    cek('G. CP mengirim 1 pesan', pesan.length === 1, String(pesan.length));
  }
  for (const toko of ['nk', 'kefa']) {
    const pesan = await jalankanLaporan(buatLaporan([KASIR_A, KASIR_B]), toko);
    cek(`G2-${toko}. ${toko} mengirim 2 pesan (Markdown + v2)`, pesan.length === 2, String(pesan.length));
  }

  console.log('');
  console.log(`LULUS: ${lulus}   GAGAL: ${gagal}`);
  process.exit(gagal === 0 ? 0 : 1);
})();
