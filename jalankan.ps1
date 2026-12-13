# Menyalakan server API (php -S :8099) + Bot WA (node, tanpa port - status di data/wa.json) - lewat jalankan.bat
# Paksa ulang:  .\jalankan.ps1        Mode jaga (auto-restart):  .\jalankan.ps1 -Jaga
param([switch]$Jaga)

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$log  = Join-Path $root 'log'
New-Item -ItemType Directory -Force -Path $log | Out-Null

$API_PORT = 8099

# Bot lokal bisa dimatikan total via bot/config.json -> "nonaktif": true
# (WhatsApp hanya jalan di hosting — dua bot dgn sesi sama = WA saling menendang)
$BotNonaktif = $false
try {
    $cfg = Get-Content (Join-Path $root 'bot\config.json') -Raw -ErrorAction Stop | ConvertFrom-Json
    $BotNonaktif = ($cfg.nonaktif -eq $true -or $cfg.nonaktif -eq 'true')
} catch { $BotNonaktif = $false }

function PortHidup([int]$port) {
    $null -ne (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue | Select-Object -First 1)
}

function CariPhp {
    $c = Get-Command php -ErrorAction SilentlyContinue
    if ($c) { return $c.Source }
    $w = Get-ChildItem (Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages') -Filter php.exe -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($w) { return $w.FullName }
    return $null
}

function ProsesAda([string]$filter) {
    Get-CimInstance Win32_Process -Filter $filter -ErrorAction SilentlyContinue | Select-Object -First 1
}

function MulaiProses([string]$file, [string[]]$arg, [string]$wd, [string]$out, [string]$err) {
    try {
        Start-Process -FilePath $file -ArgumentList $arg -WorkingDirectory $wd -WindowStyle Hidden `
            -RedirectStandardOutput $out -RedirectStandardError $err -ErrorAction Stop
    } catch {
        # log masih dipegang proses lama -> jalankan tanpa redirect supaya tetap hidup
        Start-Process -FilePath $file -ArgumentList $arg -WorkingDirectory $wd -WindowStyle Hidden
    }
}

function NyalakanApi {
    if (ProsesAda "Name='php.exe'" | Where-Object { $_.CommandLine -like "*127.0.0.1:$API_PORT*" }) {
        Write-Host "[api] proses php sudah berjalan"; return
    }
    if (PortHidup $API_PORT) { Write-Host "[api] sudah hidup di 127.0.0.1:$API_PORT"; return }
    $php = CariPhp
    if (-not $php) { Write-Host '[api] GAGAL - php.exe tidak ditemukan di PATH' -ForegroundColor Red; return }
    MulaiProses $php @('-S', "127.0.0.1:$API_PORT", '-t', $root) $root (Join-Path $log 'api.log') (Join-Path $log 'api-err.log')
    Start-Sleep -Seconds 2
    if (PortHidup $API_PORT) { Write-Host "[api] HIDUP - http://127.0.0.1:$API_PORT" -ForegroundColor Green }
    else { Write-Host "[api] GAGAL - cek log\api-err.log" -ForegroundColor Red }
}

function NyalakanBot {
    if ($BotNonaktif) {
        Write-Host '[bot] NONAKTIF - bot lokal sengaja dimatikan (bot/config.json: nonaktif=true)' -ForegroundColor Yellow
        Write-Host '[bot] WhatsApp hanya dijalankan di hosting; hapus flag itu utk menyalakan bot lokal' -ForegroundColor Yellow
        return
    }
    if (ProsesAda "Name='node.exe'" | Where-Object { $_.CommandLine -like '*index.js*' }) {
        Write-Host '[bot] proses node index.js sudah berjalan'; return
    }
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Write-Host '[bot] GAGAL - node tidak ditemukan di PATH' -ForegroundColor Red; return }
    MulaiProses 'node' @('index.js') (Join-Path $root 'bot') (Join-Path $log 'bot.log') (Join-Path $log 'bot-err.log')
    Start-Sleep -Seconds 3
    if (ProsesAda "Name='node.exe'" | Where-Object { $_.CommandLine -like '*index.js*' }) {
        Write-Host '[bot] HIDUP (status/QR: aplikasi > Pengaturan > WhatsApp)' -ForegroundColor Green
    } else { Write-Host '[bot] GAGAL - cek log\bot-err.log' -ForegroundColor Red }
}

function Status {
    $apiOk = PortHidup $API_PORT
    $botOk = [bool](ProsesAda "Name='node.exe'" | Where-Object { $_.CommandLine -like '*index.js*' })
    Write-Host ''
    Write-Host ("Status: API = " + $(if ($apiOk) { 'HIDUP' } else { 'MATI' }) + "  |  Bot = " + $(if ($botOk) { 'HIDUP' } else { 'MATI' }))
    if ($BotNonaktif) { Write-Host 'Bot lokal NONAKTIF (bot/config.json) - WhatsApp hanya dijalankan di hosting' -ForegroundColor Yellow }
    if ($apiOk) {
        try {
            $v = Invoke-RestMethod "http://127.0.0.1:$API_PORT/api.php?p=versi" -TimeoutSec 4
            Write-Host "API merespons (sidik jari $($v.v))"
        } catch { Write-Host 'API port terbuka tapi tidak merespons' -ForegroundColor Yellow }
    }
    if ($botOk) {
        try {
            $wa = Get-Content (Join-Path $root 'data\wa.json') -Raw -ErrorAction Stop | ConvertFrom-Json
            if ($wa.status -eq 'login') { Write-Host "WA: terhubung $($wa.no)" -ForegroundColor Green }
            elseif ($wa.status -eq 'menunggu_scan') { Write-Host 'WA: menunggu scan QR - buka Pengaturan > WhatsApp' -ForegroundColor Yellow }
            else { Write-Host "WA: $($wa.status)" -ForegroundColor Yellow }
        } catch { Write-Host 'Bot hidup - menunggu data (data/wa.json belum ada)' -ForegroundColor Yellow }
    }
}

Write-Host '=== Menyalakan aplikasi Keuangan (API + Bot WA) ==='
NyalakanApi
NyalakanBot
Status

if ($Jaga) {
    Write-Host ''
    Write-Host 'Mode JAGA aktif - jendela ini memantau & menyalakan ulang otomatis tiap 15 detik. Ctrl+C untuk berhenti.' -ForegroundColor Cyan
    while ($true) {
        Start-Sleep -Seconds 15
        if (-not (PortHidup $API_PORT)) { Write-Host "[$(Get-Date -Format 'HH:mm:ss')] API mati - menyalakan ulang..."; NyalakanApi }
        if (-not $BotNonaktif -and -not (ProsesAda "Name='node.exe'" | Where-Object { $_.CommandLine -like '*index.js*' })) {
            Write-Host "[$(Get-Date -Format 'HH:mm:ss')] Bot mati - menyalakan ulang..."; NyalakanBot
        }
    }
}
