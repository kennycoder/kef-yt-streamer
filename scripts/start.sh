#!/usr/bin/env bash
set -euo pipefail

# =========================================================
# KEF LSX YouTube Music Cast Bridge
# =========================================================
cd "$(dirname "$0")/.."

echo "========================================================="
echo "           KEF LSX YouTube Music Cast Bridge"
echo "========================================================="

# Ensure Node dependencies are installed
if [ ! -d "node_modules" ]; then
  echo "[Setup] Installing Node.js dependencies..."
  npm install --omit=dev
fi

# Ensure Python yt-dlp[default] (yt_dlp + yt_dlp_ejs) is available
if [ -x ".venv/bin/python" ] && .venv/bin/python -c "import yt_dlp, yt_dlp_ejs" >/dev/null 2>&1; then
  export PYTHON_PATH="$PWD/.venv/bin/python"
  export YTDLP_PATH="$PWD/.venv/bin/yt-dlp"
elif python3 -c "import yt_dlp, yt_dlp_ejs" >/dev/null 2>&1; then
  : # Already available in system/active Python
else
  echo "[Setup] yt-dlp[default] not found. Installing requirements.txt into .venv..."
  if [ ! -d ".venv" ]; then
    python3 -m venv .venv
  fi
  .venv/bin/pip install --upgrade -r requirements.txt
  export PYTHON_PATH="$PWD/.venv/bin/python"
  export YTDLP_PATH="$PWD/.venv/bin/yt-dlp"
fi

exec node src/index.js
