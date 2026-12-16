# RUNBOOK: PULIHKAN / PINDAH AKUN RAILWAY (BCODE-KEFA-BOT)

Dibuat 18 Desember 2026 setelah migrasi dari akun `genjiopenminded@gmail.com`
ke workspace **Rizal Monk's Projects** (`@rizalmonk268`).

Tujuan dokumen ini: kalau suatu saat trial Railway habis lagi atau harus
pindah akun lagi, **semua bisa dipulihkan utuh, gampang, dan cepat** — tanpa
mengulang riset yang sudah memakan waktu berjam-jam.

---

## 1. ASET PEMULIHAN (ada di SRV KEFA, folder `C:\BOT-TELEGRAM-\backup-migrasi\`)

| Berkas | Isi | Ukuran |
|---|---|---|
| `backup-volume-20261216.zip` | Seluruh isi volume `/data` (bot.db, storage, files, harga_toko, backups) | ~8.3 MB |
| `backup-volume-20261216_manifest.tsv` | Daftar 63 berkas + ukuran + sha256 | 6.8 KB |
| `backup-volume-20261216_laporan.txt` | Laporan pembuatan backup | kecil |
| `env-railway.json` | 28 environment variable aplikasi (RAHASIA — ACL admin-only) | kecil |

Skrip pemulih: `C:\BOT-TELEGRAM-\boot\pulihkan-railway.js`

Salinan lokal di PC kerja:
`C:\Users\rdpadmin\AppData\Local\Temp\migrasi\backup-bersih\`
`C:\Users\rdpadmin\AppData\Local\Temp\migrasi\backup-volume-20261216.zip`

---

## 2. KALAU TRIAL HABIS / HARUS PINDAH AKUN — LANGKAH DEMI LANGKAH

### A. Siapkan project baru

1. Login akun baru: `railway login --browserless` (device-code; buka
   railway.com/activate).
2. Buat project + service + volume:
   - project: `bcode-kefa-bot`
   - service: `kefa-bot`
   - volume: mount `/data`, 500 MB
   - **region HARUS `sfo`** — kalau volume baru mendarat di `ams`, ubah
     `workspaceUpdate(id, input:{preferredRegion:"sfo"})` lalu buat volume ulang
     (region volume TIDAK bisa diubah setelah dibuat).
3. Set service instance lewat API (Config as Code `railway.json` sudah lewat
   cutoff 2026-12-01 dan tidak lagi dibaca untuk service baru):

```graphql
mutation {
  serviceInstanceUpdate(serviceId: "...", environmentId: "...", input: {
    multiRegionConfig: { sfo: { numReplicas: 1 } }
    healthcheckPath: "/health"
    healthcheckTimeout: 300
    restartPolicyType: ON_FAILURE
    restartPolicyMaxRetries: 10
    sleepApplication: false
  })
}
```

> **REPLIKA WAJIB 1.** Dua replika = dua poller Telegram = 409 Conflict.

### B. Pulihkan data + env (satu perintah)

```powershell
cd C:\BOT-TELEGRAM-
railway link --project <PROJECT_ID> --service kefa-bot --environment production
node boot\pulihkan-railway.js cek
node boot\pulihkan-railway.js pulihkan
```

Skrip akan: ekstrak zip → verifikasi sha256 tiap berkas terhadap manifest →
unggah ke volume aktif → set 28 env var (tanpa mencetak nilainya).
Idempoten: aman dijalankan berulang.

### C. Deploy

```powershell
railway up --ci
```

Manifest deploy yang benar (terbukti 16 Des 2026):
`builder=DOCKERFILE`, `dockerfilePath=/Dockerfile`, `sfo`, `numReplicas=1`,
`healthcheckPath=/health`, `healthcheckTimeout=300`, `ON_FAILURE x10`,
`sleepApplication=false`.

### D. Arahkan agen di SRV ke domain baru

Di `C:\BOT-TELEGRAM-\boot\push-agen.env` ganti `PUSH_URL` ke domain baru, dan
ganti konstanta `DOMAIN` di `boot\jaga-poller-tunggal.js` + `boot\jaga-push.js`
(backup dulu ke `.bak-migrasi-<stempel>`). Lalu restart task:

```powershell
Stop-ScheduledTask -TaskName 'BCODE-JAGA-PUSH'
Stop-ScheduledTask -TaskName 'BCODE-JAGA-POLLER'
# matikan sisa proses jaga-push.js / push-agen.js / jaga-poller-tunggal.js
# (JANGAN pernah matikan server.js = proxy iPos)
Start-ScheduledTask -TaskName 'BCODE-JAGA-POLLER'
Start-ScheduledTask -TaskName 'BCODE-JAGA-PUSH'
```

### E. Verifikasi (jangan lewat satu pun)

```powershell
# /health harus: status OK, polling true, telegramPollErrorStreak 0, volumeOk true
curl https://<domain-baru>/health
```

Lalu cek `boot\poller-status.json` (`railway.ok=true`) dan
`boot\push-status.json` (`pushUrl` = domain baru, `gagal` tidak naik).

Bandingkan angka dengan iPos (omzet + nota) untuk CP, NK, KEFA.

---

## 3. JEBACAN YANG SUDAH TERBUKTI (jangan diulang)

| Jebakan | Kenyataan |
|---|---|
| Transfer project antar akun | **MATI.** `projectTransfer` → Not Authorized; `projectTransferInitiate` → "Please ask the new owner to upgrade to the Hobby or Pro Plan". |
| Unduh volume project lama | **TIDAK BISA.** `volumeInstanceBackupCreate` → "Manual backups ... only available for Pro workspaces"; `volume files` → "Service has no active deployment"; tidak ada API transfer/clone volume. |
| Trial habis | `serviceInstanceDeployV2` → "Your trial has expired. Please select a plan to continue using Railway." Volume tetap `READY` tapi tidak bisa dibaca. |
| `railway.json` | Config as Code **berhenti dibaca 2026-12-01** untuk service baru. Set lewat API. |
| Region volume | Tidak bisa diubah setelah dibuat. Perbaiki `workspaceUpdate.preferredRegion` lalu buat ulang. |
| `volume files` | Butuh SSH key terdaftar: `railway ssh keys add`. |
| `volume files delete` | CLI menolak untuk agen ("agents cannot delete files") — minta manusia. |
| `railway variable set` | Pakai `--stdin --skip-deploys` supaya nilai tidak pernah tercetak di log. |
| Nama volume | `volumeUpdate` gagal bila nama masih tertahan volume pending-deletion; nama alternatif (mis. `kefa-bot-volume-CEcs`) tidak masalah. |

---

## 4. YANG TIDAK BOLEH DISENTUH

- `server.js` / proxy iPos port 8080 (pid tetap, jangan dimatikan saat restart penjaga).
- `.github/workflows/bot.yml` (harus tetap `disabled_manually`).
- Bot lokal di PC (jangan pernah menjalankan `index.js` lokal — poller kedua = 409).
- Replika Railway: **selalu 1**.

---

## 5. CATATAN RAHASIA

`env-railway.json` berisi BOT_TOKEN, IPOS_*_KEY, GEMINI_KEY*, DASHBOARD_PASS,
ENCRYPT_PASSWORD, SESSION_SECRET, PUSH_TOKEN, GITHUB_TOKEN. Jangan pernah
dicetak, jangan commit ke git (folder `backup-migrasi/` sudah di `.gitignore`),
dan batasi ACL ke admin/kefa saja.
