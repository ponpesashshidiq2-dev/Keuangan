/**
 * Penyimpanan pesan terkirim ke DISK utk mekanisme retry WhatsApp.
 *
 * Bila penerima gagal mendekripsi pesan, WhatsApp meminta kami kirim ulang dan
 * Baileys memanggil getMessage(key) — tanpa isi pesan tersedia, penerima terjebak
 * "Menunggu pesan ini. Tindakan ini mungkin membutuhkan waktu beberapa saat."
 * selamanya. Penyimpanan memori saja tidak cukup: proses bot bisa restart
 * (hosting recycle) di antara kirim dan permintaan retry, sehingga berkas di
 * sini yang membuat retry tetap terjawab.
 *
 * Format berkas: JSON array [ [id, record], ... ] — record = { isi, kirim, itemId, waktu }.
 * Field Buffer (mediaKey, dsb.) dikodekan base64 lewat { __b64 } supaya aman
 * ditulis-dibaca ulang; field gambar TIDAK ikut disimpan (hanya jid/teks/URL),
 * supaya berkas tetap kecil dan pesan masih bisa dikirim ulang setelah restart.
 */
const fs = require('fs');

const MAKS_ENTRI  = 800;                       // jumlah pesan terbaru yang disimpan
const MAKS_BERKAS = 4 * 1024 * 1024;           // 4 MB — lewat dari ini, buang yang terlama

function pengode(k, v) {   // catatan: (k, v) wajib — argumen pertama replacer JSON adalah key, bukan value
  if (v && v.type === 'Buffer' && Array.isArray(v.data)) {
    return { __b64: Buffer.from(v.data).toString('base64') };
  }
  return v;
}
function pembuka(k, v) {
  if (v && typeof v === 'object' && typeof v.__b64 === 'string') {
    return Buffer.from(v.__b64, 'base64');
  }
  return v;
}

/** Baca berkas -> Map(id -> record). Berkas tidak ada/rusak = Map kosong (bukan error). */
function muatPesan(file) {
  const map = new Map();
  try {
    const arr = JSON.parse(fs.readFileSync(file, 'utf8'), pembuka);
    if (Array.isArray(arr)) {
      for (const e of arr) {
        if (Array.isArray(e) && e[0] && e[1] && e[1].isi) map.set(e[0], e[1]);
      }
    }
  } catch (e) { /* berkas belum ada / korup — mulai kosong, dicatat saat pertama kirim */ }
  return map;
}

/** Tulis Map ke berkas (atomik: tulis .tmp lalu rename). Entri terlama dibuang bila melebihi batas. */
function tulisPesan(file, map) {
  if (!map || !map.size) return;
  let entri = [...map.entries()].slice(-MAKS_ENTRI);
  let s = JSON.stringify(entri, pengode);
  /* buang separuh terlama selama melebihi batas ukuran (entri berat bisa
     membuat file besar walau jumlahnya sedikit — batas jumlah saja tak cukup) */
  while (s.length > MAKS_BERKAS && entri.length > 1) {
    entri = entri.slice(Math.floor(entri.length / 2));
    s = JSON.stringify(entri, pengode);
  }
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, s, 'utf8');
  fs.renameSync(tmp, file);
}

module.exports = { muatPesan, tulisPesan, MAKS_ENTRI, MAKS_BERKAS };
