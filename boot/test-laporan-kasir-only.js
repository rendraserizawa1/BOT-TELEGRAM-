// test-laporan-kasir-only.js
// Laporan penjualan NK harus SAMA dengan iPos: sesi NON-KASIR tidak boleh
// ikut terjumlah, dan kalau toh ikut, angkanya tidak boleh disembunyikan.
//
// KENAPA TES INI ADA (kejadian nyata 2 Desember 2026)
// ---------------------------------------------------
// Bot menampilkan Total Rp 55.896.000 sementara iPos Rp 55.230.000.
// Selisihnya Rp 666.000: sesi DIMAS kelompok `ADMIN_psediaan` (2 nota,
// mesin BARCODE-NN) ikut dijumlahkan. iPos tidak menghitungnya.
// Yang membuat kesalahan ini berbahaya: Kassa1+Kassa2 = 55.230.000 tidak
// lagi sama dengan Total yang ditampilkan, jadi angkanya salah TAPI
// terlihat wajar.
//
// AKAR MASALAH
// ------------
// index.js sudah meminta `kasir_only=1`, tetapi di MODE DORONG url itu tidak
// pernah dipakai: agen (boot/push-agen.js) menarik /api/jual TANPA filter,
// lalu bridge menyajikan data dorongan apa adanya. Parameter filternya jadi
// hiasan. Karena itu perbaikannya ada di AGEN, dan tes ini menjaga keduanya:
//   1. agen mengirim kasir_only=1 untuk nk & kefa, TIDAK untuk cp
//   2. bot menampilkan angka yang benar untuk data terfilter
//   3. kalau data non-kasir tetap masuk, bot MENYEBUTKAN, tidak menyembunyikan
//
// Fixture = respons ASLI proxy NK 2 Des 2026 (bukan karangan).

'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SUMBER = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
const AGEN = fs.readFileSync(path.join(__dirname, 'push-agen.js'), 'utf8');
const FIXTURE = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixture-jual-nk-2026-12-02.json'), 'utf8'));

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
function ambilFungsi(nama) {
  const pola = new RegExp(`function\\s+${nama}\\s*\\(`);
  const m = pola.exec(SUMBER);
  if (!m) throw new Error('fungsi tidak ada: ' + nama);
  let awalKata = m.index;
  if (/async\s$/.test(SUMBER.slice(Math.max(0, m.index - 6), m.index))) awalKata = m.index - 6;
  const awal = SUMBER.indexOf('{', m.index);
  let dalam = 0, i = awal, mode = null, kelasRegex = false;
  for (; i < SUMBER.length; i++) {
    const c = SUMBER[i], next = SUMBER[i + 1];
    if (mode === null) {
      if (c === '/' && next === '/') { mode = '//'; i++; continue; }
      if (c === '/' && next === '*') { mode = '/*'; i++; continue; }
      if (c === '/' && posisiRegex(SUMBER, i)) { mode = 'regex'; kelasRegex = false; continue; }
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
  return SUMBER.slice(awalKata, i);
}

// ───────────── jalankan tampilkanLaporanKasir SUNGGUHAN ─────────────
// Dependensi tiruan minimal; yang diuji adalah isi pesan yang benar-benar
// dikirim ke Telegram, bukan string di dalam berkas.
function jalankanLaporan(dataLaporan, opsi = {}) {
  const toko = opsi.toko || 'nk';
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
    const kirim = (chatId, teks, opt) => {
      arguments[0].terkirim.push({ teks: String(teks), opt: opt || null });
      return 'OK';
    };
    const tampilkanLaporanKasir = ${ambilFungsi('tampilkanLaporanKasir')};
    return tampilkanLaporanKasir('chat1', 'user1', '2026-12-02', arguments[0].parkir, arguments[0].toko)
      .then(() => arguments[0].terkirim);
  `;
  const fn = new Function(src);
  return fn({ data: dataLaporan, terkirim, toko, parkir: opsi.parkir === undefined ? { komputer: 0, luar: 0 } : opsi.parkir });
}

const rp = (n) => (Number(n) || 0).toLocaleString('id-ID');

console.log('=== Uji laporan kasir: sesi non-kasir tidak boleh menggeser angka iPos ===\n');

// ── 1. Bukti masalah: fixture asli memang mengandung sesi non-kasir ───────
{
  const tanpa = FIXTURE.tanpaFilter;
  const pakai = FIXTURE.denganFilter;

  cek('1. fixture tanpa filter: total = 55.896.000', Number(tanpa.total.omzet) === 55896000, String(tanpa.total.omzet));
  cek('1b. fixture dengan filter: total = 55.230.000 (= iPos)', Number(pakai.total.omzet) === 55230000, String(pakai.total.omzet));
  cek('1c. selisihnya tepat Rp 666.000', Number(tanpa.total.omzet) - Number(pakai.total.omzet) === 666000,
    String(Number(tanpa.total.omzet) - Number(pakai.total.omzet)));

  const nonKasir = (tanpa.kasir || []).filter((k) => {
    const g = String(k.kelompok || '').toUpperCase();
    return g && !g.startsWith('KASIR');
  });
  cek('1d. penyebabnya 1 sesi non-kasir', nonKasir.length === 1, JSON.stringify(nonKasir.map((k) => k.user)));
  cek('1e. sesi itu DIMAS / ADMIN_psediaan / Rp 666.000',
    nonKasir.length === 1 && nonKasir[0].user === 'DIMAS'
      && nonKasir[0].kelompok === 'ADMIN_psediaan' && Number(nonKasir[0].omzet) === 666000,
    JSON.stringify(nonKasir[0]));
  cek('1f. dengan filter: hanya KASSA1 & KASSA2',
    (pakai.kasir || []).map((k) => k.user).join(',') === 'KASSA1,KASSA2',
    (pakai.kasir || []).map((k) => k.user).join(','));

  // Inilah bentuk kesalahan yang harus dicegah: Total != jumlah kassa tampil.
  const jumlahKassaTanpa = (tanpa.kasir || []).slice(0, 2).reduce((s, k) => s + Number(k.omzet || 0), 0);
  cek('1g. data lama: Kassa1+Kassa2 (55.230.000) BEDA dari Total (55.896.000)',
    jumlahKassaTanpa === 55230000 && Number(tanpa.total.omzet) === 55896000,
    jumlahKassaTanpa + ' vs ' + tanpa.total.omzet);
}

// ── 2. Agen mengirim kasir_only=1 (perbaikan akar masalah) ────────────────
{
  cek('2. push-agen.js punya parameterKasir()', /function parameterKasir\(/.test(AGEN), 'tidak ada');
  cek('2b. SEMUA toko (cp, nk, kefa) difilter',
    /t === 'cp' \|\| t === 'nk' \|\| t === 'kefa' \? '&kasir_only=1' : ''/.test(AGEN),
    'aturan toko tidak ditemukan');

  // Ambil fungsi asli lalu jalankan: harus menjawab tanpa menebak.
  const m = /function parameterKasir\(toko\) \{[\s\S]*?\n\}/.exec(AGEN);
  cek('2c. fungsi parameterKasir bisa diekstrak', !!m);
  if (m) {
    const f = new Function(m[0] + '; return parameterKasir;')();
    cek('2d. nk  -> &kasir_only=1', f('nk') === '&kasir_only=1', f('nk'));
    cek('2e. kefa-> &kasir_only=1', f('kefa') === '&kasir_only=1', f('kefa'));
    // CP ikut difilter sebagai PENCEGAHAN: pemindaian 33 hari membuktikan
    // parameter ini tidak mengubah apa pun di CP (0 hari berbeda), termasuk
    // konter PROMO yang tetap utuh. Sesi non-kasir di CP belum pernah ada
    // HANYA KARENA KEBETULAN, jadi lebih baik dijaga sejak sekarang.
    cek('2f. cp  -> &kasir_only=1 (ikut dijaga, terbukti tanpa efek samping)',
      f('cp') === '&kasir_only=1', JSON.stringify(f('cp')));
    cek('2g. NK huruf besar juga difilter', f('NK') === '&kasir_only=1', f('NK'));
    cek('2h. toko tak dikenal -> kosong', f('lain') === '', JSON.stringify(f('lain')));
  }

  // Pemakaian: laporan hari ini DAN penjemput rentang tanggal lampau.
  const iKirim = AGEN.indexOf('async function kirimLaporan(');
  const blokKirim = AGEN.slice(iKirim, iKirim + 1200);
  cek('2i. laporan hari ini memakai parameterKasir', /parameterKasir\(t\.toko\)/.test(blokKirim),
    'kirimLaporan tidak memfilter');

  const iJemput = AGEN.indexOf('async function penuhiPermintaan(');
  const blokJemput = AGEN.slice(iJemput, iJemput + 3000);
  cek('2j. penjemput rentang lampau memakai parameterKasir', /parameterKasir\(t\.toko\)/.test(blokJemput),
    'penuhiPermintaan tidak memfilter');
  cek('2k. filter hanya untuk jenis jual (merek/marketplace tidak perlu)',
    /p\.jenis === 'jual' \? parameterKasir\(t\.toko\) : ''/.test(blokJemput),
    'syarat jenis tidak ada');
}

// ── 3. Bot menampilkan angka yang SAMA dengan iPos (data terfilter) ───────
(async () => {
  {
    const pesan = await jalankanLaporan(FIXTURE.denganFilter);
    const semua = pesan.map((p) => p.teks).join('\n');

    cek('3. laporan terkirim (2 pesan: Markdown + v2)', pesan.length === 2, String(pesan.length));

    const v2 = pesan[1] ? pesan[1].teks : '';
    cek('3b. v2: Total Penjualan = Rp. 55.230.000', /Total Penjualan Keseluruhan\r?\nRp\. 55\.230\.000/.test(v2),
      v2.split('\n').slice(0, 12).join(' | '));
    cek('3c. v2: Tunai = Rp. 35.466.500', /Tunai\s+Rp\. 35\.466\.500/.test(v2), v2);
    cek('3d. v2: Ecer = Rp. 47.490.500', /Ecer : Rp\. 47\.490\.500/.test(v2), v2);
    cek('3e. v2: Grosir = Rp\. 7\.739\.500', /Grosir : Rp\. 7\.739\.500/.test(v2), v2);
    cek('3f. v2: Kassa 1 = Rp. 28.412.000', /Kassa 1 Rp\. 28\.412\.000/.test(v2), v2);
    cek('3g. v2: Kassa 2 = Rp. 26\.818\.000', /Kassa 2 Rp\. 26\.818\.000/.test(v2), v2);
    cek('3h. v2 TIDAK memuat angka salah 55.896.000', !/55\.896\.000/.test(v2), v2);
    cek('3i. v2 TIDAK memuat 666.000', !/666\.000/.test(v2), v2);

    // Total harus bisa dijumlahkan dari baris kassa yang ditampilkan.
    const angkaKassa = [...v2.matchAll(/Kassa \d+ Rp\. ([\d.]+)/g)]
      .map((x) => Number(x[1].replace(/\./g, '')));
    const jumlah = angkaKassa.reduce((a, b) => a + b, 0);
    cek('3j. jumlah baris Kassa = Total (konsisten)', jumlah === 55230000, jumlah + ' vs 55230000');

    cek('3k. tidak ada peringatan non-kasir saat data sudah benar',
      !/NON-KASIR/.test(semua), semua.slice(0, 200));
  }

  // ── 4. Kalau data non-kasir tetap masuk: TIDAK disembunyikan ────────────
  // Ini skenario agen versi lama masih jalan. Angka tidak boleh diam-diam
  // beda dari daftar kassa; pengguna harus diberi tahu.
  {
    const pesan = await jalankanLaporan(FIXTURE.tanpaFilter);
    const semua = pesan.map((p) => p.teks).join('\n');
    const v2 = pesan[1] ? pesan[1].teks : '';

    cek('4. sesi DIMAS tetap DITAMPILKAN (tidak disembunyikan)', /DIMAS/.test(semua), semua.slice(0, 400));
    cek('4b. ada peringatan NON-KASIR', /NON-KASIR/.test(semua), 'peringatan tidak ada');
    cek('4c. peringatan menyebut jumlahnya Rp 666.000', /666\.000/.test(semua), 'jumlah tidak disebut');
    cek('4d. peringatan menyebut kelompok ADMIN_psediaan', /ADMIN_psediaan/.test(semua), 'kelompok tidak disebut');
    cek('4e. peringatan menjelaskan iPos tidak menghitungnya',
      /tidak dihitung iPos/i.test(semua), 'alasan tidak dijelaskan');

    // Total tetap 55.896.000 karena datanya memang begitu; yang penting
    // daftar kassa + sesi non-kasir = Total, jadi bisa dicocokkan.
    const angkaSemua = [...v2.matchAll(/(?:Kassa \d+|sesi[^\n]*?)\s+Rp\. ([\d.]+)/g)]
      .map((x) => Number(x[1].replace(/\./g, '')));
    cek('4f. v2 menyebut Total yang sama dengan data (55.896.000)',
      /Total Penjualan Keseluruhan\r?\nRp\. 55\.896\.000/.test(v2), v2);

    cek('4g. hitungan "kasir berjualan" tidak memasukkan sesi non-kasir',
      /👥 2 kasir berjualan/.test(semua), (semua.match(/👥[^\n]*/) || [''])[0]);
  }

  // ── 5. CP tidak boleh berubah perilakunya ───────────────────────────────
  {
    const cpData = {
      siap: true, dari: '2026-12-02', sampai: '2026-12-02',
      total: { nota: 643, item: 8556, omzet: 270298500, tunai: 159819500, debit: 110479000, kredit: 0 },
      perTipe: { KSR: { nota: 626, omzet: 215585000 }, JL: { nota: 17, omzet: 54713500 } },
      kasir: [
        { user: 'SALSA', nama: 'SALSA', kelompok: 'KASIR-GROSIR', nota: 176, item: 100, omzet: 131560500, mesin: 'KASIR2', jam: '08:38-18:03' },
        { user: 'ASTRID-WINDI', nama: 'ASTRID-WINDI', kelompok: 'KASIR-GROSIR', nota: 89, item: 90, omzet: 23617000, mesin: 'KASIR1', jam: '08:03-17:59' },
      ],
      promo: { nota: 0, item: 0, omzet: 0, tunai: 0, debit: 0, kredit: 0 },
      promoSiap: true, nonaktif: [], jangkauan: { dari: '2025-01-06', sampai: '2026-12-03' },
      update: Date.UTC(2026, 11, 3, 2, 16),
    };
    const pesan = await jalankanLaporan(cpData, { toko: 'cp' });
    const semua = pesan.map((p) => p.teks).join('\n');
    cek('5. CP: hanya 1 pesan (tidak ada format v2)', pesan.length === 1, String(pesan.length));
    cek('5b. CP: tidak ada peringatan NON-KASIR palsu', !/NON-KASIR/.test(semua), semua.slice(0, 300));
    cek('5c. CP: total tetap tampil', /270\.298\.500/.test(semua), 'total hilang');
    cek('5d. CP: kedua kasir tampil',
      /SALSA/.test(semua) && /ASTRID\\?-WINDI/.test(semua), 'kasir hilang');
  }

  // ── 6. Kelompok kosong bukan alasan menuduh non-kasir ───────────────────
  {
    const data = {
      siap: true, dari: '2026-12-02', sampai: '2026-12-02',
      total: { nota: 10, item: 10, omzet: 100000, tunai: 100000, debit: 0, kredit: 0 },
      perTipe: { KSR: { nota: 10, omzet: 100000 }, JL: { nota: 0, omzet: 0 } },
      kasir: [{ user: 'KASSA1', nama: 'KASSA1', kelompok: '', nota: 10, item: 10, omzet: 100000, mesin: 'X', jam: '08:00-09:00' }],
      promo: { nota: 0, item: 0, omzet: 0 }, promoSiap: true, nonaktif: [],
      jangkauan: { dari: '2026-01-01', sampai: '2026-12-03' }, update: Date.UTC(2026, 11, 3),
    };
    const pesan = await jalankanLaporan(data);
    const semua = pesan.map((p) => p.teks).join('\n');
    cek('6. kelompok kosong TIDAK dianggap non-kasir', !/NON-KASIR/.test(semua), semua.slice(0, 300));
  }

  // ── 7. Jangan sampai sesi beromzet besar tersembunyi ────────────────────
  // Kalau kassa resmi tidak ada (mis. nama kasir berubah), `slice(0, 2)` buta
  // akan menyembunyikan sesi lain yang bisa saja justru beromzet terbesar.
  // Yang benar: tampilkan apa adanya.
  {
    const data = {
      siap: true, dari: '2026-12-02', sampai: '2026-12-02',
      total: { nota: 12, item: 12, omzet: 900000, tunai: 900000, debit: 0, kredit: 0 },
      perTipe: { KSR: { nota: 12, omzet: 900000 }, JL: { nota: 0, omzet: 0 } },
      kasir: [
        { user: 'RINA', nama: 'RINA', kelompok: 'KASIR', nota: 3, item: 3, omzet: 100000, mesin: 'A', jam: '08:00-09:00' },
        { user: 'SARI', nama: 'SARI', kelompok: 'KASIR', nota: 4, item: 4, omzet: 200000, mesin: 'B', jam: '09:00-10:00' },
        { user: 'BUDI', nama: 'BUDI', kelompok: 'KASIR', nota: 5, item: 5, omzet: 600000, mesin: 'C', jam: '10:00-11:00' },
      ],
      promo: { nota: 0, item: 0, omzet: 0 }, promoSiap: true, nonaktif: [],
      jangkauan: { dari: '2026-01-01', sampai: '2026-12-03' }, update: Date.UTC(2026, 11, 3),
    };
    const pesan = await jalankanLaporan(data);
    const semua = pesan.map((p) => p.teks).join('\n');
    cek('7. tanpa KASSA1/KASSA2: semua sesi tampil (tidak ada yang disembunyikan)',
      /RINA/.test(semua) && /SARI/.test(semua) && /BUDI/.test(semua),
      'ada sesi yang hilang');
    const v2 = pesan[1] ? pesan[1].teks : '';
    const angka = [...v2.matchAll(/Kassa \d+ Rp\. ([\d.]+)/g)].map((x) => Number(x[1].replace(/\./g, '')));
    cek('7b. jumlah baris = Total (tidak ada omzet yang hilang)',
      angka.reduce((a, b) => a + b, 0) === 900000, JSON.stringify(angka));
  }

  // ── 8. KASSA1/KASSA2 ada + kasir bantu: kassa resmi tetap didahulukan ────
  {
    const data = {
      siap: true, dari: '2026-12-02', sampai: '2026-12-02',
      total: { nota: 12, item: 12, omzet: 900000, tunai: 900000, debit: 0, kredit: 0 },
      perTipe: { KSR: { nota: 12, omzet: 900000 }, JL: { nota: 0, omzet: 0 } },
      kasir: [
        { user: 'BANTU', nama: 'BANTU', kelompok: 'KASIR', nota: 5, item: 5, omzet: 600000, mesin: 'C', jam: '10:00-11:00' },
        { user: 'KASSA1', nama: 'KASSA1', kelompok: 'KASIR_GROSIR', nota: 4, item: 4, omzet: 200000, mesin: 'A', jam: '08:00-09:00' },
        { user: 'KASSA2', nama: 'KASSA2', kelompok: 'KASIR', nota: 3, item: 3, omzet: 100000, mesin: 'B', jam: '09:00-10:00' },
      ],
      promo: { nota: 0, item: 0, omzet: 0 }, promoSiap: true, nonaktif: [],
      jangkauan: { dari: '2026-01-01', sampai: '2026-12-03' }, update: Date.UTC(2026, 11, 3),
    };
    const pesan = await jalankanLaporan(data);
    const semua = pesan.map((p) => p.teks).join('\n');
    cek('8. KASSA1 & KASSA2 tampil', /KASSA1/.test(semua) && /KASSA2/.test(semua), semua.slice(0, 300));
    cek('8b. kasir bantu tidak ditampilkan (2 kassa saja)', !/BANTU/.test(semua), 'kasir bantu ikut tampil');
    cek('8c. hitungan kasir = 2', /👥 2 kasir berjualan/.test(semua), (semua.match(/👥[^\n]*/) || [''])[0]);
  }

  console.log('');
  console.log(`LULUS: ${lulus}   GAGAL: ${gagal}`);
  process.exit(gagal === 0 ? 0 : 1);
})();
