# Menyalakan Bot WA di LATAR BELAKANG + PEMANTAU auto-restart - dipanggil lewat run.bat
# Log: bot\log\bot.log + bot\log\bot-err.log
# Bot mati -> dinyalakan ulang OTOMATIS tiap 15 detik selama jendela ini terbuka.
# Hentikan: berhenti.bat (folder aplikasi) - mematikan pemantau ini + bot, atau tutup jendela run.bat.
# Status/QR dibaca dari data/wa.json (ditulis bot langsung - tanpa server bridge/port).
# $PSScriptRoot kosong bila script dipanggil tanpa file (mis. uji via scriptblock) - pakai lokasi sekarang
$root = if ($PSScriptRoot) { $PSScriptRoot }
        elseif ($MyInvocation.MyCommand.Path) { Split-Path -Parent $MyInvocation.MyCommand.Path }
        else { (Get-Location).Path }
$log  = Join-Path $root 'log'
New-Item -ItemType Directory -Force -Path $log | Out-Null

# SAKELAR MATI TOTAL: config.json "nonaktif": true -> bot lokal tak boleh jalan
# (WhatsApp hanya di hosting; dua bot dgn sesi sama = WA saling menendang)
try {
    $cfg = Get-Content (Join-Path $root 'config.json') -Raw -ErrorAction Stop | ConvertFrom-Json
    if ($cfg.nonaktif -eq $true -or $cfg.nonaktif -eq 'true') {
        Write-Host '[bot] Bot lokal NONAKTIF (config.json: "nonaktif": true) - tidak dinyalakan.' -ForegroundColor Yellow
        Write-Host '[bot] WhatsApp hanya dijalankan di hosting agar koneksi tidak saling menendang.' -ForegroundColor Yellow
        Write-Host '[bot] Untuk menyalakan bot lokal lagi: hapus "nonaktif" dari config.json, lalu jalankan ulang.' -ForegroundColor Yellow
        exit 0
    }
} catch { }

function ProsesBot {
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -like '*index.js*' } | Select-Object -First 1
}
function BotHidup { [bool](ProsesBot) }

function NyalakanBot {
    if (BotHidup) {
        Write-Host '[bot] sudah hidup - tidak dinyalakan dobel (2 proses dgn sesi sama = WA putus conflict)' -ForegroundColor Yellow
        return
    }
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
        Write-Host '[bot] GAGAL - node tidak ditemukan di PATH' -ForegroundColor Red
        exit 1
    }
    if (-not (Test-Path (Join-Path $root 'node_modules'))) {
        Write-Host '[bot] node_modules belum ada - npm install dulu...' -ForegroundColor Yellow
        Push-Location $root
        try { & npm install } catch { Write-Host ('[bot] GAGAL npm install: ' + $_.Exception.Message) -ForegroundColor Red }
        Pop-Location
    }
    $out = Join-Path $log 'bot.log'
    $err = Join-Path $log 'bot-err.log'
    try {
        Start-Process -FilePath 'node' -ArgumentList 'index.js' -WorkingDirectory $root -WindowStyle Hidden `
            -RedirectStandardOutput $out -RedirectStandardError $err -ErrorAction Stop
    } catch {
        # log masih dipegang proses lama -> jalankan tanpa redirect supaya tetap hidup
        Start-Process -FilePath 'node' -ArgumentList 'index.js' -WorkingDirectory $root -WindowStyle Hidden
    }
    Start-Sleep -Seconds 3
    if (BotHidup) { Write-Host '[bot] HIDUP (log: log\bot.log) - status/QR: aplikasi > Pengaturan > WhatsApp' -ForegroundColor Green }
    else { Write-Host '[bot] GAGAL - cek log\bot-err.log' -ForegroundColor Red }
}

NyalakanBot

# status WA: sudah login atau perlu scan QR (dibaca dari data/wa.json)
try {
    $waFile = Join-Path (Split-Path -Parent $root) 'data\wa.json'
    $wa = Get-Content $waFile -Raw -ErrorAction Stop | ConvertFrom-Json
    if ($wa.status -eq 'login') { Write-Host "WA: terhubung $($wa.no)" -ForegroundColor Green }
    elseif ($wa.status -eq 'menunggu_scan') { Write-Host 'WA: menunggu scan QR - buka aplikasi > Pengaturan > WhatsApp' -ForegroundColor Yellow }
    else { Write-Host "WA: $($wa.status) - buka aplikasi > Pengaturan > WhatsApp" -ForegroundColor Yellow }
} catch {
    Write-Host 'WA: menunggu data bot (data/wa.json belum ada) - buka aplikasi > Pengaturan > WhatsApp' -ForegroundColor Yellow
}

# PEMANTAU: nyalakan ulang otomatis bila bot mati
Write-Host '[bot] PEMANTAU aktif - bot dinyalakan ulang OTOMATIS bila mati (tutup jendela ini utk berhenti memantau)' -ForegroundColor Cyan
while ($true) {
    Start-Sleep -Seconds 15
    if (-not (BotHidup)) {
        Write-Host "[$(Get-Date -Format 'HH:mm:ss')] bot mati - menyalakan ulang..." -ForegroundColor Yellow
        NyalakanBot
    }
}
