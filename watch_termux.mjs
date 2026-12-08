/**
 * Lightweight BookMyShow multi-target watcher for Android Termux (native chromium-browser + puppeteer-core).
 * Also runs on macOS/Linux when CHROMIUM_PATH is set.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const SHOWS_SELECTOR = '[role="button"][aria-label^="Book "]';
const BOOKABLE_MARKERS = new Set(["Green", "Amber"]);
const TIME_SPLIT_RE = /\s+\d{1,2}:\d{2}\s*(?:AM|PM)\b/i;
const STATE_FILE = path.join(__dirname, ".watch_state.json");
const MISS_RESET_THRESHOLD = 5;
const AMBER_COOLDOWN_MS = 15 * 60 * 1000;
const BLOCKED_RESOURCE_TYPES = new Set(["image", "media", "font"]);
const BLOCKED_HOST_RE = /(?:^|\.)(?:google-analytics\.com|googletagmanager\.com|doubleclick\.net|googlesyndication\.com|googleadservices\.com|facebook\.net|facebook\.com|clevertap-prod\.com|branch\.io|youtube\.com|ytimg\.com|sentry\.io)$/i;

function loadDotEnv(envPath) {
  if (!fs.existsSync(envPath)) return;
  for (const rawLine of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}

function findChromiumExecutable() {
  if (process.env.CHROMIUM_PATH && fs.existsSync(process.env.CHROMIUM_PATH)) {
    return process.env.CHROMIUM_PATH;
  }
  const candidates = [
    process.env.PREFIX ? path.join(process.env.PREFIX, "bin", "chromium-browser") : null,
    process.env.PREFIX ? path.join(process.env.PREFIX, "bin", "chromium") : null,
    "/data/data/com.termux/files/usr/bin/chromium-browser",
    "/data/data/com.termux/files/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/chromium",
    "/usr/bin/google-chrome",
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error("Chromium binary not found. Install chromium in Termux (pkg install tur-repo && pkg install chromium) or set CHROMIUM_PATH.");
}

function shortMovieLabel(movie) {
  return String(movie || "").split(TIME_SPLIT_RE, 1)[0].trim().slice(0, 120);
}

function formatConciseShow(show) {
  return `${shortMovieLabel(show.movie)} | ${show.time || ""} | ${show.format || ""} | ${show.marker || ""}`;
}

function parseShowTime(timeStr) {
  const m = String(timeStr || "").trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i);
  if (!m) return Number.MAX_SAFE_INTEGER;
  let hour = Number(m[1]);
  const min = Number(m[2]);
  const ampm = (m[3] || "").toUpperCase();
  if (ampm === "PM" && hour !== 12) hour += 12;
  if (ampm === "AM" && hour === 12) hour = 0;
  return hour * 60 + min;
}

function formatIstTimestamp(date = new Date()) {
  const ist = new Date(date.getTime() + 330 * 60 * 1000);
  return `${ist.toISOString().replace("T", " ").slice(0, 19)} IST`;
}

function escapeHtml(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function parseSeatLayout(raw) {
  if (!raw || typeof raw !== "string" || !raw.includes("||")) return null;
  const [areasPart, rowsPart] = raw.split("||");
  if (!areasPart || !rowsPart) return null;

  const areasByCode = new Map();
  const areaOrder = [];
  for (const areaToken of areasPart.split("|")) {
    if (!areaToken) continue;
    const [name, code] = areaToken.split(":");
    if (name && code) {
      const area = { code, name: name.trim(), rows: [], totalAvailable: 0 };
      areasByCode.set(code, area);
      areaOrder.push(area);
    }
  }
  if (!areasByCode.size) return null;

  const knownCodes = Array.from(areasByCode.keys()).sort((a, b) => b.length - a.length);

  for (const rowToken of rowsPart.split("|")) {
    if (!rowToken) continue;
    const parts = rowToken.split(":");
    if (parts.length < 4) continue;
    const rowLabel = (parts[1] || "").trim();
    const rowTag = parts[2] || "";
    if (!rowLabel) continue;

    const rowAreaCode = knownCodes.find((code) => rowTag.startsWith(code)) || "";
    const area = areasByCode.get(rowAreaCode);
    const availableSeats = [];
    let currentRun = 0;
    let maxContiguous = 0;

    for (let i = 2; i < parts.length; i++) {
      const seatToken = parts[i];
      if (!seatToken) continue;
      const plusIdx = seatToken.indexOf("+");
      if (plusIdx === -1) continue;
      const prefix = seatToken.slice(0, plusIdx);
      const seatNum = seatToken.slice(plusIdx + 1).trim();
      if (!seatNum || /^0+$/.test(seatNum)) {
        currentRun = 0;
        continue;
      }

      const tokenAreaCode =
        rowAreaCode && prefix.startsWith(rowAreaCode)
          ? rowAreaCode
          : knownCodes.find((code) => prefix.startsWith(code)) || "";
      if (!tokenAreaCode) {
        currentRun = 0;
        continue;
      }

      const status = prefix.slice(tokenAreaCode.length, tokenAreaCode.length + 1);
      if (status === "1") {
        availableSeats.push(seatNum);
        currentRun += 1;
        if (currentRun > maxContiguous) maxContiguous = currentRun;
      } else {
        currentRun = 0;
      }
    }

    if (availableSeats.length > 0 && area) {
      area.rows.push({ row: rowLabel, seats: availableSeats, maxContiguous });
      area.totalAvailable += availableSeats.length;
    }
  }

  return areaOrder;
}

function checkSeatCriteria(seatAreas, minContiguous = 1, preferredRows = []) {
  if (!seatAreas) return { ok: true };
  const totalAvailable = seatAreas.reduce((sum, a) => sum + a.totalAvailable, 0);
  if (totalAvailable === 0) return { ok: false, reason: "0 seats available on layout" };

  const rowFilter = new Set((preferredRows || []).map((r) => String(r).trim().toUpperCase()).filter(Boolean));
  const matchingRows = [];
  for (const area of seatAreas) {
    for (const r of area.rows || []) {
      if (!rowFilter.size || rowFilter.has(String(r.row).trim().toUpperCase())) {
        matchingRows.push(r);
      }
    }
  }

  if (rowFilter.size && matchingRows.length === 0) {
    return { ok: false, reason: `no seats in preferred rows (${Array.from(rowFilter).join(", ")})` };
  }

  const bestRun = matchingRows.reduce((m, r) => Math.max(m, r.maxContiguous || 0), 0);
  if (minContiguous > 1 && bestRun < minContiguous) {
    return { ok: false, reason: `only max ${bestRun} adjacent seat(s) (< ${minContiguous} required)` };
  }
  return { ok: true, bestRun };
}

function formatSeatRanges(seats) {
  const numeric = [];
  const other = [];
  for (const s of seats) {
    if (/^\d+$/.test(s)) numeric.push(Number(s));
    else other.push(s);
  }
  numeric.sort((a, b) => a - b);

  const ranges = [];
  let start = null;
  let prev = null;
  for (const n of numeric) {
    if (start === null) {
      start = prev = n;
    } else if (n === prev + 1) {
      prev = n;
    } else if (n > prev) {
      ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
      start = prev = n;
    }
  }
  if (start !== null) {
    ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
  }
  return [...ranges, ...other].join(", ");
}

function getOpenRowNames(areas) {
  if (!areas || !areas.length) return [];
  const seen = new Set();
  const rows = [];
  for (const area of areas) {
    for (const r of area.rows || []) {
      if (!seen.has(r.row)) {
        seen.add(r.row);
        rows.push(r.row);
      }
    }
  }
  return rows;
}

function formatSeatSummaryLines(areas) {
  if (!areas || !areas.length) return [];
  const total = areas.reduce((sum, a) => sum + a.totalAvailable, 0);
  if (total === 0) return ["None (Sold out)"];

  const lines = [];
  for (const area of areas) {
    if (area.totalAvailable === 0) {
      lines.push(`${area.name}: Sold out`);
      continue;
    }
    const areaRows = area.rows.map((r) => r.row).join(", ");
    lines.push(`${area.name} (${area.totalAvailable}) [Rows: ${areaRows}]:`);
    for (const r of area.rows) {
      lines.push(`• ${r.row}: ${formatSeatRanges(r.seats)} (${r.seats.length})`);
    }
  }
  return lines;
}

function matchShows(shows, movieKeywords, formatAny, bookableOnly) {
  const loweredMovie = (movieKeywords || []).map((w) => w.toLowerCase());
  const loweredFmt = (formatAny || []).map((w) => w.toLowerCase());
  const matched = [];

  for (let idx = 0; idx < shows.length; idx++) {
    const show = shows[idx];
    const movieText = shortMovieLabel(show.movie).toLowerCase();
    const fmtText = String(show.format || "").toLowerCase();
    const combined = `${movieText} ${fmtText}`;
    if (loweredMovie.length && !loweredMovie.every((w) => combined.includes(w))) continue;
    if (loweredFmt.length && !loweredFmt.some((w) => fmtText.includes(w))) continue;
    if (bookableOnly && !BOOKABLE_MARKERS.has(show.marker)) continue;
    matched.push({ idx, show });
  }

  matched.sort((a, b) => parseShowTime(a.show.time) - parseShowTime(b.show.time));
  return matched;
}

async function sendTelegram(message) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) {
    console.log(`[${formatIstTimestamp()}] ⚠️ Telegram skipped: TELEGRAM_BOT_TOKEN and/or TELEGRAM_CHAT_ID not set.`);
    return false;
  }
  try {
    const resp = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: message, parse_mode: "HTML" }),
      signal: AbortSignal.timeout(15000),
    });
    const data = await resp.json();
    if (!data.ok) {
      console.log(`[${formatIstTimestamp()}] ❌ Telegram API error: ${JSON.stringify(data)}`);
      return false;
    }
    console.log(`[${formatIstTimestamp()}] ✅ Telegram notification sent successfully!`);
    return true;
  } catch (err) {
    console.log(`[${formatIstTimestamp()}] ❌ Telegram request failed: ${err.message}`);
    return false;
  }
}

function buildTelegramMessage(label, formattedLines, earliestShow, directUrl, cinemaUrl, seatAreas) {
  const parts = [
    `🎬 <b>${escapeHtml(label)}</b>`,
    `⏰ <b>Earliest Show:</b> ${escapeHtml(earliestShow.time || "")} | ${escapeHtml(earliestShow.format || "")} (${escapeHtml(earliestShow.marker || "")})`,
  ];
  if (directUrl) {
    parts.push(`🔗 <b>Earliest Direct Link:</b> ${escapeHtml(directUrl)}`);
  }
  parts.push(`🏛️ <b>Cinema Page:</b> ${escapeHtml(cinemaUrl)}`);

  const openRows = getOpenRowNames(seatAreas);
  const seatLines = formatSeatSummaryLines(seatAreas);
  if (openRows.length || seatLines.length) {
    parts.push("");
    if (openRows.length) {
      parts.push(`🎟️ <b>Rows Open (${escapeHtml(earliestShow.time || "Earliest")}):</b> ${escapeHtml(openRows.join(", "))}`);
    }
    parts.push(`💺 <b>Available Seats (${escapeHtml(earliestShow.time || "Earliest")}):</b>`);
    for (const line of seatLines) {
      const candidate = `${parts.join("\n")}\n${escapeHtml(line)}`;
      if (candidate.length > 3000) {
        parts.push("...and more row(s).");
        break;
      }
      parts.push(escapeHtml(line));
    }
  } else if (directUrl) {
    parts.push("");
    parts.push(`💺 <b>Available Seats (${escapeHtml(earliestShow.time || "Earliest")}):</b> Could not decode seat map in time — tap direct link.`);
  }

  parts.push("");
  const shownShows = formattedLines.slice(0, 15);
  let truncatedShows = false;
  for (let i = 0; i < shownShows.length; i++) {
    const line = `${i + 1}. ${escapeHtml(shownShows[i])}`;
    if (`${parts.join("\n")}\n${line}`.length > 3850) {
      parts.push(`...and ${formattedLines.length - i} more show(s).`);
      truncatedShows = true;
      break;
    }
    parts.push(line);
  }
  if (!truncatedShows && formattedLines.length > 15) {
    const extra = `...and ${formattedLines.length - 15} more show(s).`;
    if (`${parts.join("\n")}\n${extra}`.length <= 3900) parts.push(extra);
  }

  return parts.join("\n");
}

async function launchBrowser(executablePath) {
  return puppeteer.launch({
    executablePath,
    headless: "new",
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--disable-blink-features=AutomationControlled",
    ],
  });
}

function loadState() {
  try {
    if (!fs.existsSync(STATE_FILE)) return {};
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveState(state) {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch (err) {
    console.log(`[${formatIstTimestamp()}] ⚠️ Could not persist state: ${err.message}`);
  }
}

function recordMiss(state, label) {
  const entry = state[label] || { lastSignature: null, lastNotifiedAt: 0, consecutiveMisses: 0 };
  entry.consecutiveMisses = (entry.consecutiveMisses || 0) + 1;
  if (entry.consecutiveMisses >= MISS_RESET_THRESHOLD) {
    entry.lastSignature = null;
  }
  state[label] = entry;
  saveState(state);
}

async function findShowButton(page, candidate) {
  const buttons = await page.$$(SHOWS_SELECTOR);
  if (candidate.idx >= 0 && candidate.idx < buttons.length) {
    const matchesIdx = await buttons[candidate.idx].evaluate((el, time, fmt) => {
      const t = (el.getAttribute("aria-label") || "").replace(/^Book\s+/, "").trim();
      const f = (el.lastElementChild?.textContent || "").trim();
      return t === time && f === fmt;
    }, candidate.show.time || "", candidate.show.format || "");
    if (matchesIdx) return buttons[candidate.idx];
  }
  for (const btn of buttons) {
    const ok = await btn.evaluate((el, time, fmt) => {
      const t = (el.getAttribute("aria-label") || "").replace(/^Book\s+/, "").trim();
      const f = (el.lastElementChild?.textContent || "").trim();
      return t === time && f === fmt;
    }, candidate.show.time || "", candidate.show.format || "");
    if (ok) return btn;
  }
  return buttons[candidate.idx] || null;
}

async function verifySeatLayoutForShow(page, candidate, target) {
  await page.evaluate(() => {
    window.__bmsDecodedLayouts = [];
  });
  const btn = await findShowButton(page, candidate);
  if (!btn) return { ok: false, reason: "show button disappeared" };

  await btn.evaluate((el) => {
    el.scrollIntoView({ block: "center", inline: "center" });
    el.click();
  });

  // Wait up to 12s for /seat-layout/, handling any Terms/Accept modal if BMS pops one up
  const deadline = Date.now() + 12000;
  let reachedLayout = false;
  while (Date.now() < deadline) {
    if (/\/seat-layout\//.test(page.url())) {
      reachedLayout = true;
      break;
    }
    const modalBtn = await page.evaluate(() => {
      const els = Array.from(document.querySelectorAll("button, [role='button']"));
      const b = els.find((el) => /^(Accept|Continue|Okay|OK)$/i.test((el.innerText || "").trim()));
      if (!b) return false;
      const r = b.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        b.click();
        return true;
      }
      return false;
    });
    await new Promise((r) => setTimeout(r, modalBtn ? 400 : 300));
  }
  if (!reachedLayout) {
    return { ok: false, reason: "did not open seat-layout (booking unavailable/error)" };
  }

  const directUrl = page.url();
  let seatAreas = null;
  try {
    await page.waitForFunction(
      () => Array.isArray(window.__bmsDecodedLayouts) && window.__bmsDecodedLayouts.length > 0,
      { timeout: 20000 }
    );
    const rawLayout = await page.evaluate(() => {
      const arr = window.__bmsDecodedLayouts || [];
      return arr[arr.length - 1] || null;
    });
    seatAreas = parseSeatLayout(rawLayout);
  } catch (seatErr) {
    console.log(`[${formatIstTimestamp()}] ⚠️ Could not read seat layout details: ${seatErr.message}`);
  }

  const criteria = checkSeatCriteria(seatAreas, target.min_contiguous || 1, target.preferred_rows || []);
  if (!criteria.ok) {
    return { ok: false, navigated: true, directUrl, seatAreas, reason: criteria.reason };
  }
  return { ok: true, navigated: true, directUrl, seatAreas };
}

async function checkTarget(target, browser, state) {
  const stamp = formatIstTimestamp();
  let context = null;
  let page = null;
  try {
    context = typeof browser.createBrowserContext === "function" ? await browser.createBrowserContext() : null;
    page = context ? await context.newPage() : await browser.newPage();
    await page.setUserAgent(USER_AGENT);
    await page.setViewport({ width: 1400, height: 1000 });
    await page.setExtraHTTPHeaders({ "Accept-Language": "en-IN,en;q=0.9" });
    await page.setRequestInterception(true);
    page.on("request", async (req) => {
      try {
        if (BLOCKED_RESOURCE_TYPES.has(req.resourceType())) {
          await req.abort();
          return;
        }
        const hostname = new URL(req.url()).hostname;
        if (BLOCKED_HOST_RE.test(hostname)) {
          await req.abort();
          return;
        }
        await req.continue();
      } catch {
        // Ignore if page closed mid-request
      }
    });
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, "webdriver", { get: () => undefined });
      window.__bmsDecodedLayouts = [];
      const origDecode = TextDecoder.prototype.decode;
      TextDecoder.prototype.decode = function (...args) {
        const out = origDecode.apply(this, args);
        if (typeof out === "string" && out.includes("||") && /\|\d*:[^:|]*:[^:|]*:/.test(out)) {
          window.__bmsDecodedLayouts.push(out);
        }
        return out;
      };
    });

    await page.goto(target.url, { waitUntil: "domcontentloaded", timeout: 60000 });
    const expectedDate = target.url.match(/\/(\d{8})(?:[/?#]|$)/)?.[1];
    await page.waitForFunction(
      (sel, expDate) => {
        if (document.querySelector(sel)) return true;
        const curDate = window.location.href.match(/\/(\d{8})(?:[/?#]|$)/)?.[1];
        if (expDate && curDate && expDate !== curDate) return true;
        const txt = document.body?.innerText || "";
        return /no shows? available|unfortunately,?\s+no shows/i.test(txt);
      },
      { timeout: 15000 },
      SHOWS_SELECTOR,
      expectedDate || ""
    );

    const actualDate = page.url().match(/\/(\d{8})(?:[/?#]|$)/)?.[1];
    if (expectedDate && actualDate && expectedDate !== actualDate) {
      console.log(`[${stamp}] ${target.label}: date ${expectedDate} not listed yet (redirected to ${actualDate})`);
      recordMiss(state, target.label);
      return;
    }

    const shows = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[role="button"][aria-label^="Book "]')).map((button) => {
        const row = button.parentElement?.parentElement?.parentElement;
        const metadata = row?.firstElementChild?.innerText || "";
        const marker = (button.getAttribute("color") || "").toUpperCase();
        return {
          movie: metadata.replace(/\s+/g, " ").trim(),
          time: (button.getAttribute("aria-label") || "").replace(/^Book\s+/, ""),
          format: button.lastElementChild?.textContent?.trim() || "",
          marker:
            marker === "#1FAD3E"
              ? "Green"
              : marker === "#E8A900"
                ? "Amber"
                : marker === "#999999"
                  ? "SoldOut"
                  : marker || "Unknown",
        };
      })
    );

    const matched = matchShows(
      shows,
      target.movie_keywords || [],
      target.format_any || [],
      target.bookable_only !== false
    );

    
if (!matched.length) {
  console.log(`[${stamp}] ${target.label}: No bookable shows.`);
  recordMiss(state, target.label);
  return;
}

    let directUrl = null;
    let seatAreas = null;
    let verifiedShow = matched[0].show;
    if (target.earliest_link !== false) {
      let verified = false;
      const attemptReasons = [];
      const maxAttempts = Math.min(matched.length, 3);
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const candidate = matched[attempt];
        const res = await verifySeatLayoutForShow(page, candidate, target);
        if (res.ok) {
          verified = true;
          directUrl = res.directUrl;
          seatAreas = res.seatAreas;
          verifiedShow = candidate.show;
          break;
        }
        attemptReasons.push(`  • ${candidate.show.time} | ${candidate.show.format || "Std"} | ${candidate.show.marker} -> ${res.reason}`);
        if (res.navigated && attempt + 1 < maxAttempts) {
          await page.goto(target.url, { waitUntil: "domcontentloaded", timeout: 60000 });
          await page.waitForSelector(SHOWS_SELECTOR, { visible: true, timeout: 15000 });
        }
      }
      if (!verified) {
        console.log(`\n[${stamp}] 🚫 ${target.label}: ${matched.length} listed Amber/Green show(s), but NOT bookable on seat-layout (Telegram skipped):`);
        attemptReasons.forEach((line) => console.log(line));
        recordMiss(state, target.label);
        return;
      }
    }

    const formatted = matched.map((m) => formatConciseShow(m.show));
    const signature = JSON.stringify(formatted);
    console.log(`\n[${stamp}] 🎯 ${target.label}: ${matched.length} match(es):`);
    formatted.forEach((line, i) => console.log(`  ${i + 1}. ${line}`));
    if (directUrl) console.log(`  Earliest booking link: ${directUrl}`);
    const seatLines = formatSeatSummaryLines(seatAreas);
    if (seatLines.length) {
      console.log(`  Available seats (${verifiedShow.time || "Earliest"}):`);
      seatLines.forEach((line) => console.log(`    ${line}`));
    }

    const prev = state[target.label] || { lastSignature: null, lastNotifiedAt: 0, consecutiveMisses: 0 };
    const hasGreen = matched.some((m) => m.show.marker === "Green");
    const inAmberCooldown = !hasGreen && Date.now() - (prev.lastNotifiedAt || 0) < AMBER_COOLDOWN_MS;

    prev.consecutiveMisses = 0;
    if (signature === prev.lastSignature) {
      state[target.label] = prev;
      saveState(state);
    } else if (inAmberCooldown) {
      console.log(`[${formatIstTimestamp()}] ⏳ ${target.label}: Amber-only change suppressed by 15m cooldown`);
      state[target.label] = prev;
      saveState(state);
    } else {
      const msg = buildTelegramMessage(target.label, formatted, verifiedShow, directUrl, target.url, seatAreas);
      const sent = await sendTelegram(msg);
      if (sent) {
        state[target.label] = {
          lastSignature: signature,
          lastNotifiedAt: Date.now(),
          consecutiveMisses: 0,
        };
        saveState(state);
      }
    }
  } catch (err) {
    console.log(`[${stamp}] ⚠️ ${target.label} error: ${err.message}`);
  } finally {
    if (page) await page.close().catch(() => { });
    if (context) await context.close().catch(() => { });
  }
}

function formatShortDate(yyyymmdd) {
  const m = String(yyyymmdd || "").match(/^(\d{4})(\d{2})(\d{2})$/);
  if (!m) return String(yyyymmdd || "");
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const monthName = months[Number(m[2]) - 1] || m[2];
  return `${monthName} ${Number(m[3])}`;
}

function loadTargets(targetsFile) {
  const raw = JSON.parse(fs.readFileSync(targetsFile, "utf8"));
  if (Array.isArray(raw)) return raw;
  if (!raw || typeof raw !== "object") {
    throw new Error(`Invalid targets config in ${targetsFile}`);
  }

  const defaultDates = Array.isArray(raw.dates) ? raw.dates : [];
  const movies = Array.isArray(raw.movies) ? raw.movies : [];
  const cinemas = Array.isArray(raw.cinemas) ? raw.cinemas : [];
  const expanded = [];

  for (const movie of movies) {
    if (!movie || movie.enabled === false) continue;
    const movieDates = Array.isArray(movie.dates) && movie.dates.length ? movie.dates : defaultDates;
    for (const date of movieDates) {
      const dateStr = String(date || "").trim();
      if (!dateStr) continue;
      for (const cinema of cinemas) {
        if (!cinema || cinema.enabled === false) continue;
        const baseUrl = String(cinema.base_url || "").replace(/\/+$/, "");
        if (!baseUrl) continue;
        const screenPart = cinema.screen_label
          ? `${cinema.screen_label}, ${formatShortDate(dateStr)}`
          : formatShortDate(dateStr);
        const perCinemaKeywords =
          (movie.cinema_keywords && (movie.cinema_keywords[cinema.name] || movie.cinema_keywords[cinema.id])) || [];
        expanded.push({
          label: `${movie.name} — ${cinema.name} (${screenPart})`,
          url: `${baseUrl}/${dateStr}`,
          movie_keywords: [...(movie.keywords || []), ...(cinema.extra_keywords || []), ...perCinemaKeywords],
          format_any: cinema.format_any || [],
          bookable_only: movie.bookable_only ?? cinema.bookable_only ?? true,
          earliest_link: movie.earliest_link ?? cinema.earliest_link ?? true,
          min_contiguous: movie.min_contiguous ?? cinema.min_contiguous ?? raw.min_contiguous ?? 1,
          preferred_rows: movie.preferred_rows ?? cinema.preferred_rows ?? raw.preferred_rows ?? [],
        });
      }
    }
  }

  if (Array.isArray(raw.extra_targets)) {
    expanded.push(...raw.extra_targets.filter((t) => t && t.enabled !== false));
  }
  return expanded;
}

function parseArgs(argv) {
  const args = { interval: 30, once: false, targetsFile: path.join(__dirname, "watch_targets.json") };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--once") args.once = true;
    else if (argv[i] === "--interval" && argv[i + 1]) args.interval = Number(argv[++i]);
    else if (argv[i] === "--targets-file" && argv[i + 1]) args.targetsFile = argv[++i];
  }
  return args;
}

async function main() {
  loadDotEnv(path.join(__dirname, ".env"));
  const args = parseArgs(process.argv.slice(2));
  const targets = loadTargets(args.targetsFile);
  const executablePath = findChromiumExecutable();

  console.log(`[${formatIstTimestamp()}] Loaded ${targets.length} target(s) | Interval: ${args.interval}s | Chromium: ${executablePath}`);
  const state = loadState();

  while (true) {
    let browser = null;
    try {
      for (const target of targets) {
        if (!browser || !browser.connected) {
          browser = await launchBrowser(executablePath);
        }
        await checkTarget(target, browser, state);
      }
    } catch (err) {
      console.log(`[${formatIstTimestamp()}] ⚠️ Cycle error: ${err.message}`);
    } finally {
      if (browser) await browser.close().catch(() => { });
    }
    if (args.once) break;
    await new Promise((r) => setTimeout(r, args.interval * 1000));
  }
}

main().catch((err) => {
  console.error("Fatal startup error:", err);
  process.exit(1);
});
