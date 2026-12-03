# Sesi non-kasir: jaminan untuk SEMUA toko (CP, NK, KEFA)

Tanggal: 2026-12-03
Status: diterapkan

## Masalah

NK 2 Desember 2026: bot menampilkan Total Rp 55.896.000 sementara iPos
Rp 55.230.000. Selisih Rp 666.000 berasal dari sesi **DIMAS**
(`ADMIN_psediaan`, mesin `BARCODE-NN`, 2 nota) yang bukan penjualan kasir
tetapi ikut dijumlahkan.

Yang membuatnya berbahaya: Kassa1 + Kassa2 = Rp 55.230.000 **tidak sama**
dengan Total yang ditampilkan. Angkanya salah tetapi terlihat wajar, sehingga
tidak ada yang menyadari kecuali membandingkan langsung dengan cetakan iPos.

## Seberapa luas masalahnya (bukan sekali kejadian)

Pemindaian 1 November – 3 Desember 2026 pada `/api/jual` tanpa filter:

| Toko | Sesi ditemukan | Sesi non-kasir | Hari terdampak |
|------|----------------|----------------|----------------|
| NK   | KASSA1, KASSA2, DIMAS | 1 (`ADMIN_psediaan`) | **4** (2 Nov, 6 Nov, 7 Nov, 2 Des) |
| CP   | ASTRID-WINDI, SALSA, MARSELINA-RIRIN, TIRSA-TIKA, PROMO | 0 | 0 dari 33 |
| KEFA | KASSA1, KASSA2 | 0 | 0 dari 33 |

Kesimpulan penting: CP dan KEFA bersih **hanya karena kebetulan** — belum ada
admin yang membuat nota di sana. Begitu ada, kesalahan yang sama akan muncul
tanpa peringatan apa pun.

## Akar masalah

`index.js` sudah meminta `hanyaKasir`, tetapi di MODE DORONG (produksi)
`ipos-bridge.ambilLaporanKasir` menempelkan `&kasir_only=1` ke URL yang
`laporanDorong()` tidak pernah pakai. Agen (`boot/push-agen.js`) menarik
`/api/jual` tanpa filter, lalu bridge menyajikan data dorongan apa adanya.
Parameternya menjadi hiasan.

Karena itu perbaikan harus di **agen**, bukan di bridge.

## Perbaikan

### 1. Agen memfilter di SEMUA toko — `boot/push-agen.js`

`parameterKasir(toko)` mengembalikan `&kasir_only=1` untuk `cp`, `nk`, `kefa`.
Dipakai di dua jalur: laporan hari ini (`kirimLaporan`) dan penjemput rentang
tanggal lampau (`penuhiPermintaan`, hanya `jenis === 'jual'`).

Toko yang tidak dikenal tetap tanpa filter → perilaku lama tidak berubah.

**Bukti parameter ini aman untuk CP & KEFA** (bukan asumsi): seluruh isi
respons dibandingkan pada 33 hari — `total` (nota/omzet/tunai/debit/kredit),
`perTipe` (KSR/JL), `promo`, `promoSiap`, dan daftar kasir (user/kelompok/
nota/omzet):

| Toko | Hari diperiksa | Hari berbeda | Sesi non-kasir | Hari ada PROMO |
|------|----------------|--------------|----------------|----------------|
| CP   | 33 | **0** | 0 | 28 (Rp 38.453.500) |
| KEFA | 33 | **0** | 0 | 0 |
| NK   | 33 | 4 (kontrol positif) | 4 | 0 |

CP tetap menampilkan konter PROMO karena sesi `PROMO` berkelompok `KASIR`
sehingga tidak ikut terbuang.

### 2. Jaring pengaman di bot — `index.js`

Kalau sesi non-kasir tetap sampai (mis. agen versi lama masih jalan), angka
**tidak disembunyikan**:

- semua sesi ditampilkan apa adanya → Total selalu bisa dijumlahkan dari daftar
- diberi peringatan `⚠️ N sesi NON-KASIR ikut terhitung (Rp …)` beserta
  nama dan kelompoknya, plus alasan "tidak dihitung iPos"
- ditambahkan angka pembanding
  `✅ Penjualan kasir tanpa non-kasir: Rp … ← angka iPos`
- `👥 N kasir berjualan` tidak lagi menghitung sesi non-kasir
- penjagaan berlaku untuk **ketiga toko** (sebelumnya hanya NK/KEFA)
- `slice(0, 2)` buta dihapus: kalau KASSA1/KASSA2 tidak ada, tampilkan semua
  sesi — jangan menyembunyikan sesi beromzet besar hanya karena namanya
- kelompok kosong **tidak** dianggap non-kasir (info tidak terbaca bukan
  alasan menuduh)

`index.js` juga mengirim `hanyaKasir: true` ke bridge untuk semua toko, agar
jalur bridge (PC lokal) konsisten dengan jalur dorong (produksi).

## Bukti

**Agen sungguhan dijalankan terhadap iPos palsu**, URL yang benar-benar
dikirim direkam: ketiga toko mengirim `kasir_only=1`, tidak ada permintaan
tanpa filter.

**Keluaran dibandingkan pada snapshot data yang sama** (satu kali fetch,
dirender versi lama dan baru):

| Toko | Data | Hasil |
|------|------|-------|
| CP 2026-12-03 | terfilter | IDENTIK (1385 char) |
| CP 2026-12-03 | tanpa filter | IDENTIK (1385 char) |
| CP 2026-12-02 | terfilter | IDENTIK (1414 char) |
| KEFA 2026-12-02 | terfilter | IDENTIK (820 + 341 char) |
| NK 2026-12-02 | tanpa filter | BERUBAH: +1 baris angka iPos (disengaja) |

## Tes

- `boot/test-laporan-sesi-nonkasir-semua-toko.js` — **49/49**, menguji
  ketiga toko lewat `tampilkanLaporanKasir` yang sebenarnya
- `boot/test-laporan-kasir-only.js` — **46/46**, memakai fixture respons ASLI
  proxy NK

Uji mutasi (tes harus GAGAL kalau penjagaan dilepas):

| Mutasi | Kegagalan |
|--------|-----------|
| `parameterKasir` kembali hanya `nk`/`kefa` | 2 |
| deteksi non-kasir kembali hanya NK/KEFA | 5 |
| angka kasir bersih dihapus | 1 |

Suite penuh: **21 gagal** (semuanya lingkungan: tanpa `.env`, `ECONNREFUSED`,
`undici` tidak terpasang, tanpa jaringan), **0 regresi**.

## Catatan

`test-laporan-kasir-only.js` butir 2f sebelumnya menegaskan "cp → kosong".
Ekspektasi itu **sengaja diubah** menjadi "cp → `&kasir_only=1`" karena bukti
33 hari menunjukkan parameter ini tidak berefek di CP. Tes lama yang
menegaskan perilaku lama harus ikut diperbarui, bukan dibiarkan menghalangi
perbaikan.
