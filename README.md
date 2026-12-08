# BMS Watcher (Termux) -- ROOT REQUIRED 

A lightweight BookMyShow showtime and seat-availability watcher built for **Android Termux** (and compatible with macOS/Linux). It monitors configured movies, dates, and cinemas in headless Chromium, verifies actual seat layouts before alerting, and sends instant **Telegram** notifications with direct booking links.

## Features
- **Multi-target monitoring** — Expands `movies × dates × cinemas` from `watch_targets.json` into target URLs.
- **Seat-layout verification** — Clicks matching shows and intercepts the decoded seat map to verify real availability before notifying (prevents false alarms).
- **Seat & row filtering** — Supports `min_contiguous` (minimum adjacent seats) and `preferred_rows`.
- **Smart alert deduplication** — Tracks state in `.watch_state.json` to avoid duplicate messages, resets after 5 consecutive misses, and applies a 15-minute cooldown to Amber-only updates while notifying immediately on Green shows.
- **Data & battery friendly** — Blocks images, fonts, media, and analytics/tracker domains while scraping.
- **24/7 Termux runner** — `setup_termux.sh` sets up `termux-wake-lock`, Chromium, Node.js, and a persistent auto-restarting `tmux` session.

## Project Files

- `watch_termux.mjs` — Core Puppeteer watcher, seat-layout decoder, and Telegram notifier.
- `watch_targets.json` — Configuration for dates, movies, cinemas, format keywords, and seat preferences.
- `setup_termux.sh` — One-shot Android Termux installer and `tmux` background launcher.
- `.env` — Telegram credentials (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`).

## Android Setup (Termux)

### 1. Prerequisites
Root access is required to monitor to the fullest): While the script can also run on non-rooted devices, uninterrupted 24/7 background monitoring on Android. setup_termux.sh uses su to automatically whitelist Termux from Android Doze and disable Android's Phantom Process Killer so headless Chromium is never killed while the screen is off.
Without root: Set Settings → Apps → Termux → Battery → Unrestricted, hold the Termux wake lock, and on Android 12+ disable child/phantom process restrictions via Developer options or a one-time adb shell command from a PC.
- Install **Termux** from **F-Droid** or GitHub Releases (avoid the outdated Google Play Store build).
- In Android **Settings → Apps → Termux → Battery**, set battery usage to **Unrestricted**.
- Create a Telegram bot via `@BotFather` and grab your bot token and chat ID.

### 2. Configure Your Targets & `.env`
Add your credentials to `.env`:
```env
TELEGRAM_BOT_TOKEN=your_bot_token_here
TELEGRAM_CHAT_ID=your_chat_id_here
```

Edit `watch_targets.json` with your target `dates` (`YYYYMMDD`), `movies`, `cinemas`, `min_contiguous`, and `preferred_rows`.

### 3. Copy Files to Your Phone
Place the `bms_watcher` folder in your phone's Downloads directory so it is located at:
```text
/sdcard/Download/bms_watcher/
```
Make sure it contains `watch_termux.mjs`, `watch_targets.json`, `.env`, and `setup_termux.sh`.

### 4. Run the Setup Script in Termux
Grant storage access (allow the permission prompt):
```bash
termux-setup-storage
```

Run the installer:
```bash
bash /sdcard/Download/bms_watcher/setup_termux.sh
```

This will:
1. Acquire a Termux wake lock (and apply Doze/phantom-process exemptions if rooted).
2. Install `tur-repo`, `tmux`, `nodejs`, `chromium`, and `puppeteer-core`.
3. Copy the watcher files to `~/bms_watcher/`.
4. Run a single verification cycle (`node watch_termux.mjs --once`).
5. Start a persistent `tmux` session named `bms` polling every 30 seconds.

## Managing the Watcher

| Action | Command |
| :--- | :--- |
| View live logs | `tmux attach -t bms` |
| Detach from logs (keep running) | Press `Ctrl+b`, then `d` |
| Stop the watcher | `tmux kill-session -t bms` |
| Run a single manual check | `cd ~/bms_watcher && node watch_termux.mjs --once` |

### CLI Options
```bash
node watch_termux.mjs [--once] [--interval 30] [--targets-file path/to/targets.json]
```

> **Note:** On macOS/Linux, set `CHROMIUM_PATH` in `.env` or your environment if Chromium is installed in a non-default location.
