@echo off
title GrowthOps server
cd /d "%~dp0"
echo Stopping any GrowthOps server on port 3000...
echo restart at %date% %time% > restart-log.txt
netstat -ano | findstr ":3000" >> restart-log.txt
for /f "tokens=5" %%p in ('netstat -ano ^| findstr LISTENING ^| findstr "127.0.0.1:3000"') do taskkill /PID %%p /F >nul 2>nul
timeout /t 1 /nobreak >nul
echo after kill: >> restart-log.txt
netstat -ano | findstr ":3000" >> restart-log.txt
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Install the LTS version from https://nodejs.org and run this again.
  pause
  exit /b 1
)
echo Starting GrowthOps on http://127.0.0.1:3000  (close this window to stop)
node server\index.js
pause
