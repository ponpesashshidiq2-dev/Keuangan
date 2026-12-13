/**
 * Bot WhatsApp Web utk aplikasi Keuangan Pondok Pesantren.
 *
 * Cara pakai (komputer lokal / VPS):
 *   1. npm install          (di folder bot/)
 *   2. API_URL=https://domainanda/api.php node index.js
 *      atau buat bot/config.json berisi { "api_url": "https://domainanda/api.php" }
 *   3. QR muncul di menu Pengaturan aplikasi (panel Login WhatsApp) — scan dari
 *      HP: WhatsApp -> Perangkat tertaut -> Tautkan perangkat; ATAU isi nomor
 *      telepon di panel -> "Minta Kode Pairing" -> masukkan kode 8 karakter di
 *      HP: WhatsApp -> Perangkat tertaut -> Tautkan dengan nomor telepon.
 *
 * Shared hosting (Node.js tersedia, mis. cPanel "Setup Node.js App"):
 *   - upload folder bot/ ke hosting, jalankan `npm install` lewat terminal hosting
 *   - set environment API_URL & PORT (PORT = port yang diberi host) supaya proses
 *     dianggap aplikasi web hidup; server status merespons GET / dgn JSON status
 *   - opsional: set WA_KEY (atau status_key di config.json) — bila diisi, server
 *     status hanya menerima request dengan header X-WA-Key yang sama (panel
 *     Pengaturan aplikasi mengirimnya lewat server aplikasi)
 *   - kredensial WhatsApp ada di bot/sesi/ — jangan dibagikan; logout otomatis
 *     menghapus folder ini lalu proses memulai ulang (QR baru)
 *
 * Tugas bot:
 *   - mengirim QR / status login ke aplikasi  -> POST api.php?p=wa
 *   - mengirim kwitansi/surat tagihan dari antrean kirim -> GET/POST api.php?p=kwitansi
 */
const makeWASocket = require('@whiskeysockets/baileys').default;
const { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, fetchLatestWaWebVersion, WAMessageStatus } = require('@whiskeysockets/baileys');
const pino = require('pino');
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const KONFIG = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')); }
  catch (e) { return {}; }
})();
const API = String(process.env.API_URL || KONFIG.api_url || '').replace(/\/+$/, '');
const SEKSI = path.join(__dirname, 'sesi');

if (!API) {
  console.error('API belum diatur. Jalankan:  API_URL=https://domain.com/api.php node index.js');
  console.error('atau buat file bot/config.json berisi { "api_url": "https://domain.com/api.php" }');
  process.exit(1);
}

/* error panggilan API terakhir + waktunya — dikirim ke panel lewat status bridge
   supaya terlihat apakah bot bisa menghubungi api.php (penyebab umum antrian
   tak pernah terkirim: API_URL salah / fetch bermasalah) */
let apiError = '';
/* status pemilik sesi ditulis ke file — proses NON-pemilik (yang hanya menjalankan
   server status) membacanya utk ikut melaporkan api_err/antre ke panel. Tanpa ini
   panel hanya tahu error API bila kebetulan menanyai proses pemilik. */
function tulisStatusFile() {
  if (!pemilikKunci) return;
  try {
    fs.writeFileSync(FILE_STATUS, JSON.stringify({
      login: !!loginNo, no: loginNo || null, antre: jalanAntre,
      info: infoTerakhir, api_err: apiError, kirim: infoKirim,
      waktu: new Date().toISOString(),
    }));
  } catch (e) { /* file status gagal ditulis — bukan fatal */ }
}
/* catat error API hanya bila berubah (sukses membersihkan / gagal menimpa) */
function catatApiError(msg) {
  if (apiError === msg) return;
  apiError = msg;
  tulisStatusFile();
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
   Dulu mulaiAntre(sock) mengunci socket pertama (flag jalanAntre menolak panggilan
   berikutnya), sehingga setelah reconnect antrean masih mengirim lewat socket lama
   yang sudah mati -> "Connection Closed" padahal panel aplikasi menampilkan tersambung
   (socket baru). kini: start() selalu menulis sockAktif, interval membaca terbaru. */
let sockAktif = null;
let sambung = false;      // true saat connection === 'open'
let jalanPollKode = false;
let timerMulai = null;    // jadwal start() ulang — dicegah menumpuk bila 'close' berulang
/* peristiwa koneksi terakhir (login/putus+kode/qr) + waktunya — dikirim ke panel
   lewat status bridge supaya "Cek Status Bridge" langsung menunjukkan penyebab
   bot menyambung ulang tanpa perlu buka log hosting. Pemegang kunci juga
   menulisnya ke file supaya proses non-pemilik bisa melaporkan hal yang sama. */
let infoTerakhir = '';
const capInfo = (t) => {
  infoTerakhir = t + ' • ' + new Date().toISOString();
  tulisStatusFile();
};

/* ---------- penyimpan pesan terkirim utk RETRY WhatsApp ----------
   Bila penerima gagal mendekripsi pesan, WhatsApp meminta kami kirim ulang
   (retry receipt) dan Baileys memanggil getMessage(key) utk mengambil isi pesan
   aslinya. Tanpa penyimpanan ini retry gagal -> penerima terjebak
   "Menunggu pesan ini. Tindakan ini mungkin membutuhkan waktu beberapa saat."
   selamanya (penyebab resmi sesuai FAQ Baileys). Disimpan di memori DAN ke
   bot/pesan-terkirim.json (di luar sesi/ supaya ikut bertahan saat logout) —
   memori saja tak cukup: restart proses di antara kirim & retry membuat
   getMessage kosong selamanya. id baris antre_wa ikut dicatat utk deteksi
   pengiriman gagal & kirim ulang otomatis. */
const { muatPesan, tulisPesan } = require('./pesan-tersimpan');
const FILE_PESAN = path.join(__dirname, 'pesan-terkirim.json');
const pesanTerkirim = muatPesan(FILE_PESAN);   // id pesan WA -> { isi, kirim, itemId, waktu }
const antrePesan   = new Map();               // id pesan WA -> id baris antre_wa (penanda sampai-ke-penerima)
const sudahUlang   = new Set();               // kunci (id baris / id pesan) yang sudah dijadwalkan kirim ulang — anti dobel
const timerUlang   = new Map();               // id pesan -> timer kirim ulang otomatis (dibatalkan bila DELIVERY_ACK tiba dulu)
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

/* key utk server status (X-WA-Key) — kosong = server status terbuka */
const KEY = String(process.env.WA_KEY || process.env.STATUS_KEY || KONFIG.wa_key || KONFIG.status_key || '');

/* ---------- KUNCI SESE — cegah 2 proses memakai sesi WhatsApp yang sama ----------
   Bila credentials (bot/sesi) tersambung dari 2 proses, WhatsApp menendang
   koneksi bergantian: putus 408 "Stream Errored (conflict)" → sambung → putus
   terus-menerus. Terjadi bila aplikasi Node terdaftar 2x di cPanel atau bot
   juga dijalankan lewat terminal. Kunci file berisi PID: hanya proses PEMEGANG
   yang membuka socket WA; proses lain hanya menjalankan server status dan
   membaca laporan pemegang (.status-bridge.json) supaya panel tetap akurat. */
const KUNCI_SESI     = path.join(__dirname, '.kunci-sesi');
const FILE_STATUS    = path.join(__dirname, '.status-bridge.json');
let pemilikKunci = false;
function ambilKunciSesi() {
  try {
    const fd = fs.openSync(KUNCI_SESI, 'wx');
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
    pemilikKunci = true;
    return;
  } catch (e) { /* kunci sudah ada — cek pemiliknya */ }
  let hidup = false;
  try {
    const pid = parseInt(fs.readFileSync(KUNCI_SESI, 'utf8'), 10);
    if (pid > 0 && pid !== process.pid) {
      try { process.kill(pid, 0); hidup = true; }
      catch (eK) { hidup = (eK && eK.code === 'EPERM'); }   // EPERM = proses ada tapi bukan milik kita
    }
  } catch (e) { /* kunci rusak / kosong — dianggap mati */ }
  if (hidup) {
    console.log('[kunci] sesi dipegang proses lain — proses ini TIDAK membuka socket WA (hanya server status)');
    return;
  }
  try { fs.unlinkSync(KUNCI_SESI); } catch (e) {}
  try { fs.writeFileSync(KUNCI_SESI, String(process.pid)); pemilikKunci = true; }
  catch (e) { console.error('[kunci] gagal mengambil alih: ' + e.message); }
}
/* laporan status utk proses non-pemilik (dibaca dari file milik pemegang) */
function bacaStatusPemilik() {
  try {
    const st = fs.statSync(FILE_STATUS);
    if (Date.now() - st.mtimeMs > 90000) {
      return { login: false, no: null, info: 'proses pemegang sesi tidak aktif — restart aplikasi', waktu: st.mtime.toISOString() };
    }
    const d = JSON.parse(fs.readFileSync(FILE_STATUS, 'utf8'));
    if (d && typeof d === 'object') { d.ok = true; return d; }
  } catch (e) { /* belum ada laporan */ }
  return { login: false, no: null, info: 'proses pemegang sesi belum melapor', waktu: '' };
}

/* ---------- server status (wajib di shared hosting: host butuh proses listen port) ---------- */
function jalankanStatusServer() {
  /* Passenger/cPanel: port diabaikan (socket diganti Passenger) — listen() tetap
     WAJIB dipanggil supaya Passenger menganggap app siap; tanpa itu request
     menggantung (timeout 0 byte). Default 3210 utk pemakaian lokal. */
  const port = Number(process.env.PORT || KONFIG.status_port || 3210);
  const srv = http.createServer((req, res) => {
    const kirim = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj, null, 2));
    };
    if (KEY) {
      const hk = String(req.headers['x-wa-key'] || '');
      const sama = hk.length === KEY.length && crypto.timingSafeEqual(Buffer.from(hk), Buffer.from(KEY));
      if (!sama) { console.log('[status] akses ditolak — X-WA-Key salah'); return kirim(401, { error: 'key tidak valid' }); }
    }
    /* proses non-pemilik kunci: laporkan status milik pemegang (baca file) */
    if (!pemilikKunci) { return kirim(200, Object.assign({ ok: true, antre: false, api: API, node: process.version }, bacaStatusPemilik())); }
    return kirim(200, {
      ok: true,
      login: !!loginNo,
      no: loginNo || null,
      antre: jalanAntre,
      info: infoTerakhir,
      api: API,
      api_err: apiError,
      kirim: infoKirim,
      node: process.version,
      waktu: new Date().toISOString(),
    });
  });
  srv.on('error', (e) => console.error('[status] server status tidak bisa berjalan: ' + e.message));
  srv.listen(port, () => console.log('[status] server status berjalan di port ' + port + (KEY ? ' (dikunci X-WA-Key)' : ' (tanpa key)')));
}

/* ---------- kirim kwitansi dari antrean (poll tiap 5 detik) ---------- */
/* Koneksi sedang mati saat ini — jangan tarik antrean (item jadi 'proses' lalu
   gagal terus). Cek sambung + socket masih punya user. */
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
   siklus. Tanpa ini baris tetap 'proses' lalu dipulihkan server → pesan yang
   SEBENARNYA sudah terkirim jadi dikirim ULANG (dobel) atau ditandai 'gagal'.
   id di peta ini juga disaring saat ambil antrean supaya tak dikirim dua kali. */
const laporTertunda = new Map();           // id baris -> waktu laporan pertama gagal (ms)
const MAKS_TUNDA_LAPOR = 10 * 60 * 1000;
/* peristiwa kirim terakhir — dikirim ke panel lewat status bridge ("Info bot")
   supaya terlihat kapan pesan terakhir terkirim/gagal/tunda tanpa buka log */
let infoKirim = '';
const catatKirim = (t) => { infoKirim = t + ' • ' + new Date().toISOString(); tulisStatusFile(); };

function mulaiAntre() {
  if (jalanAntre) return;
  jalanAntre = true;
  tulisStatusFile();                     // supaya panel (lewat proses non-pemilik) ikut melihat loop antre hidup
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
      /* sudah terkirim tapi laporannya belum sampai — JANGAN dikirim ulang */
      if (laporTertunda.has(it.id)) { continue; }
      /* koneksi putus di tengah antrean -> kembalikan SEMUA sisa item ke antre
         (bukan ditandai gagal); kalau bot tiba-tiba mati, server tetap memulihkan
         baris 'proses' setelah 2 menit) */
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
           WhatsApp minta retry; id baris antre dicatat utk deteksi gagal ack.
           Payload kirim (jid/teks/URL gambar) ikut disimpan utk kirim ulang
           otomatis saat ack ERROR — buffer gambar tidak ikut (hemat berkas). */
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
          try { await api({ p: 'kwitansi' }, { act: 'gagal', token, id: it.id, pesan: String(e.message || e).slice(0, 200) }); }
          catch (e2) { console.error('[lapor] gagal menandai gagal ' + it.id + ': ' + e2.message + ' — baris tetap proses, dipulihkan server'); }
          console.error('[gagal] ' + it.no_hp + ': ' + e.message);
          catatKirim('✖ gagal ' + it.no_hp + ' — ' + String(e.message || e).slice(0, 60));
        }
        continue;
      }
      /* kirim SUKSES — laporan dipisah dari blok kirim: bila POST selesai gagal,
         pesan SEBENARNYA sudah terkirim → jangan ditandai gagal/diulang (dulu ikut
         masuk catch → baris 'proses' dipulihkan server → dikirim dobel / 'gagal'). */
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
   Ack ERROR berarti penerima tidak bisa menampilkan pesan (gagal dekripsi).
   Retry Baileys (getMessage) biasanya memperbaikinya dalam hitungan detik —
   karenanya pengulangan ditunda 15 dtk dan dibatalkan begitu DELIVERY_ACK tiba.
   Bila retry tak pernah datang (mis. penyimpanan memori hilang karena restart),
   pesan dikirim ulang sebagai pesan BARU supaya penerima tetap mendapat isinya.
   Tautan URL gambar diambil ulang dari API (payload asli tak menyimpan buffer). */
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
    } catch (e) { /* gagal ambil gambar — kirim teksnya saja, sama dgn perilaku kirim awal */ }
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

/* ---------- pairing code: aplikasi minta nomor -> bot minta kode resmi ke WhatsApp ---------- */
let lastMintakode = 0;
let tungguUlang = 0;
function mulaiPollKode() {
  if (jalanPollKode) return;                  // jangan tumpuk interval tiap reconnect
  jalanPollKode = true;
  setInterval(async () => {
    const sock = sockAktif;
    if (!sock) return;
    if (sock.user) return;                    // sudah login — tak perlu kode
    if (Date.now() < tungguUlang) return;     // jeda anti-spam setelah gagal
    let st;
    try { st = await api({ p: 'wa' }); }
    catch (e) { return; }
    const mk = Number(st.mintakode || 0);
    if (mk > 0 && mk !== lastMintakode && st.no) {
      try {
        console.log('[pair] minta kode pairing untuk ' + st.no + ' …');
        const kode = await sock.requestPairingCode(String(st.no));
        lastMintakode = mk;
        await api({ p: 'wa' }, { act: 'kodepair', kode });
        console.log('[pair] kode pairing: ' + kode + ' (masukkan di HP: WhatsApp > Perangkat tertaut > Tautkan dengan nomor telepon)');
      } catch (e) {
        console.error('[pair] gagal: ' + e.message);
        tungguUlang = Date.now() + 15000;                   // coba lagi 15 detik kemudian
      }
    }
  }, 2500);
}

/* ---------- koneksi WhatsApp ---------- */
async function start() {
  if (!pemilikKunci) return;        /* proses lain memegang sesi — jangan buka socket WA (conflict) */
  capInfo('menghubungkan');
  const { state, saveCreds } = await useMultiFileAuthState(SEKSI);
  /* Versi WhatsApp Web harus terbaru - server WA menolak klien lama dgn 405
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
    auth: state,
    version,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    browser: ['Keuangan Pondok', 'Chrome', '1.0.0'],
    /* WA meminta ulang isi pesan bila penerima gagal mendekrpsi — tanpa ini
       pesan permanen "Menunggu pesan ini…" di penerima (dokumentasi Baileys).
       Ambil dari record (isi) — tersimpan di memori & bot/pesan-terkirim.json,
       jadi retry tetap terjawab walau proses pernah restart. */
    getMessage: async (key) => (key && key.id ? ((pesanTerkirim.get(key.id) || {}).isi || undefined) : undefined)
  });

  /* socket terbaru yang dipakai antrean kirim & poll kode pairing */
  sockAktif = sock;
  sambung = false;

  sock.ev.on('creds.update', saveCreds);
  mulaiPollKode();

  /* status pengiriman dari WhatsApp:
     - DELIVERY_ACK/READ/PLAYED -> pesan sampai: hapus penanda & batalkan
       jadwal kirim ulang (mencegah duplikat bila retry Baileys sudah berhasil);
     - ERROR -> penerima tidak bisa menampilkan pesan. Beri jeda 15 dtk supaya
       retry Baileys (getMessage) sempat menjawab lebih dulu; kalau tak ada
       DELIVERY_ACK sampai jeda habis, kirim ulang sebagai pesan baru. Bila tak
       ada payload (entri lama / sudah pernah diulang) — perilaku lama: tandai
       baris antrean 'gagal' setelah 1,2 dtk (baris sudah sempat 'terkirim'). */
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
      if (sudahUlang.has(kunci)) continue;                 // sudah/sedang dikirim ulang — jangan tandai gagal lagi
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
     mediaKey kedaluwarsa). Baileys 6.7.24 tak punya API respons re-upload,
     jadi satu-satunya perbaikan praktis: kirim ulang gambar sbg pesan baru
     (ambil ulang dari URL lewat API). Sekali per pesan (sudahUlang). */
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
      console.log('[qr] QR baru diterima — dikirim ke aplikasi (buka menu Pengaturan)');
      capInfo('QR baru');
      try { await api({ p: 'wa' }, { act: 'qr', qr }); }
      catch (e) { console.error('[qr] gagal kirim ke aplikasi: ' + e.message); }
    }

    if (connection === 'open') {
      const no = (sock.user && sock.user.id) || '';
      loginNo = no;
      sambung = true;
      capInfo('login ' + no);
      console.log('[open] Tersambung sebagai ' + (sock.user && sock.user.name ? sock.user.name : no));
      try { await api({ p: 'wa' }, { act: 'status', status: 'login', no }); }
      catch (e) { console.error('[open] gagal lapor login ke aplikasi: ' + e.message); }
      if (!token) {
        try { token = (await api({ p: 'kwitansi', limit: '1' })).token || ''; } catch (e) {}
      }
      mulaiAntre();
    }

    if (connection === 'close') {
      const code = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output
        ? lastDisconnect.error.output.statusCode : 0;
      const keluar = code === DisconnectReason.loggedOut;
      loginNo = '';
      sambung = false;
      const pesanErr = (lastDisconnect && lastDisconnect.error && lastDisconnect.error.message) ? String(lastDisconnect.error.message).slice(0, 80) : '';
      capInfo('putus ' + code + (pesanErr ? ' (' + pesanErr + ')' : ''));
      console.log('[close] Terputus (' + code + ')' + (keluar ? ' — sudah keluar' : ' — menyambung ulang…') + (pesanErr ? ' — ' + pesanErr : ''));
      try { await api({ p: 'wa' }, keluar ? { act: 'logout' } : { act: 'status', status: 'terputus' }); } catch (e) {}
      if (!keluar) {
        /* satu jadwal start() ulang — 'close' bisa berulang, jangan menumpuk */
        if (timerMulai) clearTimeout(timerMulai);
        timerMulai = setTimeout(() => { timerMulai = null; startDenganUlang(); }, 3000);
      }
      else {
        /* logout: hapus kredensial lalu mulai ulang — QR baru muncul tanpa perlu
           restart manual (penting di shared hosting yang tak punya akses terminal) */
        console.log('Sesi keluar — menghapus bot/sesi lalu memulai ulang untuk QR baru…');
        try { fs.rmSync(SEKSI, { recursive: true, force: true }); } catch (e) {}
        if (timerMulai) clearTimeout(timerMulai);
        timerMulai = setTimeout(() => { timerMulai = null; startDenganUlang(); }, 1500);
      }
    }
  });
}

/* ---------- jaga berkas pesan ikut tertulis walau proses berhenti ----------
   'exit' mencakup process.exit(); sinyal default (SIGTERM/SIGKILL hosting)
   TIDAK memicu 'exit', jadi SIGINT/SIGTERM diterjemahkan ke exit dulu.
   uncaughtException: simpan lalu keluar (hosting memulihkan proses);
   unhandledRejection: cukup dicatat — jangan membunuh bot karena satu promise. */
process.on('exit', tulisPesanSekarang);
process.on('exit', () => { if (pemilikKunci) { try { fs.unlinkSync(KUNCI_SESI); } catch (e) {} } });
process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
process.on('uncaughtException', (e) => { console.error('[fatal] ' + ((e && e.stack) || e)); process.exit(1); });
process.on('unhandledRejection', (e) => { console.error('[reject] ' + ((e && e.stack) || e)); });

/* start() gagal TIDAK menghentikan proses (dulu process.exit → Passenger
   restart → loop tanpa keterangan). Catat di status + coba lagi 10 dtk. */
function startDenganUlang() {
  start().catch((e) => {
    console.error(e);
    capInfo('gagal start: ' + String((e && e.message) || e).slice(0, 120));
    if (timerMulai) clearTimeout(timerMulai);
    timerMulai = setTimeout(() => { timerMulai = null; startDenganUlang(); }, 10000);
  });
}
ambilKunciSesi();
jalankanStatusServer();
startDenganUlang();
