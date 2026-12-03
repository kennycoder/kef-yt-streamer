@echo off
setlocal
title KEF LSX YouTube Music Cast Bridge
cd /d "%~dp0.."
echo =========================================================
echo            KEF LSX YouTube Music Cast Bridge
echo =========================================================

if not exist "node_modules" (
  echo [Setup] Installing Node.js dependencies...
  call npm install --omit=dev
)

if exist ".venv\Scripts\python.exe" (
  ".venv\Scripts\python.exe" -c "import yt_dlp, yt_dlp_ejs" >nul 2>&1
  if not errorlevel 1 (
    set "PYTHON_PATH=%CD%\.venv\Scripts\python.exe"
    set "YTDLP_PATH=%CD%\.venv\Scripts\yt-dlp.exe"
    goto :start
  )
)

python -c "import yt_dlp, yt_dlp_ejs" >nul 2>&1
if not errorlevel 1 goto :start

echo [Setup] yt-dlp[default] not found. Installing requirements.txt into .venv...
if not exist ".venv" (
  python -m venv .venv
)
".venv\Scripts\pip.exe" install --upgrade -r requirements.txt
set "PYTHON_PATH=%CD%\.venv\Scripts\python.exe"
set "YTDLP_PATH=%CD%\.venv\Scripts\yt-dlp.exe"

:start
node src/index.js
pause
