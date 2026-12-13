# Menyalakan Bot WA di LATAR BELAKANG (proses tersembunyi) - dipanggil lewat run.bat
# Log: bot\log\bot.log + bot\log\bot-err.log | Hentikan: berhenti.bat (folder aplikasi)
# Kenapa terpisah dari start.bat: supaya bot tetap hidup tanpa harus menunggu jendela terbuka.
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$log  = Join-Path $root 'log'
New-Item -ItemType Directory -Force -Path $log | Out-Null

$PORT = 3210

function PortHidup([int]$p) {
    $null -ne (Get-NetTCPConnection -State Listen -LocalPort $p -ErrorAction SilentlyContinue | Select-Object -First 1)
}

if (PortHidup $PORT) {
    Write-Host "[bot] sudah hidup di 127.0.0.1:$PORT - tidak dinyalakan dobel (2 proses dgn sesi sama = WA putus conflict)" -ForegroundColor Yellow
} else {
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
    if (PortHidup $PORT) { Write-Host "[bot] HIDUP - bridge 127.0.0.1:$PORT (log: log\bot.log)" -ForegroundColor Green }
    else { Write-Host '[bot] GAGAL - cek log\bot-err.log' -ForegroundColor Red; exit 1 }
}

# status WA: sudah login atau perlu scan QR
try {
    $cfg = Get-Content (Join-Path $root 'config.json') -Raw | ConvertFrom-Json
    $h = @{}
    if ($cfg.wa_key) { $h['X-WA-Key'] = $cfg.wa_key }
    $b = Invoke-RestMethod "http://127.0.0.1:$PORT/" -Headers $h -TimeoutSec 5
    if ($b.login) { Write-Host "Bridge: WA terhubung $($b.no)" -ForegroundColor Green }
    else { Write-Host 'Bridge: hidup tapi WA belum terhubung - buka Pengaturan > Koneksi WA Bridge, scan QR' -ForegroundColor Yellow }
} catch {
    Write-Host 'Bridge port terbuka tapi belum merespons - tunggu 1 detik lalu buka panel WA Bridge' -ForegroundColor Yellow
}
