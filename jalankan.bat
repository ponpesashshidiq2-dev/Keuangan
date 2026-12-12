@echo off
rem Menyalakan server API + Bot WA. Tambah -Jaga supaya auto-restart bila mati:
rem   jalankan.bat -Jaga
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0jalankan.ps1" %*
pause
