/**
 * Bot WhatsApp (Baileys) utk aplikasi Keuangan Pondok Pesantren — TANPA bridge HTTP.
 *
 * Cara pakai (komputer lokal / VPS):
 *   1. npm install            (di folder bot/)
 *   2. node index.js          (atau dobel-klik start.bat / run.bat)
 *   3. QR muncul di aplikasi: Pengaturan > WhatsApp — scan dari HP
 *      (WhatsApp > Perangkat tertaut > Tautkan perangkat).
 *
 * Arsitektur (beda dengan versi bridge lama — tak ada server port 3210):
 *   - Status, QR, heartbeat, info kirim -> bot MENULIS data/wa.json langsung
 *     (file di folder data/, dibaca api.php GET p=wa -> panel).
 *   - Perintah aplikasi -> bot (logout) -> data/wa-perintah.json, dibaca bot
 *     tiap 3 detik.
 *   - Antrean kirim (kwitansi/surat/rekap/info kas/tes) -> bot mengambil lewat
 *     api.php?p=kwitansi&act=antre (token) tiap 5 detik, menandai selesai/gagal.
 *     Bot TIDAK menulis db.json sama sekali — semua lewat api.php.
 *   - Mode CADANGAN (opsional): state ikut disinkronkan ke server lain lewat
 *     POST p=wa {act:'sync'} (config.json: sync_url + sync_key dari
 *     Pengaturan > WhatsApp) — QR bot ini tampil di panel mesin tujuan,
 *     otomatis ditolak bila di sana ada bot lain yang masih segar.
 *
 * Kredensial WhatsApp ada di bot/sesi/ — jangan dibagikan.
 *
 * Bot lokal dimatikan total: isi bot/config.json dengan "nonaktif": true —
 * proses keluar sebelum buka socket WA (pakai bila WhatsApp hanya jalan di
 * hosting; dua bot dgn sesi sama = WA saling menendang / putus-putus terus).
 */
/* Baileys 7.x ESM-only -> muat lewat dynamic import (bot tetap CommonJS);
   diresolve saat start() sebelum koneksi dibuka */
let makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, fetchLatestWaWebVersion, WAMessageStatus;
const baileysSiap = import('@whiskeysockets/baileys').then((b) => {
  makeWASocket = b.default;
  ({ useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, fetchLatestWaWebVersion, WAMessageStatus } = b);
});
const pino = require('pino');
const fs = require('fs');
const path = require('path');
const os = require('os');

const KONFIG = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')); }
  catch (e) { return {}; }
})();
/* SAKELAR MATI TOTAL: bila bot/config.json berisi "nonaktif": true proses ini
   keluar sebelum menyentuh sesi/lock — dipakai saat WhatsApp HANYA boleh
   jalan di hosting. Dua bot (lokal + hosting) memakai sesi/akun yang sama =
   WhatsApp saling menendang, panel terus "Menyambung ulang…" (408 conflict). */
if (KONFIG.nonaktif === true || KONFIG.nonaktif === 'true' || process.env.BOT_NONAKTIF === '1') {
  console.log('[nonaktif] Bot lokal DIMATIKAN (bot/config.json: "nonaktif": true).');
  console.log('[nonaktif] WhatsApp hanya dijalankan di HOSTING — bot lokal & hosting bersama-sama');
  console.log('[nonaktif] memakai sesi yang sama membuat koneksi saling menendang (putus-putus terus).');
  console.log('[nonaktif] Aktifkan lagi lokal: hapus "nonaktif" dari bot/config.json, lalu jalankan ulang.');
  process.exit(0);
}
const API = String(process.env.API_URL || KONFIG.api_url || '').replace(/\/+$/, '');
/* mode CADANGAN: state QR/heartbeat ikut dikirim ke server LAIN (mis. panel
   hosting) supaya QR bot lokal tampil di panel sana — isi bot/config.json:
   { "sync_url": "https://domain.com/api.php", "sync_key": "dari Pengaturan > WhatsApp" } */
const SYNC = String(process.env.SYNC_URL || KONFIG.sync_url || '').replace(/\/+$/, '');
const SYNC_KEY = String(process.env.SYNC_KEY || KONFIG.sync_key || '');
/* identitas proses ini — dipakai server menolak timpa-menimpa antar bot */
const BOT_ID = os.hostname().replace(/[^\w.-]/g, '').slice(0, 32) + '-' + process.pid
  + '-' + Math.random().toString(36).slice(2, 8);
const SEKSI = path.join(__dirname, 'sesi');
const FILE_WA = path.join(__dirname, '..', 'data', 'wa.json');
const FILE_PERINTAH = path.join(__dirname, '..', 'data', 'wa-perintah.json');

if (!API) {
  console.error('API belum diatur. Jalankan:  API_URL=https://domain.com/api.php node index.js');
  console.error('atau buat file bot/config.json berisi { "api_url": "https://domain.com/api.php" }');
  process.exit(1);
}

/* ---------- state WA -> data/wa.json (satu-satunya jembatan ke aplikasi) ---------- */
const state = {
  status: 'logout',   // logout | menunggu_scan | terputus | berhenti | login
  qr: '',             // string QR (kosong setelah login)
  no: '',             // nomor WA terhubung
  antre: false,       // loop antre kirim jalan?
  info: '',           // peristiwa terakhir (konek/putus/qr)
  api_err: '',        // error panggilan api.php terakhir
  kirim: '',          // peristiwa kirim terakhir
  waktu: '',          // heartbeat — panel anggap bot mati bila basi >90 dtk
  diperbarui: '',     // perubahan status terakhir
  bot_id: BOT_ID,     // identitas proses — server pakai utk aturan bot_lain_aktif
};
/* tulis atomik (tmp + rename) supaya api.php tak pernah membaca JSON setengah jadi */
function tulisWa() {
  state.waktu = new Date().toISOString();
  try {
    fs.mkdirSync(path.dirname(FILE_WA), { recursive: true });
    const tmp = FILE_WA + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, FILE_WA);
  } catch (e) { console.error('[wa] gagal menulis data/wa.json: ' + e.message); }
  tundaSync();          /* state terbaru juga dikirim ke server cadangan (bila diatur) */
}
function peristiwa(inf) {
  state.info = inf + ' • ' + new Date().toISOString();
  state.diperbarui = new Date().toISOString();
  tulisWa();
}
let apiError = '';
function catatApiError(msg) {
  if (apiError === msg) return;
  apiError = msg;
  state.api_err = msg;
  tulisWa();
}

/* ---------- sinkron state ke server CADANGAN (panel di mesin lain) ----------
   Dipanggil otomatis dari tulisWa() (debounce 5 dtk) — mencakup heartbeat 30 dtk,
   QR baru, login & peristiwa kirim. Server MENOLAK tulisan bila di sana ada bot
   lain dengan heartbeat segar (balasan ok:false, alasan bot_lain_aktif) sehingga
   QR/status di panel tujuan tidak bolak-balik saat dua bot jalan bersamaan;
   bila bot tujuan mati (heartbeat basi), bot ini dianggap pengganti sah.
   Sync yang diterima juga membawa PERINTAH panel (mis. logout) untuk dieksekusi. */
let syncTimer = null;
let syncTolak = false;        // status penolakan terakhir — log hanya saat berubah
let syncPernah = false;
let syncErrTerakhir = '';
function tundaSync() {
  if (!SYNC || !SYNC_KEY) return;
  if (syncTimer) return;
  syncTimer = setTimeout(() => { syncTimer = null; jalanSync(); }, 5000);
}
async function jalanSync() {
  if (!SYNC || !SYNC_KEY) return;
  let j;
  try {
    const r = await fetch(SYNC + '?p=wa', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ act: 'sync', key: SYNC_KEY, state })
    });
    const t = await r.text();
    try { j = JSON.parse(t); }
    catch (e) { throw new Error('Respons sync tidak valid: ' + t.slice(0, 120)); }
    if (!r.ok) throw new Error((j && (j.error || j.pesan)) || ('HTTP ' + r.status));
  } catch (e) {
    const msg = String((e && e.message) || e).slice(0, 160);
    if (msg !== syncErrTerakhir) { syncErrTerakhir = msg; console.error('[sinkron] gagal: ' + msg); }
    return;
  }
  syncErrTerakhir = '';
  if (j && j.ok === false) {
    if (!syncTolak) {
      syncTolak = true;
      console.log('[sinkron] ditolak — bot lain masih aktif di server tujuan (state tidak ditimpa)');
    }
  } else {
    if (syncTolak) { console.log('[sinkron] diterima — bot ini menjadi sumber state di server tujuan'); }
    if (!syncPernah) { syncPernah = true; console.log('[sinkron] terhubung ke ' + SYNC); }
    syncTolak = false;
  }
  const per = (j && j.perintah && j.perintah.aksi) ? j.perintah : null;
  if (per) { eksekusiPerintah(per).catch((e) => console.error('[perintah] ' + e.message)); }
}

async function api(qs, body) {
  const url = API + '?' + new URLSearchParams(qs);
  const opt = body
    ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    : {};
  try {
    const r = await fetch(url, opt);
    const t = await r.text();
    let j; try { j = JSON.parse(t); } catch (e) { throw new Error('Respons API tidak valid: ' + t.slice(0, 160)); }
    if (!r.ok) throw new Error(j.pesan || j.error || ('HTTP ' + r.status));
    catatApiError('');
    return j;
  } catch (e) {
    catatApiError(String((e && e.message) || e).slice(0, 160) + ' @ ' + new Date().toISOString());
    throw e;
  }
}

function normHp(hp) {
  let n = String(hp || '').replace(/\D/g, '');
  if (n.startsWith('0')) n = '62' + n.slice(1);
  else if (n.startsWith('8')) n = '62' + n;
  return n;
}

let token = '';
let jalanAntre = false;
let loginNo = '';
/* Socket AKTIF dipakai antrean kirim — sengaja lepas dari closure setInterval.
   Interval selalu membaca terbaru, bukan socket pertama (setelah reconnect
   socket lama sudah mati -> "Connection Closed" padahal status bilang tersambung). */
let sockAktif = null;
let sambung = false;      // true saat connection === 'open'
let timerMulai = null;    // jadwal start() ulang — dicegah menumpuk bila 'close' berulang
/* Anti-loop putus-putus: gagal sambung beruntun -> backoff lalu BERHENTI total
   (panel melanjutkan lewat tombol "Coba Sambungkan" -> perintah 'coba').
  440 connectionReplaced berhenti sejak percobaan pertama — Baileys: JANGAN
   reconnect, sesi sedang dipakai klien lain (dua bot dgn sesi sama saling
   menendang selamanya = "Menyambung ulang…" tanpa henti di panel). */
let gagalBerturut = 0;
const MAKS_ULANG_PUTUS = 6;
const jedaUlang = (n) => Math.min(3000 * Math.pow(2, n - 1), 60000);   // 3,6,12,24,48,60 dtk
let infoKirim = '';

/* ---------- penyimpan pesan terkirim utk RETRY WhatsApp ----------
   Bila penerima gagal mendekripsi pesan, WhatsApp minta kirim ulang (retry) dan
   Baileys memanggil getMessage(key). Tanpa penyimpanan ini retry gagal ->
   penerima terjebak "Menunggu pesan ini…" selamanya (FAQ Baileys). Disimpan di
   memori DAN bot/pesan-terkirim.json (di luar sesi/ — bertahan saat logout). */
const { muatPesan, tulisPesan } = require('./pesan-tersimpan');
const FILE_PESAN = path.join(__dirname, 'pesan-terkirim.json');
const pesanTerkirim = muatPesan(FILE_PESAN);   // id pesan WA -> { isi, kirim, itemId, waktu }
const antrePesan   = new Map();               // id pesan WA -> id baris antre_wa (penanda sampai-ke-penerima)
const sudahUlang   = new Set();               // kunci anti dobel kirim ulang
const timerUlang   = new Map();               // id pesan -> timer kirim ulang otomatis
const MAKS_PESAN   = 2000;
let timerTulisPesan = null;
if (pesanTerkirim.size) {
  console.log('[pesan] ' + pesanTerkirim.size + ' pesan terkirim dimuat dari disk utk retry WhatsApp');
}
function tulisPesanSekarang() {
  if (timerTulisPesan) { clearTimeout(timerTulisPesan); timerTulisPesan = null; }
  try { tulisPesan(FILE_PESAN, pesanTerkirim); }
  catch (e) { console.error('[pesan] gagal menulis berkas: ' + e.message); }
}
function jadwalTulisPesan() {
  if (timerTulisPesan) return;
  timerTulisPesan = setTimeout(tulisPesanSekarang, 3000);
}
function simpanPesanTerkirim(key, isi, itemId, kirim) {
  if (!key || !key.id || !isi) return;
  const lama = pesanTerkirim.get(key.id);
  const idBaris = itemId || (lama && lama.itemId) || 0;
  pesanTerkirim.set(key.id, {
    isi,
    kirim: kirim || (lama && lama.kirim) || null,   // { jid, teks, gambarUrl } — tanpa buffer, aman utk disk
    itemId: idBaris,
    waktu: Date.now()
  });
  while (pesanTerkirim.size > MAKS_PESAN) pesanTerkirim.delete(pesanTerkirim.keys().next().value);
  if (idBaris) {
    antrePesan.set(key.id, idBaris);
    while (antrePesan.size > MAKS_PESAN) antrePesan.delete(antrePesan.keys().next().value);
  }
  jadwalTulisPesan();
}

/* ---------- KUNCI SESI — cegah 2 proses memakai sesi WhatsApp yang sama ----------
   Bila credentials (bot/sesi) tersambung dari 2 proses, WhatsApp menendang
   koneksi bergantian (408 Stream Errored conflict) terus-menerus. Hanya proses
   PEMEGANG yang membuka socket WA; proses lain langsung keluar (tanpa server
   status — panel membaca data/wa.json langsung). */
const KUNCI_SESI = path.join(__dirname, '.kunci-sesi');
let pemilikKunci = false;
function ambilKunciSesi() {
  try {
    const fd = fs.openSync(KUNCI_SESI, 'wx');
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
    pemilikKunci = true;
    return true;   // WAJIB true — return kosong = falsy = pemilik kunci sendiri malah ditolak
  } catch (e) { /* kunci sudah ada — cek pemiliknya */ }
  let hidup = false;
  try {
    const pid = parseInt(fs.readFileSync(KUNCI_SESI, 'utf8'), 10);
    if (pid > 0 && pid !== process.pid) {
      try { process.kill(pid, 0); hidup = true; }
      catch (eK) { hidup = (eK && eK.code === 'EPERM'); }   // EPERM = proses ada tapi bukan milik kita
    }
  } catch (e) { /* kunci rusak / kosong — dianggap mati */ }
  if (hidup) { return false; }
  try { fs.unlinkSync(KUNCI_SESI); } catch (e) {}
  try { fs.writeFileSync(KUNCI_SESI, String(process.pid)); pemilikKunci = true; }
  catch (e) { console.error('[kunci] gagal mengambil alih: ' + e.message); }
  return true;
}

/* ---------- perintah dari aplikasi (data/wa-perintah.json) ---------- */
function bacaPerintah() {
  try {
    const per = JSON.parse(fs.readFileSync(FILE_PERINTAH, 'utf8'));
    if (per && typeof per === 'object' && per.aksi) return per;
  } catch (e) { /* belum ada / belum valid */ }
  return null;
}
async function prosesPerintah() {
  const per = bacaPerintah();
  if (!per) return;
  await eksekusiPerintah(per);
}
/* dieksekusi juga bila perintah datang lewat balasan sync (bot cadangan) */
async function eksekusiPerintah(per) {
  if (!per) return;
  if (per.aksi === 'coba') {
    try { fs.unlinkSync(FILE_PERINTAH); } catch (e) {}   // klaim dulu — jangan dieksekusi ulang tiap 3 dtk
    gagalBerturut = 0;
    if (sambung && sockAktif) { peristiwa('sudah terhubung — coba sambung tidak diperlukan'); return; }
    console.log('[perintah] coba sambungkan lagi — diminta panel');
    peristiwa('mencoba menyambungkan lagi (permintaan panel)');
    if (timerMulai) clearTimeout(timerMulai);
    timerMulai = setTimeout(() => { timerMulai = null; startDenganUlang(); }, 500);
    return;
  }
  if (per.aksi !== 'logout') return;
  console.log('[perintah] logout diminta aplikasi — mengeluarkan sesi WhatsApp');
  peristiwa('logout diminta dari panel');
  try { if (sockAktif) await sockAktif.logout(); } catch (e) { console.error('[perintah] logout: ' + e.message); }
  try { fs.rmSync(SEKSI, { recursive: true, force: true }); } catch (e) {}
  try { fs.unlinkSync(FILE_PERINTAH); } catch (e) {}
  state.status = 'logout'; state.qr = ''; state.no = '';
  state.diperbarui = new Date().toISOString();
  tulisWa();
  if (timerMulai) clearTimeout(timerMulai);
  timerMulai = setTimeout(() => { timerMulai = null; startDenganUlang(); }, 1500);
}

/* ---------- kirim kwitansi dari antrean (poll tiap 5 detik) ---------- */
function siapKirim() {
  return !!(sambung && sockAktif && sockAktif.user);
}
/* Error koneksi sementara (bukan penolakan permanen) -> layak dicoba ulang */
function koneksiSementara(e) {
  const m = String((e && e.message) || e || '');
  /* sengaja TIDAK mencakup penolakan permanen: not-authorized, forbidden, blocked,
     bad-mac (sesi rusak) — itu tetap 'gagal' langsung */
  return /connection (closed|lost|terminated)|socket|timeout|timed out|econn|epipe|not opened|stream end|websocket|closed|rate[- ]?overlimit|too many|too often/i.test(m);
}
/* Laporan "terkirim" ke server yang gagal (jaringan/API rot) — dicoba ulang tiap
   siklus. Tanpa ini baris tetap 'proses' lalu dipulihkan server -> pesan yang
   SUDAH terkirim jadi dikirim ULANG (dobel) atau ditandai 'gagal'. */
const laporTertunda = new Map();           // id baris -> waktu laporan pertama gagal (ms)
const MAKS_TUNDA_LAPOR = 10 * 60 * 1000;

function catatKirim(t) {
  infoKirim = t + ' • ' + new Date().toISOString();
  state.kirim = infoKirim;
  state.diperbarui = new Date().toISOString();
  tulisWa();
}

function mulaiAntre() {
  if (jalanAntre) return;
  jalanAntre = true;
  state.antre = true;
  tulisWa();                     // panel langsung melihat loop antre hidup
  setInterval(async () => {
    /* 1) kejar laporan 'terkirim' yang tertunda dulu — tak butuh socket WA */
    if (token) {
      for (const [idL, tL] of [...laporTertunda]) {
        if (Date.now() - tL > MAKS_TUNDA_LAPOR) {
          laporTertunda.delete(idL);
          console.error('[lapor] menyerah lapor terkirim ' + idL + ' setelah 10 menit — baris bisa dipulihkan/diulang server (cek Riwayat Kirim)');
          continue;
        }
        try {
          await api({ p: 'kwitansi' }, { act: 'selesai', token, id: idL });
          laporTertunda.delete(idL);
          console.log('[lapor] terkirim ' + idL + ' — laporan tertunda akhirnya sampai');
        } catch (e) { console.error('[lapor] laporan terkirim ' + idL + ' masih gagal: ' + e.message); }
      }
    }
    if (!siapKirim()) return;
    if (!token) {                                              // token belum ada / ditolak server — ambil ulang
      try { token = (await api({ p: 'kwitansi', limit: '1' })).token || ''; }
      catch (e) { console.error('[antre] gagal ambil token: ' + e.message); return; }
      if (!token) return;
    }
    let r;
    try { r = await api({ p: 'kwitansi', act: 'antre', token }); }
    catch (e) {
      if (/token/i.test(String(e.message || ''))) { token = ''; }   // token tidak valid — reset, putaran berikut ambil baru
      console.error('[antre] gagal ambil antrean: ' + e.message);
      return;                                                        // server sibuk/matikan — coba lagi nanti
    }
    for (const it of (r.list || [])) {
      /* sudah terkirim tapi laporan belum sampai — JANGAN dikirim ulang */
      if (laporTertunda.has(it.id)) { continue; }
      /* koneksi putus di tengah antrean -> kembalikan SEMUA sisa item ke antre
         (bukan ditandai gagal); kalau bot mati, server memulihkan baris 'proses'
         setelah 2 menit) */
      if (!siapKirim()) {
        try { await api({ p: 'kwitansi' }, { act: 'ulang', token, id: it.id, pesan: 'Koneksi WhatsApp terputus — diantre ulang' }); }
        catch (e2) { console.error('[lapor] gagal kembalikan ' + it.id + ' ke antre: ' + e2.message + ' — baris tetap proses, dipulihkan server'); }
        continue;
      }
      try {
        const jid = normHp(it.no_hp) + '@s.whatsapp.net';
        const teks = String(it.pesan || '');
        let pesan = { text: teks };
        let gambarUrl = '';
        if (it.gambar_url) {
          const imgUrl = new URL(it.gambar_url, API).href;
          const g = await fetch(imgUrl);
          if (g.ok) {
            const buf = Buffer.from(await g.arrayBuffer());
            if (buf.length > 100) { pesan = { image: buf, caption: teks }; gambarUrl = it.gambar_url; }
          }
        }
        const res = await sockAktif.sendMessage(jid, pesan);
        /* simpan isi pesan SEBELUM menandai selesai — dipakai getMessage() saat
           WhatsApp minta retry; id baris antre dicatat utk deteksi gagal ack. */
        simpanPesanTerkirim(res && res.key, res && res.message, it.id, { jid, teks, gambarUrl: gambarUrl || null });
      } catch (e) {
        const coba = Number(it.percobaan) || 0;
        /* koneksi putus di tengah kirim & masih ada jatah percobaan -> kembalikan
           ke antre; selain itu (nomor salah, diblokir, dsb) tetap gagal */
        if (koneksiSementara(e) && coba < 5) {
          try { await api({ p: 'kwitansi' }, { act: 'ulang', token, id: it.id, pesan: (String(e.message || e).slice(0, 120) + ' — diantre ulang (percobaan ' + (coba + 1) + '/5)') }); }
          catch (e2) { console.error('[lapor] gagal menunda ' + it.id + ': ' + e2.message + ' — baris tetap proses, dipulihkan server'); }
          console.error('[tunda] ' + it.no_hp + ': ' + e.message + ' — diantre ulang');
          catatKirim('⏳ tunda ' + it.no_hp + ' — ' + String(e.message || e).slice(0, 60));
        } else {
          /* detail LENGKAP utk diagnosis (bad-request/403/463 sering butuh
             status HTTP + body server, bukan sekadar pesan singkat) */
          const detail = [e && e.message,
            e && e.output && e.output.statusCode ? 'HTTP ' + e.output.statusCode : '',
            e && e.data !== undefined ? 'data=' + String(typeof e.data === 'object' ? JSON.stringify(e.data) : e.data).slice(0, 300) : '',
            String((e && e.stack) || '').split('\n').slice(1, 9).join(' <- ').slice(0, 700)
          ].filter(Boolean).join(' | ');
          try { await api({ p: 'kwitansi' }, { act: 'gagal', token, id: it.id, pesan: String(e.message || e).slice(0, 200) }); }
          catch (e2) { console.error('[lapor] gagal menandai gagal ' + it.id + ': ' + e2.message + ' — baris tetap proses, dipulihkan server'); }
          console.error('[gagal] ' + it.no_hp + ': ' + detail);
          catatKirim('✖ gagal ' + it.no_hp + ' — ' + String(e.message || e).slice(0, 60));
        }
        continue;
      }
      /* kirim SUKSES — laporan dipisah dari blok kirim: bila POST selesai gagal,
         pesan SEBENARNYA sudah terkirim → jangan ditandai gagal/diulang. */
      try { await api({ p: 'kwitansi' }, { act: 'selesai', token, id: it.id }); }
      catch (e) {
        laporTertunda.set(it.id, Date.now());
        console.error('[lapor] gagal menandai terkirim ' + it.id + ' (' + it.no_hp + '): ' + e.message + ' — dicoba ulang siklus berikut');
      }
      console.log('[kirim] ' + it.no_hp + ' (' + (it.tipe || 'kwitansi') + ' ' + (it.ref || it.no_bkm || '-') + ')');
      catatKirim('✔ terkirim ' + it.no_hp + ' (' + (it.tipe || 'kwitansi') + ' ' + (it.ref || it.no_bkm || '-') + ')');
    }
  }, 5000);
}

/* ---------- kirim ulang otomatis saat WhatsApp menandai pesan gagal ----------
   Ack ERROR = penerima tak bisa menampilkan pesan (gagal dekripsi). Retry
   Baileys (getMessage) biasanya memperbaikinya dalam hitungan detik — pengulangan
   ditunda 15 dtk dan dibatalkan begitu DELIVERY_ACK tiba. Bila retry tak pernah
   datang, pesan dikirim ulang sebagai pesan BARU supaya penerima tetap mendapatnya. */
async function kirimUlangOtomatis(idLama, rec, itemId) {
  const kirim = rec && rec.kirim;
  if (!kirim || !kirim.jid) return;
  let payload = { text: String(kirim.teks || '') };
  if (kirim.gambarUrl) {
    try {
      const g = await fetch(new URL(kirim.gambarUrl, API).href);
      if (g.ok) {
        const buf = Buffer.from(await g.arrayBuffer());
        if (buf.length > 100) payload = { image: buf, caption: String(kirim.teks || '') };
      }
    } catch (e) { /* gagal ambil gambar — kirim teksnya saja */ }
  }
  for (let coba = 1; coba <= 3; coba++) {
    if (!siapKirim()) {
      if (coba < 3) { await new Promise(r => setTimeout(r, 15000)); continue; }
      break;
    }
    try {
      const res = await sockAktif.sendMessage(kirim.jid, payload);
      simpanPesanTerkirim(res && res.key, res && res.message, itemId, kirim);
      antrePesan.delete(idLama);
      console.log('[ulang] pesan ' + idLama + ' -> ' + kirim.jid + ' dikirim ulang otomatis');
      return;
    } catch (e) {
      if (koneksiSementara(e) && coba < 3) {
        await new Promise(r => setTimeout(r, 15000));
        continue;
      }
      console.error('[ulang] pesan ' + idLama + ' gagal dikirim ulang: ' + e.message);
      break;
    }
  }
  antrePesan.delete(idLama);
  if (itemId && token) {
    api({ p: 'kwitansi' }, { act: 'gagal', token, id: itemId, pesan: 'Kirim ulang otomatis gagal — kirim ulang dari Riwayat Kirim' })
      .catch((e) => console.error('[lapor] gagal lapor gagal antrean ' + itemId + ': ' + e.message));
  }
}

/* ---------- koneksi WhatsApp ---------- */
async function start() {
  if (!pemilikKunci) return;        /* proses lain memegang sesi — jangan buka socket WA (conflict) */
  const adaSesi = fs.existsSync(path.join(SEKSI, 'creds.json'));
  /* status awal SEBELUM koneksi: panel jangan percaya state lama — langsung
     segar (terputus = sedang menyambung; menunggu_scan = butuh QR) */
  state.status = adaSesi ? 'terputus' : 'menunggu_scan';
  state.qr = ''; state.no = '';
  state.diperbarui = new Date().toISOString();
  peristiwa(adaSesi ? 'menyambungkan ulang…' : 'menunggu QR…');

  await baileysSiap;
  const { state: authState, saveCreds } = await useMultiFileAuthState(SEKSI);
  /* Versi WhatsApp Web harus terbaru — server WA menolak klien lama dgn 405
     (client_too_old). fetchLatestWaWebVersion membaca client_revision dari
     web.whatsapp.com (selalu terbaru); fetchLatestBaileysVersion hanya se-tua
     commit repo Baileys. Keduanya tak pernah throw - cek isLatest. */
  let version;
  try {
    const r = await fetchLatestWaWebVersion();
    if (r && r.isLatest && r.version) version = r.version;
  } catch (e) {}
  if (!version) {
    try {
      const r = await fetchLatestBaileysVersion();
      if (r && r.isLatest && r.version) version = r.version;
    } catch (e) {}
  }
  if (!version) version = [2, 3000, 1056616254];   /* fallback: versi terukur 2026-12 */
  console.log('[versi] WhatsApp Web ' + version.join('.'));

  const sock = makeWASocket({
    auth: authState,
    version,
    logger: pino({ level: 'silent' }),
    browser: ['Keuangan Pondok', 'Chrome', '1.0.0'],
    /* WA meminta ulang isi pesan bila penerima gagal mendekripsi — tanpa ini
       pesan permanen "Menunggu pesan ini…" di penerima (dokumentasi Baileys). */
    getMessage: async (key) => (key && key.id ? ((pesanTerkirim.get(key.id) || {}).isi || undefined) : undefined)
  });

  const sockLama = sockAktif;
  sockAktif = sock;
  sambung = false;
  /* socket lama (masih hidup) ditutup SETELAH diganti — dua socket dgn sesi
     sama = server balas 440 ke kita sendiri; event close socket lama diabaikan
     guard `sock !== sockAktif` di bawah. */
  try { if (sockLama && sockLama.ws) sockLama.ws.close(); } catch (e) {}

  sock.ev.on('creds.update', saveCreds);

  /* status pengiriman dari WhatsApp:
     - DELIVERY_ACK/READ/PLAYED -> pesan sampai: hapus penanda & batalkan
       jadwal kirim ulang (mencegah duplikat bila retry Baileys sudah berhasil);
     - ERROR -> penerima tak bisa menampilkan pesan. Jeda 15 dtk supaya retry
       Baileys sempat menjawab; kalau tak ada DELIVERY_ACK, kirim ulang sebagai
       pesan baru. Bila tak ada payload — tandai baris 'gagal'. */
  sock.ev.on('messages.update', (updates) => {
    if (sock !== sockAktif) return;
    for (const u of (updates || [])) {
      const k = u && u.key;
      const st = u && u.update ? u.update.status : undefined;
      if (!k || !k.fromMe || !k.id || st === undefined || st === null) continue;
      if (st >= WAMessageStatus.DELIVERY_ACK) {
        antrePesan.delete(k.id);
        const t = timerUlang.get(k.id);
        if (t) { clearTimeout(t); timerUlang.delete(k.id); }
        continue;
      }
      if (st !== WAMessageStatus.ERROR) continue;
      const rec = pesanTerkirim.get(k.id);
      const itemId = antrePesan.get(k.id) || (rec && rec.itemId) || 0;
      antrePesan.delete(k.id);
      const kunci = itemId ? String(itemId) : ('msg:' + k.id);
      if (sudahUlang.has(kunci)) continue;                 // sudah/sedang dikirim ulang
      if (rec && rec.kirim && rec.kirim.jid) {
        sudahUlang.add(kunci);
        while (sudahUlang.size > 1000) sudahUlang.delete(sudahUlang.values().next().value);
        console.error('[error-ack] WhatsApp menandai pesan gagal — kirim ulang otomatis dalam 15 dtk (antrean ' + (itemId || '-') + ')');
        const t = setTimeout(() => {
          timerUlang.delete(k.id);
          kirimUlangOtomatis(k.id, rec, itemId).catch(e => console.error('[ulang] ' + (e && e.message || e)));
        }, 15000);
        timerUlang.set(k.id, t);
        continue;
      }
      if (!itemId || !token) continue;
      console.error('[gagal-ack] WhatsApp menandai pesan gagal — antrean ' + itemId);
      setTimeout(() => {
        api({ p: 'kwitansi' }, { act: 'gagal', token, id: itemId, pesan: 'WhatsApp menandai pengiriman gagal — kirim ulang dari Riwayat Kirim' })
          .catch((e) => console.error('[lapor] gagal lapor gagal antrean ' + itemId + ': ' + e.message));
      }, 1200);
    }
  });

  /* Permintaan retry MEDIA dari penerima (unduhan gambar gagal — URL mati /
     mediaKey kedaluwarsa). Baileys 6.7.24 tak punya API respons re-upload —
     praktis: kirim ulang gambar sbg pesan baru (ambil ulang dari URL lewat API). */
  sock.ev.on('messages.media-update', (updates) => {
    if (sock !== sockAktif) return;
    for (const u of (updates || [])) {
      const k = u && u.key;
      if (!k || !k.fromMe || !k.id || !u.error) continue;
      const rec = pesanTerkirim.get(k.id);
      if (!rec || !rec.kirim || !rec.kirim.jid) continue;
      const itemId = antrePesan.get(k.id) || rec.itemId || 0;
      const kunci = itemId ? String(itemId) : ('msg:' + k.id);
      if (sudahUlang.has(kunci)) continue;
      sudahUlang.add(kunci);
      while (sudahUlang.size > 1000) sudahUlang.delete(sudahUlang.values().next().value);
      console.error('[media] penerima gagal mengunduh media pesan ' + k.id + ' — dikirim ulang otomatis');
      kirimUlangOtomatis(k.id, rec, itemId).catch(e => console.error('[ulang] ' + (e && e.message || e)));
    }
  });

  sock.ev.on('connection.update', async (u) => {
    const { connection, lastDisconnect, qr } = u;
    /* event dari socket LAMA (sudah diganti start() ulang) — abaikan supaya
       status/login tidak ditimpa oleh socket yang sudah mati */
    if (sock !== sockAktif) return;

    if (qr) {
      console.log('[qr] QR baru — ditulis ke data/wa.json (buka Pengaturan > WhatsApp)');
      state.status = 'menunggu_scan';
      state.qr = qr;
      state.no = '';
      peristiwa('QR baru');
    }

    if (connection === 'open') {
      const no = (sock.user && sock.user.id) || '';
      loginNo = no;
      sambung = true;
      gagalBerturut = 0;               // sukses login — putus berikutnya mulai hitung baru
      state.status = 'login';
      state.qr = '';
      state.no = no;
      peristiwa('login ' + no);
      console.log('[open] Tersambung sebagai ' + (sock.user && sock.user.name ? sock.user.name : no));
      if (!token) {
        try { token = (await api({ p: 'kwitansi', limit: '1' })).token || ''; } catch (e) {}
      }
      mulaiAntre();
    }

    if (connection === 'close') {
      const code = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output
        ? lastDisconnect.error.output.statusCode : 0;
      const keluar = code === DisconnectReason.loggedOut;
      const diganti = code === DisconnectReason.connectionReplaced;   // 440: klien lain memakai sesi sama
      loginNo = '';
      sambung = false;
      const pesanErr = (lastDisconnect && lastDisconnect.error && lastDisconnect.error.message) ? String(lastDisconnect.error.message).slice(0, 80) : '';
      console.log('[close] Terputus (' + code + ')' + (keluar ? ' — sudah keluar' : '') + (pesanErr ? ' — ' + pesanErr : ''));
      if (keluar) {
        gagalBerturut = 0;
        state.status = 'logout'; state.qr = ''; state.no = '';
        peristiwa('sesi keluar');
        try { fs.rmSync(SEKSI, { recursive: true, force: true }); } catch (e) {}
        if (timerMulai) clearTimeout(timerMulai);
        timerMulai = setTimeout(() => { timerMulai = null; startDenganUlang(); }, 1500);
      } else {
        gagalBerturut++;
        /* Berhenti anti-loop: 440 sejak percobaan pertama (jangan berebut sesi),
           gagal biasa setelah MAKS_ULANG_PUTUS percobaan dgn backoff — TIDAK
           dijadwal ulang; panel melanjutkan lewat tombol "Coba Sambungkan". */
        if (diganti || gagalBerturut >= MAKS_ULANG_PUTUS) {
          const alasan = diganti
            ? 'sesi dipakai koneksi lain (440) — bot berhenti agar tidak berebut; matikan bot/instansi lain lalu tekan Coba Sambungkan'
            : 'berhenti setelah ' + gagalBerturut + ' percobaan sambung — tekan Coba Sambungkan untuk mencoba lagi';
          state.status = 'berhenti';
          peristiwa('putus ' + code + (pesanErr ? ' (' + pesanErr + ')' : '') + ' — ' + alasan);
          if (timerMulai) { clearTimeout(timerMulai); timerMulai = null; }
          console.log('[close] auto-reconnect DIHENTIKAN — ' + alasan);
        } else {
          const dtk = Math.round(jedaUlang(gagalBerturut) / 1000);
          state.status = 'terputus';
          peristiwa('putus ' + code + (pesanErr ? ' (' + pesanErr + ')' : '') + ' — coba ke-' + gagalBerturut + '/' + MAKS_ULANG_PUTUS + ' dalam ' + dtk + ' dtk');
          /* satu jadwal start() ulang — 'close' bisa berulang, jangan menumpuk */
          if (timerMulai) clearTimeout(timerMulai);
          timerMulai = setTimeout(() => { timerMulai = null; startDenganUlang(); }, jedaUlang(gagalBerturut));
        }
      }
    }
  });
}

/* ---------- jaga berkas pesan ikut tertulis walau proses berhenti ----------
   'exit' mencakup process.exit(); SIGTERM/SIGKILL default TIDAK memicu 'exit',
   jadi SIGINT/SIGTERM diterjemahkan ke exit dulu. */
process.on('exit', tulisPesanSekarang);
process.on('exit', () => { if (pemilikKunci) { try { fs.unlinkSync(KUNCI_SESI); } catch (e) {} } });
process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
process.on('uncaughtException', (e) => { console.error('[fatal] ' + ((e && e.stack) || e)); process.exit(1); });
process.on('unhandledRejection', (e) => { console.error('[reject] ' + ((e && e.stack) || e)); });

/* start() gagal TIDAK menghentikan proses — catat + coba lagi dgn backoff,
   berhenti total setelah MAKS_ULANG_PUTUS (anti-loop, panel bisa 'coba') */
function startDenganUlang() {
  start().catch((e) => {
    gagalBerturut++;
    console.error(e);
    const pesan = String((e && e.message) || e).slice(0, 120);
    if (gagalBerturut >= MAKS_ULANG_PUTUS) {
      state.status = 'berhenti';
      peristiwa('gagal start ' + gagalBerturut + 'x: ' + pesan + ' — auto-reconnect berhenti; tekan Coba Sambungkan');
      console.error('[start] auto-reconnect DIHENTIKAN setelah ' + gagalBerturut + ' kegagalan');
      return;
    }
    const dtk = Math.round(jedaUlang(gagalBerturut) / 1000);
    peristiwa('gagal start: ' + pesan + ' — coba ke-' + gagalBerturut + '/' + MAKS_ULANG_PUTUS + ' dalam ' + dtk + ' dtk');
    if (timerMulai) clearTimeout(timerMulai);
    timerMulai = setTimeout(() => { timerMulai = null; startDenganUlang(); }, jedaUlang(gagalBerturut));
  });
}

/* ---------- boot ---------- */
if (!ambilKunciSesi()) {
  console.log('[kunci] sesi dipegang proses lain — proses ini keluar (2 proses dgn sesi sama = WA putus conflict)');
  process.exit(0);
}
/* logout tertunda saat bot mati — eksekusi dulu sebelum koneksi baru */
(() => {
  const per = bacaPerintah();
  if (per && per.aksi === 'logout') {
    try { fs.rmSync(SEKSI, { recursive: true, force: true }); } catch (e) {}
    try { fs.unlinkSync(FILE_PERINTAH); } catch (e) {}
    console.log('[perintah] logout tertunda aplikasi dieksekusi — sesi dihapus');
  }
})();
/* heartbeat panel (30 dtk) + pembaca perintah aplikasi (3 dtk) */
setInterval(() => { state.antre = jalanAntre; tulisWa(); }, 30000);
setInterval(() => { prosesPerintah().catch((e) => console.error('[perintah] ' + e.message)); }, 3000);
if (SYNC && SYNC_KEY) {
  console.log('[sinkron] mode cadangan aktif -> ' + SYNC + ' (state QR/heartbeat dikirim tiap perubahan)');
} else if (SYNC || SYNC_KEY) {
  console.error('[sinkron] sync_url / sync_key belum lengkap di config.json — sinkron NONAKTIF');
}
state.diperbarui = new Date().toISOString();
tulisWa();
startDenganUlang();
