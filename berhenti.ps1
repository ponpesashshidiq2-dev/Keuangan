# Mematikan server API (php :8099) + Bot WA (node :3210) - lewat berhenti.bat
$API_PORT = 8099
$BOT_PORT = 3210
$mati = 0

# PEMANTAU auto-restart dimatikan PERTAMA kali - kalau tidak, bot yang barusan
# dimatikan langsung dinyalakan lagi oleh bot\run.ps1 / jendela bot\start.bat
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like '*run.ps1*' } | ForEach-Object {
        Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
        Write-Host "[bot] pemantau auto-restart run.ps1 (pid $($_.ProcessId)) dimatikan"; $mati++
    }
Get-CimInstance Win32_Process -Filter "Name='cmd.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like '*start.bat*' } | ForEach-Object {
        Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
        Write-Host "[bot] jendela start.bat (pid $($_.ProcessId)) dimatikan"; $mati++
    }

# proses node index.js (bot) - matikan walau port-nya belum sempat terbuka
Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like '*index.js*' } | ForEach-Object {
        Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
        Write-Host "[bot] proses node (pid $($_.ProcessId)) dimatikan"; $mati++
    }

# proses php server aplikasi (termasuk yang port-nya gagal terbuka / duplikat)
Get-CimInstance Win32_Process -Filter "Name='php.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like "*127.0.0.1:$API_PORT*" } | ForEach-Object {
        Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
        Write-Host "[api] proses php (pid $($_.ProcessId)) dimatikan"; $mati++
    }

# pemilik port API & bot (proses lain yang masih menempel)
foreach ($port in $API_PORT, $BOT_PORT) {
    Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue | ForEach-Object {
        $p = Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue
        if ($p -and $p.ProcessName -match 'php|node') {
            Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
            Write-Host "[$port] proses $($p.ProcessName) (pid $($p.Id)) dimatikan"; $mati++
        }
    }
}

if ($mati -eq 0) { Write-Host 'Tidak ada proses API/bot yang berjalan.' }
else { Write-Host "Selesai - $mati proses dimatikan." }
