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
rem penjaga: bridge port 3210 jangan dipegang proses lain (2 proses sesi sama = WA putus conflict)
powershell -NoProfile -Command "if (Get-NetTCPConnection -State Listen -LocalPort 3210 -EA SilentlyContinue) { exit 1 }" >nul 2>nul
if errorlevel 1 (
  echo [bot] bridge port 3210 SUDAH hidup - tidak dinyalakan dobel. Tutup bot lain dulu.
  pause & exit /b 1
)
echo [bot] Menyalakan bot - bridge port 3210. Scan QR lewat Pengaturan ^> Koneksi WA Bridge.
node index.js
echo [bot] bot berhenti - menyalakan ulang OTOMATIS dalam 5 detik (tutup jendela utk berhenti)...
timeout /t 5 /nobreak >nul
goto ulang
