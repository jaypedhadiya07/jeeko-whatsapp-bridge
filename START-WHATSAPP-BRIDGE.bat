@echo off
title JEEKO AGRI TECH - Jeeko Nexus + WhatsApp QR Bridge
echo =========================================================
echo  JEEKO AGRI TECH - Jeeko Nexus + WhatsApp QR Bridge
echo =========================================================
where node >nul 2>nul
if %errorlevel% neq 0 (
  echo [ERROR] Node.js is not installed! Download LTS from https://nodejs.org
  pause
  exit /b 1
)
if not exist node_modules (
  echo Installing required packages (first time only)...
  call npm install
)
echo Opening Jeeko Nexus in Chrome at http://localhost:3131 ...
start "" http://localhost:3131
call npm start
pause
