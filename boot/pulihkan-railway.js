'use strict';
/**
 * PULIHKAN / PINDAH AKUN RAILWAY — satu perintah, idempoten.
 *
 *   node boot/pulihkan-railway.js <mode>
 *
 * Mode:
 *   cek         tampilkan keadaan sekarang (tanpa mengubah apa pun)
 *   pulihkan    unggah isi volume backup ke volume aktif + set 28 env var
 *   pindah      (sama dengan pulihkan) untuk project/akun Railway BARU
 *
 * KENAPA ADA
 * ----------
 * 18 Des 2026 bot pindah dari akun genjiopenminded (trial habis, project tidak
 * bisa deploy lagi) ke workspace Rizal. Data 468 MB di volume lama TIDAK bisa
 * diselamatkan (backup volume butuh Pro, `volume files` butuh deployment aktif,
 * tidak ada API transfer volume). Supaya kejadian itu TIDAK terulang:
 *
 *   - isi volume sekarang di-backup ke SRV KEFA  : C:\BOT-TELEGRAM-\backup-migrasi\
 *   - 28 env var disimpan di SRV (ACL admin-only): C:\BOT-TELEGRAM-\backup-migrasi\env-railway.json
 *   - skrip ini memulihkan keduanya ke project Railway mana pun yang sedang aktif
 *
 * ATURAN KESELAMATAN
 * ------------------
 *   - TIDAK PERNAH mencetak nilai env/rahasia (hanya nama + panjang).
 *   - TIDAK PERNAH menghapus isi volume tujuan sebelum menulis (menimpa nama
 *     yang sama; berkas lain dibiarkan).
 *   - TIDAK PERNAH menyalakan bot lokal (tidak menyentuh index.js).
 *   - Semua langkah idempoten: aman dijalankan berulang.
 *
 * PEMAKAIAN
 * ---------
 *   railway login --browserless
 *   railway link --project <PROJECT_ID> --service kefa-bot --environment production
 *   railway volume add --mount-path /data        (kalau belum ada volume)
 *   node boot/pulihkan-railway.js cek
 *   node boot/pulihkan-railway.js pulihkan
 *   railway up --ci                              (deploy sesudah env + volume siap)
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const NODE = process.execPath;
const ROOT = path.join(__dirname, '..');
const BACKUP = path.join(ROOT, 'backup-migrasi');
const ZIP = path.join(BACKUP, 'backup-volume-20261216.zip');
const MANIFEST = path.join(BACKUP, 'backup-volume-20261216_manifest.tsv');
const ENVFILE = path.join(BACKUP, 'env-railway.json');
const TMP = path.join(require('os').tmpdir(), 'pulihkan-railway-' + Date.now());

function jalan(args, opsi) {
  const r = spawnSync('railway', args, { encoding: 'utf8', timeout: 900000, windowsHide: true, shell: true, ...(opsi || {}) });
  return { status: r.status, out: r.stdout || '', err: r.stderr || '' };
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function bacaManifest() {
  const baris = fs.readFileSync(MANIFEST, 'utf8').split(/\r?\n/).filter(Boolean);
  const out = [];
  for (const b of baris.slice(1)) {
    const [rel, size, sha] = b.split('\t');
    out.push({ rel, size: Number(size), sha });
  }
  return out;
}

function cek() {
  console.log('=== CEK KEADAAN ===');
  console.log('backup zip    :', fs.existsSync(ZIP) ? (fs.statSync(ZIP).size + ' byte') : 'TIDAK ADA');
  console.log('manifest      :', fs.existsSync(MANIFEST) ? (bacaManifest().length + ' berkas') : 'TIDAK ADA');
  console.log('env-railway   :', fs.existsSync(ENVFILE) ? (Object.keys(JSON.parse(fs.readFileSync(ENVFILE, 'utf8'))).length + ' kunci') : 'TIDAK ADA');

  const st = jalan(['status']);
  console.log('--- railway status ---');
  console.log(st.out.split(/\r?\n/).filter(l => /Project|Environment|kefa-bot|volume|status:|url:/i.test(l)).join('\n'));

  const vol = jalan(['volume', 'list', '--json']);
  const a = vol.out.indexOf('{');
  const b = vol.out.lastIndexOf('}');
  if (a >= 0) {
    try {
      const j = JSON.parse(vol.out.slice(a, b + 1));
      const aktif = (j.volumes || []).filter(v => !v.isPendingDeletion);
      console.log('--- volume aktif ---');
      for (const v of aktif) console.log('  ' + v.id + ' | ' + v.name + ' | svc=' + v.serviceName + ' | ' + v.sizeMB + ' MB');
    } catch (_) { /* abaikan */ }
  }
}

function pulihkan() {
  for (const f of [ZIP, MANIFEST, ENVFILE]) {
    if (!fs.existsSync(f)) { console.error('HILANG: ' + f); process.exit(1); }
  }

  // 1. ekstrak backup ke folder sementara
  console.log('=== 1/4 EKSTRAK BACKUP ===');
  fs.mkdirSync(TMP, { recursive: true });
  const ex = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    'Expand-Archive -LiteralPath "' + ZIP + '" -DestinationPath "' + TMP + '" -Force'], { encoding: 'utf8', timeout: 600000, windowsHide: true });
  if (ex.status !== 0) { console.error('gagal ekstrak: ' + (ex.stderr || '').slice(0, 300)); process.exit(1); }
  console.log('  diekstrak ke', TMP);

  // 2. verifikasi sha256 setiap berkas terhadap manifest
  console.log('=== 2/4 VERIFIKASI HASH ===');
  const daftar = bacaManifest();
  let cocok = 0, beda = 0;
  for (const d of daftar) {
    const p = path.join(TMP, d.rel);
    if (!fs.existsSync(p)) { beda++; console.error('  HILANG: ' + d.rel); continue; }
    const buf = fs.readFileSync(p);
    if (buf.length === d.size && sha256(buf) === d.sha) cocok++; else { beda++; console.error('  BEDA: ' + d.rel); }
  }
  console.log('  cocok=' + cocok + ' | beda=' + beda);
  if (beda > 0) { console.error('BATAL: backup rusak, jangan lanjut.'); process.exit(1); }

  // 3. cari volume aktif
  console.log('=== 3/4 UNGGAH ISI VOLUME ===');
  const vol = jalan(['volume', 'list', '--json']);
  const a = vol.out.indexOf('{');
  const b = vol.out.lastIndexOf('}');
  if (a < 0) { console.error('tidak bisa baca daftar volume'); process.exit(1); }
  const j = JSON.parse(vol.out.slice(a, b + 1));
  const aktif = (j.volumes || []).filter(v => !v.isPendingDeletion && v.serviceName);
  if (aktif.length !== 1) {
    console.error('volume aktif harus tepat 1, ketemu ' + aktif.length + '. Bereskan dulu (railway volume list).');
    process.exit(1);
  }
  const volId = aktif[0].id;
  console.log('  volume tujuan: ' + aktif[0].name + ' (' + volId + ')');

  // unggah per direktori/berkas tingkat atas (CLI tidak bisa unggah banyak sekaligus)
  const akar = new Set();
  for (const d of daftar) {
    const bagian = d.rel.split('/');
    akar.add(bagian.length > 1 ? bagian[0] : d.rel);
  }
  let gagal = 0;
  for (const nama of Array.from(akar).sort()) {
    const lokal = path.join(TMP, nama);
    const remote = '/' + nama;
    const up = jalan(['volume', 'files', '-v', volId, 'upload', lokal, remote, '--json']);
    if (up.status === 0) console.log('  OK   ' + remote);
    else { gagal++; console.error('  GAGAL ' + remote + ' :: ' + (up.err || '').split(/\r?\n/).filter(l => l && !/Select a volume|CategoryInfo|FullyQualified|^At line:|^\s*\+|Config as Code|Migrate:/.test(l)).slice(0, 2).join(' ')); }
  }
  if (gagal > 0) console.warn('PERINGATAN: ' + gagal + ' item gagal diunggah. Ulangi perintah ini (idempoten).');

  // 4. pasang env var
  console.log('=== 4/4 PASANG ENV VAR ===');
  const env = JSON.parse(fs.readFileSync(ENVFILE, 'utf8'));
  let okVar = 0, gagalVar = 0;
  for (const k of Object.keys(env)) {
    const r = spawnSync('railway', ['variable', 'set', k, '--stdin', '--skip-deploys'], {
      input: String(env[k]), encoding: 'utf8', timeout: 120000, windowsHide: true, shell: true,
    });
    if (r.status === 0) okVar++; else { gagalVar++; console.error('  GAGAL set ' + k + ' (panjang ' + String(env[k]).length + ')'); }
  }
  console.log('  env terpasang=' + okVar + ' | gagal=' + gagalVar);

  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) { /* abaikan */ }

  console.log('');
  console.log('SELESAI. Langkah berikutnya:');
  console.log('  1. railway up --ci            (deploy)');
  console.log('  2. buka https://<domain>/health  pastikan status OK, volumeOk true, polling true');
  console.log('  3. arahkan PUSH_URL agen di SRV ke domain baru (boot\\push-agen.env) lalu restart task BCODE-JAGA-PUSH');
  console.log('  4. HAPUS bot lokal / poller kedua bila ada (dua poller = Telegram 409)');
}

const mode = (process.argv[2] || 'cek').toLowerCase();
if (mode === 'cek') cek();
else if (mode === 'pulihkan' || mode === 'pindah') pulihkan();
else { console.log('mode tidak dikenal. pakai: cek | pulihkan | pindah'); process.exit(2); }
