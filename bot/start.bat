@echo off
rem Bot WA - mode DEPAN: QR/console tampil di jendela ini sampai bot berhenti.
rem Ingin bot jalan di latar (jendela boleh ditutup)? Pakai run.bat.
cd /d "%~dp0"
where node >nul 2>nul || (echo [bot] GAGAL - node tidak ada di PATH & pause & exit /b 1)
if not exist "node_modules" (
  echo [bot] node_modules belum ada - npm install dulu...
  call npm install
  if errorlevel 1 (echo [bot] GAGAL npm install & pause & exit /b 1)
)
echo [bot] Menyalakan bot - bridge port 3210. Scan QR lewat Pengaturan ^> Koneksi WA Bridge.
echo [bot] Tutup jendela ini untuk berhenti.
node index.js
pause
