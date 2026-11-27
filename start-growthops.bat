@echo off
title GrowthOps server
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Install the LTS version from https://nodejs.org and run this again.
  pause
  exit /b 1
)
echo Starting GrowthOps on http://127.0.0.1:3000  (close this window to stop)
node server\index.js
pause
