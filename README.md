# BMS Watcher (Termux)

A lightweight, fully configurable BookMyShow showtime and seat-availability watcher built for **Android Termux** and compatible with **macOS/Linux**. Easily configure any **movie, cinema, screen/format, date, and seat criteria** in `watch_targets.json` to get instant **Telegram** alerts with direct booking links.

## Features

- **Fully configurable targets** — Set any combination of **movies**, **dates** (`YYYYMMDD`), **cinemas**, and **screen/format filters** (e.g., Dolby Cinema, PCX, IMAX, Barco Laser 4K) in `watch_targets.json`.
- **Seat-layout verification** — Clicks matching shows and intercepts the decoded seat map to verify real availability before notifying (prevents false alarms).
- **Seat & row preferences** — Filter by minimum adjacent seats (`min_contiguous`) and `preferred_rows` globally, per movie, or per cinema.
- **Smart alert deduplication** — Tracks state in `.watch_state.json` to avoid duplicate messages, resets after 5 consecutive misses, and applies a 15-minute cooldown to Amber-only updates while notifying immediately on Green shows.
- **Data & battery friendly** — Blocks images, fonts, media, and analytics/tracker domains while scraping.
- **24/7 Termux runner** — `setup_termux.sh` sets up `termux-wake-lock`, Chromium, Node.js, and a persistent auto-restarting `tmux` session.

## Project Files

- `watch_termux.mjs` — Core Puppeteer watcher, seat-layout decoder, and Telegram notifier.
- `watch_targets.json` — Configurable targets (movies, dates, cinemas, screens/formats, and seat rules).
- `setup_termux.sh` — One-shot Android Termux installer and `tmux` background launcher.
- `.env` — Telegram credentials (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`).

## Configuration (`watch_targets.json`)

Everything is configurable without touching the code:

- **`dates`**: Array of target dates in `YYYYMMDD` format (can also be overridden per movie with `movies[].dates`).
- **`movies`**: Movie `name`, `keywords` (e.g. title, language), optional `cinema_keywords`, and `enabled`.
- **`cinemas`**: Cinema `name`, `screen_label`, BookMyShow `base_url`, `format_any` (screen/format keywords), and `enabled`.
- **`min_contiguous` / `preferred_rows`**: Minimum adjacent seats and specific row filters (global, per cinema, or per movie).
- **`extra_targets`**: Optional array for custom one-off target URLs.

## Android Setup (Termux)

### 1. Prerequisites
- **Root access (required to monitor to the fullest):** While the script can run on non-rooted devices, **root is required for uninterrupted 24/7 background monitoring** on Android. `setup_termux.sh` uses `su` to automatically whitelist Termux from Android Doze and disable Android's Phantom Process Killer so headless Chromium is never killed while the screen is off.
  - *Without root:* Set **Settings → Apps → Termux → Battery → Unrestricted**, hold the Termux wake lock, and on Android 12+ disable child/phantom process restrictions via **Developer options** or a one-time `adb shell` command from a PC.
- Install **Termux** from **F-Droid** or GitHub Releases (avoid the outdated Google Play Store build).
- Create a Telegram bot via `@BotFather` and grab your bot token and chat ID.

### 2. Configure `.env` and `watch_targets.json`
Add your credentials to `.env`:
```env
TELEGRAM_BOT_TOKEN=your_bot_token_here
TELEGRAM_CHAT_ID=your_chat_id_here
```
Update `watch_targets.json` with your desired movies, screens/formats, cinemas, and dates.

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
1. Acquire a Termux wake lock and (with root) whitelist Termux from Android Doze and disable the Phantom Process Killer.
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
