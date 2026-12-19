<?php
/**
 * Migrasi sekali-jalan — baris JURNAL tarik tunai kas admin lama → baris transaksi saja.
 *
 * Aturan (keputusan user): tarik tunai kas admin TIDAK masuk jurnal — hanya baris
 * `transaksi` yang mengurangi Saldo CASH. Data lama masih punya baris jurnal
 * `tipe=setor-admin` (sumber_dana kosong → tidak ikut baris 3) berpasangan dengan
 * satu baris transaksi. Dua baris untuk satu kejadian = dobel di daftar jurnal.
 *
 * Yang dilakukan skrip ini (per baris jurnal `tipe=setor-admin` yang punya pasangan):
 *   → transaksi pasangannya diberi penanda `tipe=setor-admin` (+ `pencatat`, `no_bkk`,
 *     `akun`, `ket_upj` disalin dari jurnal bila kosong) supaya tetap terhitung di
 *     `tarik_tunai_admin_total`, tetap dikeluarkan dari rincian penyebab, dan tampil
 *     persis seperti tarik tunai gaya baru
 *   → baris jurnalnya DIHAPUS (tidak lagi muncul di Jurnal Kas Keluar / daftar jurnal)
 *
 * TIDAK disentuh: baris jurnal tanpa transaksi pasangan, atau yang `sumber_dana`-nya
 * terisi (ikut baris 3 — menghapusnya akan mengubah angka).
 *
 * TIDAK mengubah satu pun angka saldo/bank/cash/selisih (sudah diverifikasi terhadap
 * data hosting: baris 1, baris 2, baris 3, Selisih 0, tarik_tunai_admin, 5 baris
 * rincian Saldo CASH & riwayat UPJ identik — hanya jumlah baris jurnal berkurang).
 *
 * Idempoten — aman dijalankan berulang; jurnal yang sudah tak ada dibiarkan.
 * Hanya membaca/menulis file data — TANPA sesi, tanpa antrean WA.
 * Jalankan lewat CLI saat aplikasi tidak sedang dipakai:
 *
 *   php migrate-tarik-lama.php --dry   tampilkan rencana (tanpa menulis apa pun)
 *   php migrate-tarik-lama.php         terapkan
 */

if (PHP_SAPI !== 'cli') {
    http_response_code(403);
    exit("Skrip ini hanya bisa dijalankan lewat CLI: php migrate-tarik-lama.php\n");
}

$root = __DIR__;
$dry  = in_array('--dry', $argv ?? [], true);

$berkas = [];
foreach ((glob("$root/data/tahun/*.json") ?: []) as $f) { $berkas[] = $f; }
if (is_file("$root/data/db.json")) { $berkas[] = "$root/data/db.json"; }

$hapus = 0;
$lewati = 0;
$berkasDiubah = 0;

echo ($dry ? '[DRY RUN] rencana migrasi — tidak ada file yang ditulis' : 'MIGRASI DIJALANKAN'), "\n";
echo str_repeat('-', 72), "\n";

foreach ($berkas as $f) {
    $isi = json_decode((string)@file_get_contents($f), true);
    if (!is_array($isi) || empty($isi['jurnal']) || !is_array($isi['jurnal'])) { continue; }

    $jurnal    = $isi['jurnal'];
    $transaksi = (isset($isi['transaksi']) && is_array($isi['transaksi'])) ? $isi['transaksi'] : [];

    /* indeks baris transaksi per ref (pasangan jurnal) */
    $idx = [];
    foreach ($transaksi as $i => $t) {
        $r = (string)($t['ref'] ?? '');
        if ($r !== '') { $idx[$r][] = $i; }
    }

    $buang = [];
    foreach ($jurnal as $i => $j) {
        if ((string)($j['tipe'] ?? '') !== 'setor-admin') { continue; }
        $id  = (string)($j['id'] ?? '');
        $pas = $idx[$id] ?? [];
        $ket = basename(dirname($f)) . '/' . basename($f);

        if (!$pas) {
            printf("LEWAT   %-42s %s — tanpa transaksi pasangan\n", $ket, $id);
            $lewati++;
            continue;
        }
        if (trim((string)($j['sumber_dana'] ?? '')) !== '') {
            printf("LEWAT   %-42s %s — sumber_dana terisi (ikut baris 3)\n", $ket, $id);
            $lewati++;
            continue;
        }

        $n = (float)($j['nominal'] ?? 0);
        $idTrans = [];
        foreach ($pas as $ti) { $idTrans[] = (string)($transaksi[$ti]['id'] ?? '?'); }
        printf("HAPUS   %-42s %s  %s  Rp %s  → transaksi %s ditandai tipe=setor-admin\n",
            $ket, $id, (string)($j['no_bkk'] ?? '-'), number_format($n, 0, ',', '.'), implode(',', $idTrans));

        $buang[$i] = true;
        foreach ($pas as $ti) {
            $t = $transaksi[$ti];
            $t['tipe']     = 'setor-admin';
            $t['pencatat'] = trim((string)($t['pencatat'] ?? '')) !== '' ? $t['pencatat'] : (string)($j['pencatat'] ?? 'upj');
            $t['no_bkk']   = trim((string)($t['no_bkk'] ?? ''))   !== '' ? $t['no_bkk']   : (string)($j['no_bkk'] ?? '');
            $t['akun']     = trim((string)($t['akun'] ?? ''))     !== '' ? $t['akun']     : (string)($j['akun'] ?? 'Tarik Tunai Kas Admin');
            $t['ket_upj']  = trim((string)($t['ket_upj'] ?? ''))  !== '' ? $t['ket_upj']  : (string)($j['keterangan'] ?? '');
            $transaksi[$ti] = $t;
        }
        $hapus++;
    }

    if (!$buang) { continue; }
    $berkasDiubah++;
    if ($dry) { continue; }

    $baru = [];
    foreach ($jurnal as $i => $j) {
        if (isset($buang[$i])) { continue; }
        $baru[] = $j;
    }
    $isi['jurnal']    = $baru;
    $isi['transaksi'] = $transaksi;
    file_put_contents($f, json_encode($isi, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE));
}

echo str_repeat('-', 72), "\n";
printf("%d baris jurnal tarik lama %s, %d dilewati, %d berkas %s.\n",
    $hapus, $dry ? 'akan dihapus' : 'dihapus', $lewati, $berkasDiubah,
    $dry ? 'akan ditulis' : 'ditulis');
if ($lewati > 0) {
    echo "Yang dilewati sengaja tidak diubah (lihat pesan LEWAT di atas) — angka tetap utuh.\n";
}
if ($dry && $hapus > 0) {
    echo "Jalankan ulang TANPA --dry untuk menerapkan.\n";
}
