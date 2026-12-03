# Rencana: Perbaiki Laporan NK Tidak Sama dengan iPos

## Root Cause (SUDAH TERBUKTI DENGAN DATA ASLI)

Bot menampilkan Rp 55.896.000; iPos Rp 55.230.000; selisih Rp 666.000.

Data mentah `/api/jual?dari=2026-12-02&sampai=2026-12-02` dari proxy NK
(`http://100.110.152.33:8080/ipos`):

| Sumber | Total | Kasir yang dihitung |
|---|---|---|
| TANPA `kasir_only` | Rp 55.896.000 | KASSA1, KASSA2, **DIMAS (ADMIN_psediaan, 2 nota, Rp 666.000)** |
| DENGAN `kasir_only=1` | Rp 55.230.000 | KASSA1, KASSA2 — **persis sama dengan iPos** |

Penyebab: sesi **DIMAS** (kelompok `ADMIN_psediaan`, mesin `BARCODE-NN`,
2 nota, 17:15-18:31) ikut terjumlah ke total, tunai, dan Ecer. iPos
mengeluarkannya karena bukan sesi kasir.

Kenapa bot tetap memakainya padahal `index.js` sudah meminta `hanyaKasir`:
`ipos-bridge.ambilLaporanKasir()` menempelkan `&kasir_only=1` ke `url`,
tetapi di MODE DORONG (produksi) `url` itu **tidak pernah dipakai** —
`laporanDorong()` mengembalikan data yang sudah didorong agen. Agen
(`boot/push-agen.js` baris 569) mengambil `/api/jual` **tanpa**
`kasir_only`. Jadi parameter filter jadi hiasan.

CP dan KEFA tidak terpengaruh (tidak punya sesi non-kasir pada 2 Des 2026).

## Perbaikan

1. `boot/push-agen.js` — tambahkan `kasir_only=1` untuk toko cabang (nk, kefa)
   pada setiap tarikan `/api/jual`:
   - `kirimLaporan()` (laporan hari ini)
   - penjemput pesanan rentang (`jalurLaporan`) — untuk tanggal lampau
   - CP **tidak** disentuh (`kasir_only` tidak berlaku / tidak diperlukan).
2. `index.js` — jaring pengaman: bila data dorongan ternyata masih memuat
   sesi non-kasir (kelompok tidak diawali `KASIR`), tampilkan peringatan
   eksplisit agar angka tidak pernah "diam-diam" beda. Angka tidak diubah
   di sini — sumbernya yang diperbaiki.
3. Tes baru `boot/test-laporan-kasir-only.js` yang menjalankan kode asli:
   - agen mengirim `kasir_only=1` untuk nk & kefa, tidak untuk cp
   - bot menampilkan 55.230.000 untuk data terfilter
   - regresi: bila filter hilang, tes GAGAL
4. Deploy Railway + sinkron SRV KEFA (push-agen.js), restart lewat
   Scheduled Task, verifikasi hanya 1 poller & 1 push-agen.

## Catatan
- Data historis di memori Railway ikut sembuh sendiri: setiap deploy
  mengosongkan `simpananRentang`, lalu permintaan pertama memicu
  `mintaRentang` dan agen mengambil ulang dengan filter.
- Laporan hari ini sembuh ≤ 90 detik setelah agen versi baru jalan.
