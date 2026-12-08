#!/data/data/com.termux/files/usr/bin/bash
set -e
export DEBIAN_FRONTEND=noninteractive

echo "=== 1. Keeping Termux awake & whitelisting from Android Doze ==="
termux-wake-lock || true
if command -v su >/dev/null 2>&1; then
  su -c "dumpsys deviceidle whitelist +com.termux" || true
  su -c "device_config set_sync_disabled_for_tests persistent; device_config put activity_manager max_phantom_processes 2147483647" || true
fi

echo "=== 2. Installing Chromium, Node.js, and tmux ==="
pkg update -y
pkg install -y tur-repo tmux nodejs
pkg install -y chromium

echo "=== 3. Copying watcher files into ~/bms_watcher ==="
mkdir -p ~/bms_watcher
cp /sdcard/Download/bms_watcher/watch_termux.mjs ~/bms_watcher/
cp /sdcard/Download/bms_watcher/watch_targets.json ~/bms_watcher/
cp /sdcard/Download/bms_watcher/.env ~/bms_watcher/

cd ~/bms_watcher
echo "=== 4. Installing puppeteer-core ==="
npm install --no-audit --no-fund puppeteer-core

echo "=== 5. Testing one cycle (--once) ==="
node watch_termux.mjs --once

echo "=== 6. Starting persistent tmux session 'bms' ==="
tmux kill-session -t bms 2>/dev/null || true
tmux new-session -d -s bms 'cd ~/bms_watcher && while true; do node watch_termux.mjs --interval 30; echo "[Watcher exited, restarting in 5s...]"; sleep 5; done'

echo ""
echo "✅ All set! Watcher is running in tmux session 'bms'."
echo "To view live logs:   tmux attach -t bms"
echo "To detach safely:    Ctrl+b then d"
echo "To stop watcher:     tmux kill-session -t bms"
