@echo off
rem Bot WA - mode LATAR BELAKANG: node jalan tersembunyi, jendela boleh ditutup.
rem Log: bot\log\bot.log & bot\log\bot-err.log
rem Hentikan: berhenti.bat di folder aplikasi (atau matikan proses node).
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0run.ps1"
pause
