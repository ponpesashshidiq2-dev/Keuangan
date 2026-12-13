@echo off
rem Bot WA - mode DEPAN: QR/console tampil di jendela ini.
rem Bila bot mati, dinyalakan ulang OTOMATIS tiap 5 detik. Tutup jendela ini utk berhenti.
cd /d "%~dp0"
where node >nul 2>nul || (echo [bot] GAGAL - node tidak ada di PATH & pause & exit /b 1)
if not exist "node_modules" (
  echo [bot] node_modules belum ada - npm install dulu...
  call npm install
  if errorlevel 1 (echo [bot] GAGAL npm install & pause & exit /b 1)
)
:ulang
rem penjaga: jangan jalankan 2 bot (2 proses dgn sesi sama = WA putus conflict)
powershell -NoProfile -Command "if (Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*index.js*' }) { exit 1 } else { exit 0 }" >nul 2>nul
if errorlevel 1 (
  echo [bot] proses bot SUDAH jalan - tidak dinyalakan dobel. Tutup bot lain dulu.
  pause & exit /b 1
)
echo [bot] Menyalakan bot WA. QR tampil di aplikasi: Pengaturan ^> WhatsApp.
node index.js
echo [bot] bot berhenti - menyalakan ulang OTOMATIS dalam 5 detik (tutup jendela utk berhenti)...
timeout /t 5 /nobreak >nul
goto ulang
