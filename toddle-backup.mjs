#!/usr/bin/env node
/**
 * Toddle portfolio feed backup — scrolls through a student feed, opens each post,
 * navigates the photo carousel, downloads all media (images, videos, PDFs), and
 * saves the post description to a text file.
 *
 * See README.md for setup & usage.
 */

import { chromium } from "playwright";
import fs from "fs/promises";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";
import readline from "readline";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_AUTH = path.join(__dirname, "toddle-auth.json");
const MANIFEST = "manifest.jsonl";

const DEFAULT_FEED_URL = "";

const MEDIA_CT = [
  "image/",
  "video/",
  "audio/",
  "application/octet-stream",
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats",
  "application/vnd.ms-",
  "application/zip",
  "application/x-rar",
];

const EXTRA_HOST_HINTS = [
  "toddle",
  "cloudfront",
  "amazonaws",
  "googleusercontent",
  "gstatic",
];

/** URLs discovered from network JSON API responses — consumed by harvestAllMediaFromDetailPage */
const _networkMediaUrls = new Set();
/** Global hash dedup: prevents re-downloading the same file content across different posts */
const _globalFileHashes = new Set();

function parseArgs(argv) {
  const o = {
    url: process.env.START_URL || "",
    out: process.env.OUT || path.join(__dirname, "out"),
    auth: process.env.AUTH || DEFAULT_AUTH,
    scroll: Number(process.env.SCROLL_ROUNDS || 200),
    pauseMs: Number(process.env.SCROLL_PAUSE_MS || 5000),
    headless: process.env.HEADLESS !== "0",
    loginOnly: false,
    feedMode: true,
    fromIdx: 1,
    toIdx: null,
    feedAll: false,
    dumpDom: process.env.DUMP_DOM || "",
    debugDetail: process.env.DEBUG_DETAIL === "1",
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--login-only") o.loginOnly = true;
    else if (a === "--url" && argv[i + 1]) o.url = argv[++i];
    else if (a === "--out" && argv[i + 1]) o.out = argv[++i];
    else if (a === "--auth" && argv[i + 1]) o.auth = argv[++i];
    else if (a === "--scroll" && argv[i + 1]) o.scroll = Number(argv[++i]);
    else if (a === "--pause" && argv[i + 1]) o.pauseMs = Number(argv[++i]);
    else if (a === "--headless") o.headless = true;
    else if (a === "--no-headless") o.headless = false;
    else if (a === "--no-feed") o.feedMode = false;
    else if (a === "--feed") o.feedMode = true;
    else if (a === "--from" && argv[i + 1]) o.fromIdx = Math.max(1, Number(argv[++i]));
    else if (a === "--to" && argv[i + 1]) o.toIdx = Number(argv[++i]);
    else if (a === "--all" || false) o.feedAll = true;
    else if (a === "--dump-dom" && argv[i + 1]) o.dumpDom = argv[++i];
    else if (a === "--debug-detail") o.debugDetail = true;
  }
  if (o.feedAll) {
    o.fromIdx = 1;
    o.toIdx = null;
  }
  if (!o.url && !o.loginOnly) o.url = DEFAULT_FEED_URL;
  /* Login without --url must go straight to studentFeed — root often redirects to "no access". */
  if (!o.url && o.loginOnly) o.url = DEFAULT_FEED_URL;
  if (/studentFeed/i.test(o.url)) o.feedMode = true;
  return o;
}

function looksLikeMediaUrl(u) {
  try {
    const { hostname, pathname } = new URL(u);
    const h = hostname.toLowerCase();
    if (EXTRA_HOST_HINTS.some((x) => h.includes(x))) return true;
    if (/\.(jpe?g|png|gif|webp|bmp|svg|mp4|webm|mov|m4v|mp3|wav|ogg|aac|flac|pdf|doc[x]?|xls[x]?|ppt[x]?|zip|rar|7z)(\?|$)/i.test(pathname))
      return true;
  } catch {
    return false;
  }
  return false;
}

function extFromContentType(ct, fallbackUrl) {
  if (!ct) return "";
  const main = ct.split(";")[0].trim().toLowerCase();
  const map = {
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "image/svg+xml": ".svg",
    "image/bmp": ".bmp",
    "video/mp4": ".mp4",
    "video/webm": ".webm",
    "video/quicktime": ".mov",
    "video/x-m4v": ".m4v",
    "video/x-matroska": ".mkv",
    "audio/mpeg": ".mp3",
    "audio/mp3": ".mp3",
    "audio/wav": ".wav",
    "audio/ogg": ".ogg",
    "audio/aac": ".aac",
    "audio/flac": ".flac",
    "application/pdf": ".pdf",
    "application/msword": ".doc",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
    "application/vnd.ms-excel": ".xls",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
    "application/vnd.ms-powerpoint": ".ppt",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
    "application/zip": ".zip",
    "application/x-rar-compressed": ".rar",
  };
  if (map[main]) return map[main];
  try {
    const p = new URL(fallbackUrl).pathname;
    const m = p.match(/\.([a-z0-9]+)$/i);
    if (m) return "." + m[1].toLowerCase();
  } catch {}
  return "";
}

function guessExtFromUrl(url) {
  try {
    const p = new URL(url).pathname;
    const m = p.match(/\.([a-z0-9]{2,5})$/i);
    if (m) return "." + m[1].toLowerCase();
  } catch {}
  return "";
}

/** Extracts the first reasonable date from text (PL/EN, ISO, dots, slashes). */
function extractDateFromText(text) {
  if (!text || typeof text !== "string") return null;
  const t = text.replace(/\s+/g, " ").trim();

  const iso = t.match(/\b(20\d{2})-(\d{2})-(\d{2})\b/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;

  const dmy = t.match(/\b(\d{1,2})[./](\d{1,2})[./](20\d{2})\b/);
  if (dmy) {
    const dd = dmy[1].padStart(2, "0");
    const mm = dmy[2].padStart(2, "0");
    return `${dmy[3]}-${mm}-${dd}`;
  }

  const monthsPl = {
    stycznia: "01",
    lutego: "02",
    marca: "03",
    kwietnia: "04",
    maja: "05",
    czerwca: "06",
    lipca: "07",
    sierpnia: "08",
    września: "09",
    października: "10",
    listopada: "11",
    grudnia: "12",
  };
  const pl = t.match(/(\d{1,2})\s+([a-ząćęłńóśźż]+)\s+(20\d{2})/i);
  if (pl) {
    const m = monthsPl[pl[2].toLowerCase()];
    if (m) return `${pl[3]}-${m}-${pl[1].padStart(2, "0")}`;
  }

  const monthsEn = {
    january: "01",
    jan: "01",
    february: "02",
    feb: "02",
    march: "03",
    mar: "03",
    april: "04",
    apr: "04",
    may: "05",
    june: "06",
    jun: "06",
    july: "07",
    jul: "07",
    august: "08",
    aug: "08",
    september: "09",
    sep: "09",
    sept: "09",
    october: "10",
    oct: "10",
    november: "11",
    nov: "11",
    december: "12",
    dec: "12",
  };
  /* e.g. "7 Nov 2025, 9.41 pm" — comma after year */
  const en = t.match(/\b(\d{1,2})\s+([a-z]+)\s+(20\d{2})\b/i);
  if (en) {
    const key = en[2].toLowerCase();
    const m = monthsEn[key];
    if (m) return `${en[3]}-${m}-${en[1].padStart(2, "0")}`;
  }

  /* "26 Mar" / "19 March" without year (feed list) — when the text has no year */
  const enShort = t.match(/\b(\d{1,2})\s+([A-Za-z]{3,12})\b/);
  if (enShort) {
    const key = enShort[2].toLowerCase();
    const mm = monthsEn[key];
    if (mm && !/\b20\d{2}\b/.test(t)) {
      const y = new Date().getFullYear();
      return `${y}-${mm}-${enShort[1].padStart(2, "0")}`;
    }
  }

  return null;
}

async function ensureDir(p) {
  await fs.mkdir(p, { recursive: true });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** Detects the full-screen Toddle "no access" page (not a fragment of a post description). */
function bodyLooksLikeAccessDeniedPage(text) {
  if (!text || typeof text !== "string") return false;
  const head = text.slice(0, 3500).toLowerCase();
  if (
    head.includes("sorry") &&
    (head.includes("don't have access") || head.includes("do not have access")) &&
    (head.includes("this page") || head.includes("get in touch") || head.includes("school admin"))
  ) {
    return true;
  }
  if (/nie masz dostępu|brak dostępu do (tej )?strony/i.test(head)) return true;
  if (/\bno access to this page\b/i.test(text.slice(0, 2500))) return true;
  return false;
}

/** Waits for the feed list / card to be visible instead of networkidle (SPA often never goes idle). */
async function waitForStudentFeedUiVisible(page, timeoutMs) {
  const feedLoc = page.locator(
    [
      '[data-test-id="journal-feed-postcard-title"]',
      '[data-testid="journal-feed-postcard-title"]',
      '[class*="SubjectJournalCard"]',
      '[class*="JournalFeed"] [class*="groupItem"]',
      "main article",
    ].join(", ")
  );
  try {
    await feedLoc.first().waitFor({ state: "visible", timeout: timeoutMs });
    return true;
  } catch {
    return false;
  }
}

/** Toddle SPA sometimes redirects to the dashboard — navigate back to the target feed. */
async function ensureStudentFeedPage(page, targetUrl) {
  const wantPath = (() => {
    try {
      return new URL(targetUrl).pathname;
    } catch {
      return "";
    }
  })();

  const gotoTarget = async () => {
    await page.goto(targetUrl, {
      waitUntil: "domcontentloaded",
      timeout: 120000,
    });
    await sleep(1200);
  };

  await gotoTarget();

  let cur = "";
  try {
    cur = new URL(page.url()).pathname;
  } catch {}

  let onFeed =
    /studentFeed/i.test(page.url()) ||
    (wantPath && cur && wantPath.replace(/\/$/, "") === cur.replace(/\/$/, ""));

  if (!onFeed && /student-profile/i.test(targetUrl)) {
    console.warn("[nav] Current URL:", page.url(), "— retrying feed navigation.");
    await gotoTarget();
    try {
      cur = new URL(page.url()).pathname;
    } catch {}
    onFeed =
      /studentFeed/i.test(page.url()) ||
      (wantPath && cur && wantPath.replace(/\/$/, "") === cur.replace(/\/$/, ""));
  }

  let feedUi = await waitForStudentFeedUiVisible(page, 25000);

  const MAX_RETRIES = 5;
  for (let attempt = 1; attempt <= MAX_RETRIES && !feedUi; attempt++) {
    const body = await page.locator("body").innerText().catch(() => "");
    const isAccessDenied = bodyLooksLikeAccessDeniedPage(body);
    console.warn(
      `[nav] Feed UI not visible (attempt ${attempt}/${MAX_RETRIES})` +
        (isAccessDenied ? ` — "access denied" page, reloading…` : ` — slow load, reloading…`)
    );
    await page.reload({ waitUntil: "domcontentloaded", timeout: 60000 });
    await sleep(3000);
    feedUi = await waitForStudentFeedUiVisible(page, 35000);
  }

  if (!feedUi) {
    const body = (await page.locator("body").innerText().catch(() => "")).slice(0, 5000);
    if (bodyLooksLikeAccessDeniedPage(body)) {
      console.error(
        "[nav] Feed returns 'access denied' after " + MAX_RETRIES + " reload attempts. Possible causes:\n" +
          "  • URL with a different student-profile than your account (different student / old link).\n" +
          "  • Session expired: delete toddle-auth.json and re-run: npm run login.\n" +
          "  • Try opening the same URL manually in a browser while logged in."
      );
    } else {
      console.warn(
        "[nav] Feed cards not visible after " + MAX_RETRIES + " reload attempts — continuing; use --dump-dom if empty."
      );
    }
  }
}

async function appendManifest(outDir, line) {
  const f = path.join(outDir, MANIFEST);
  await fs.appendFile(f, JSON.stringify(line) + "\n", "utf8");
}

async function pathExists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/** Unique folder: YYYY-MM-DD, with collision suffix _2, _3, … */
async function allocateDateDir(outRoot, dateStr) {
  let name = dateStr;
  let n = 2;
  while (await pathExists(path.join(outRoot, name))) {
    name = `${dateStr}_${n++}`;
  }
  const full = path.join(outRoot, name);
  await ensureDir(full);
  return { folderName: name, full };
}

function slugFromUrlPath(url, index) {
  try {
    const parts = new URL(url).pathname.split("/").filter(Boolean);
    const last = parts[parts.length - 1] || "post";
    const clean = last.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/_+/g, "_").slice(0, 56);
    return `post_${String(index + 1).padStart(3, "0")}_${clean}`;
  } catch {
    return `post_${String(index + 1).padStart(3, "0")}`;
  }
}

/** Folder: date YYYY-MM-DD or post_NNN_slug when no date is available. */
async function allocatePostFolder(outRoot, dateIsoOrNull, postUrl, index) {
  let base =
    dateIsoOrNull && /^\d{4}-\d{2}-\d{2}$/.test(dateIsoOrNull)
      ? dateIsoOrNull
      : slugFromUrlPath(postUrl || "about:blank", index);
  let name = base;
  let n = 2;
  while (await pathExists(path.join(outRoot, name))) {
    name = `${base}_${n++}`;
  }
  const full = path.join(outRoot, name);
  await ensureDir(full);
  return { folderName: name, full };
}

/** Injects main overflow-scroll container detection into the page (SPA feed, not body). */
async function installScrollHelper(page) {
  await page.evaluate(() => {
    if (window.__toddleBestScrollable) return;
    window.__toddleBestScrollable = function () {
      let best = null;
      let bestScore = 0;
      const visit = (el) => {
        if (!el || el.nodeType !== 1) return;
        const tag = el.tagName;
        if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT") return;
        const st = getComputedStyle(el);
        if (/auto|scroll|overlay/.test(st.overflowY)) {
          const sh = el.scrollHeight;
          const ch = el.clientHeight;
          if (sh > ch + 6) {
            const score = sh * Math.max(1, el.clientWidth);
            if (score > bestScore) {
              bestScore = score;
              best = el;
            }
          }
        }
        for (let i = 0; i < el.children.length; i++) visit(el.children[i]);
      };
      visit(document.body);
      return best || document.scrollingElement || document.documentElement;
    };
  });
}

/**
 * Scroll container for the actual post list (card parent with overflow) — not always the same
 * as __toddleBestScrollable (e.g. sidebar may be larger). Without this, virtualization stays at 1 card.
 */
async function installFeedScrollTarget(page) {
  await installScrollHelper(page);
  await page.evaluate(() => {
    window.__toddleFeedScrollTarget = function () {
      const anchor =
        document.querySelector('[data-test-id="journal-feed-postcard-title"]') ||
        document.querySelector("[class*='SubjectJournalCard']") ||
        document.querySelector("[class*='JournalFeed']") ||
        document.querySelector("[class*='StudentFeed']");
      if (anchor) {
        let el = anchor;
        for (let d = 0; d < 28 && el; d++) {
          const st = getComputedStyle(el);
          if (
            /auto|scroll|overlay/.test(st.overflowY) &&
            el.scrollHeight > el.clientHeight + 10
          ) {
            return el;
          }
          el = el.parentElement;
        }
      }
      const fall = window.__toddleBestScrollable && window.__toddleBestScrollable();
      return fall || document.scrollingElement || document.documentElement;
    };
  });
}

async function scrollFeedViewportForward(page, chunks = 1) {
  await installFeedScrollTarget(page);
  const vp = page.viewportSize() || { width: 1200, height: 900 };
  for (let c = 0; c < chunks; c++) {
    await page.evaluate(() => {
      const el =
        window.__toddleFeedScrollTarget?.() || window.__toddleBestScrollable?.();
      if (!el) return;
      const ch = el.clientHeight || 520;
      const delta = Math.max(160, Math.floor(ch * 0.92));
      const maxTop = Math.max(0, el.scrollHeight - ch);
      el.scrollTop = Math.min(el.scrollTop + delta, maxTop);
    });
    await sleep(85);
    await page.mouse.move(vp.width * 0.48, vp.height * 0.46);
    for (let w = 0; w < 7; w++) {
      await page.mouse.wheel(0, 200);
      await sleep(26);
    }
  }
}

/**
 * Feed row list (Toddle: listitem / article / scroll cards).
 * Must be called after installScrollHelper (uses __toddleBestScrollable).
 */
async function installFeedRowHelper(page) {
  /** Always overwrite — Toddle mutates DOM on scroll (virtualization). */
  await page.evaluate(() => {
    /**
     * Date/time from the feed list (card) — before opening the modal.
     * UI shows e.g. "26 Mar 2026, 3.02 pm"; classes may differ from sinceDateText.
     */
    window.__toddleExtractListDateFromPostcardRow = function (row) {
      if (!row) return "";
      const pickText = (el) => {
        if (!el) return "";
        let t = (el.textContent || "").trim();
        const dt = el.getAttribute && el.getAttribute("datetime");
        if (dt && (!t || t.length < 4)) t = dt;
        return t;
      };
      const selectors = [
        "[class*='sinceDateText']",
        "[class*='SinceDate']",
        "[class*='postedAt' i]",
        "[class*='PostedAt' i]",
        "[class*='postDate' i]",
        "[class*='PostDate' i]",
        "[class*='timestamp' i]",
        "[class*='Timestamp' i]",
        "[class*='cardDate' i]",
        "[class*='CardDate' i]",
        "[class*='dateText' i]",
        "[class*='DateText' i]",
        "[data-test-id*='date' i]",
        "[data-testid*='date' i]",
        "[data-test-id*='time' i]",
        "[data-test-id*='posted' i]",
        "[data-testid*='posted' i]",
        "time[datetime]",
        "time",
      ];
      for (const sel of selectors) {
        try {
          const el = row.querySelector(sel);
          const t = pickText(el);
          if (t.length >= 6 && /\d/.test(t)) return t.slice(0, 160);
        } catch (_) {}
      }
      const title = row.querySelector(
        '[data-test-id="journal-feed-postcard-title"], [data-testid="journal-feed-postcard-title"]'
      );
      if (title) {
        let scope = title.parentElement;
        for (let d = 0; d < 8 && scope; d++) {
          const tEl = scope.querySelector("time[datetime], time");
          const t = pickText(tEl);
          if (t.length >= 6 && /\d/.test(t)) return t.slice(0, 160);
          scope = scope.parentElement;
        }
      }
      const blob = (row.innerText || "").replace(/\s+/g, " ").trim();
      /* File names like Berivan_20260326_1501_00.jpg contain "2026" — don't block the date from UI */
      const blobNoAssetNames = blob.replace(
        /\b[\w-]+_20\d{6}(?:_\d+)*\.(?:jpe?g|png|webp|gif)\b/gi,
        " "
      );
      const gluedToday = blobNoAssetNames.match(
        /\b(\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*)\s*(?=Today\b)/i
      );
      if (gluedToday) return gluedToday[1].trim();
      const en = blobNoAssetNames.match(
        /\b(\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{4}\s*,\s*\d{1,2}[.:]\d{2}\s*(?:am|pm))\b/i
      );
      if (en) return en[1];
      const enShort = blobNoAssetNames.match(
        /\b(\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{4})\b/i
      );
      if (enShort) return enShort[1];
      const dayMonthOnly = blobNoAssetNames.match(
        /\b(\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*)\b/i
      );
      const headForYearCheck = blobNoAssetNames.slice(0, 280);
      if (dayMonthOnly && !/\b20\d{2}\b/.test(headForYearCheck))
        return dayMonthOnly[1].trim();
      const pl = blob.match(
        /\b(\d{1,2}\s+(?:stycznia|lutego|marca|kwietnia|maja|czerwca|lipca|sierpnia|wrze[sś]nia|pa[zź]dziernika|listopada|grudnia)\s+\d{4}[^,]*,\s*\d{1,2}[.:]\d{2}\s*(?:am|pm)?)/i
      );
      if (pl) return pl[1].trim();
      const iso = blob.match(/\b(20\d{2}-\d{2}-\d{2})/);
      if (iso) return iso[1];
      return "";
    };

    window.__toddleGetFeedRows = function () {
      const main = document.querySelector("main") || document.body;

      /** One card = one post title (previously a large wrapper with 1 title was caught as "only 1 card"). */
      const byTitle = [];
      const seenEl = new Set();
      main
        .querySelectorAll(
          '[data-test-id="journal-feed-postcard-title"], [data-testid="journal-feed-postcard-title"]'
        )
        .forEach((title) => {
          const row =
            title.closest('[class*="SubjectJournalCard"]') ||
            title.closest("article") ||
            title.closest('[role="article"]') ||
            title.closest('[role="listitem"]') ||
            title.parentElement;
          if (!row || seenEl.has(row)) return;
          if (!main.contains(row)) return;
          seenEl.add(row);
          byTitle.push(row);
        });
      if (byTitle.length > 0) {
        byTitle.sort((a, b) => {
          const ra = a.getBoundingClientRect();
          const rb = b.getBoundingClientRect();
          return ra.top - rb.top || ra.left - rb.left;
        });
        return byTitle;
      }

      const roots = [];
      const addRoot = (el) => {
        if (!el || el.nodeType !== 1) return;
        roots.push(el);
      };

      const sc = window.__toddleBestScrollable
        ? window.__toddleBestScrollable()
        : document.querySelector("main") || document.body;
      const pools = [sc, main, document.body];

      const trySel = (root, sel) => {
        try {
          root.querySelectorAll(sel).forEach((n) => addRoot(n));
        } catch (_) {}
      };

      for (const pool of pools) {
        trySel(pool, '[class*="SubjectJournalCard"]');
        trySel(pool, '[class*="JournalFeed"] [class*="groupItem"]');
        trySel(pool, '[data-test-id*="journal-feed-postcard"]');
        trySel(pool, '[data-testid*="journal-feed-postcard"]');
        trySel(pool, '[class*="PostCard"], [class*="post-card"], [class*="FeedCard"]');
        trySel(pool, '[class*="StudentFeed"] [class*="Card"], [class*="portfolio"] [class*="Card"]');
        trySel(pool, 'article[role="article"]');
        trySel(pool, '[role="listitem"]');
        trySel(pool, '[role="article"]');
      }

      const candidates = new Set(roots);

      let arr = Array.from(candidates).filter((el) => {
        const r = el.getBoundingClientRect();
        const t = (el.innerText || "").trim();
        const cn = el.className || "";
        if (r.height < 28 || r.width < 64 || t.length < 5) return false;
        const hasHttpImg = !!el.querySelector(
          'img[src^="http"], img[src^="//"], picture img[src^="http"]'
        );
        return (
          el.querySelector("[class*='sinceDateText']") ||
          el.querySelector('[data-test-id="journal-feed-postcard-title"]') ||
          el.querySelector('[data-testid="journal-feed-postcard-title"]') ||
          hasHttpImg ||
          /SubjectJournalCard|journal-feed-postcard|JournalFeed|PostCard|FeedCard|JournalCard/i.test(cn)
        );
      });

      if (arr.length === 0) {
        const pool = sc || main;
        pool.querySelectorAll("div").forEach((div) => {
          const t = (div.innerText || "").trim();
          const r = div.getBoundingClientRect();
          if (t.length < 12 || r.height < 72 || r.width < 140) return;
          if (!div.querySelector("img[src^='http'], img[src^='//'], picture img[src^='http']"))
            return;
          arr.push(div);
        });
        arr = arr.filter((el, i, a) => !a.some((o, j) => j !== i && o !== el && o.contains(el)));
      }

      arr = arr.filter((el, i, a) => !a.some((o, j) => j !== i && o !== el && o.contains(el)));
      arr.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return ra.top - rb.top || ra.left - rb.left;
      });
      return arr;
    };
  });
}

/** Waits until the feed shows cards (lazy load / inna wersja CSS). */
async function waitForFeedRowsVisible(page, cfg) {
  await installScrollHelper(page);
  await installFeedRowHelper(page);
  await sleep(2000);
  for (let t = 0; t < 20; t++) {
    const n = await page.evaluate(() => (window.__toddleGetFeedRows?.() || []).length);
    if (n > 0) {
      console.log(`[feed] Found ${n} cards (attempt ${t + 1}).`);
      return n;
    }
    await wheelBurstOverFeed(page);
    await sleep(600);
    await page.evaluate(() => {
      const el = window.__toddleBestScrollable?.();
      if (el) el.scrollTop = Math.min(el.scrollTop + (el.clientHeight >> 1), el.scrollHeight);
    });
    await sleep(800);
  }
  return 0;
}

/** Mouse wheel burst over main / viewport center — many SPAs only react to wheel events, not scrollTop. */
async function wheelBurstOverFeed(page) {
  const vp = page.viewportSize() || { width: 1400, height: 900 };
  let moved = false;
  for (const sel of ['main', '[role="main"]', "#root"]) {
    const loc = page.locator(sel).first();
    if (await loc.isVisible().catch(() => false)) {
      const box = await loc.boundingBox();
      if (box && box.height > 120 && box.width > 200) {
        await page.mouse.move(
          box.x + box.width * 0.5,
          box.y + Math.min(280, box.height * 0.4)
        );
        moved = true;
        break;
      }
    }
  }
  if (!moved) {
    await page.mouse.move(vp.width * 0.5, vp.height * 0.42);
  }
  for (let w = 0; w < 40; w++) {
    await page.mouse.wheel(0, 480);
    await sleep(35);
  }
}

/**
 * Scrolls the inner feed (overflow) + wheel, waits cfg.pauseMs.
 * Stops when: at the bottom of the list and scrollHeight hasn't grown for several rounds (lazy load finished).
 */
async function scrollFeedToEnd(page, cfg, hooks = {}) {
  const { afterPause } = hooks;
  await installScrollHelper(page);

  let stableBottomNoGrowth = 0;
  /** How many consecutive rounds "at bottom + no scrollHeight growth" before we declare end. */
  const needStable = 2;

  for (let i = 0; i < cfg.scroll; i++) {
    const before = await page.evaluate(() => {
      const el = window.__toddleBestScrollable();
      return {
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        scrollTop: el.scrollTop,
        tag: el.tagName,
      };
    });

    await page.evaluate(() => {
      const el = window.__toddleBestScrollable();
      el.scrollTop = el.scrollHeight;
    });

    await wheelBurstOverFeed(page);
    await sleep(350);
    await wheelBurstOverFeed(page);

    await sleep(cfg.pauseMs);
    if (typeof afterPause === "function") await afterPause();

    const after = await page.evaluate(() => {
      const el = window.__toddleBestScrollable();
      return {
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        scrollTop: el.scrollTop,
      };
    });

    const grown = after.scrollHeight > before.scrollHeight;
    const atBottom =
      after.scrollTop + after.clientHeight >= after.scrollHeight - 10;

    if (atBottom && !grown) stableBottomNoGrowth++;
    else stableBottomNoGrowth = 0;

    console.log(
      `[scroll] ${i + 1}/${cfg.scroll} ` +
        `scrollHeight=${after.scrollHeight} scrollTop=${Math.round(after.scrollTop)} ` +
        `clientH=${after.clientHeight} atBottom=${atBottom} grown=${grown} ` +
        `stableNoGrow=${stableBottomNoGrowth}/${needStable}`
    );

    if (stableBottomNoGrowth >= needStable) {
      console.log(
        "[scroll] Done: at bottom and scrollHeight hasn't grown for several rounds — feed fully loaded."
      );
      break;
    }
  }
}

/** Single card fingerprint function — same for merge and row lookup (virtualization). */
async function ensureFeedFingerprintHelpers(page) {
  await page.evaluate(() => {
    window.__toddleFingerprintRow = function (row) {
      if (!row) return "";
      const dRaw = window.__toddleExtractListDateFromPostcardRow
        ? window.__toddleExtractListDateFromPostcardRow(row)
        : "";
      const d = (dRaw || "").slice(0, 120);
      const titleEl = row.querySelector(
        '[data-test-id="journal-feed-postcard-title"], [data-testid="journal-feed-postcard-title"]'
      );
      const t = titleEl ? titleEl.textContent.trim().slice(0, 400) : "";
      let img = "";
      const im = row.querySelector("img[src*='http']");
      if (im) {
        const s = (im.src || "").split("?")[0];
        img = (s.split("/").pop() || "").slice(0, 100);
      }
      let linkPath = "";
      const a = row.querySelector('a[href*="toddleapp.com"]');
      if (a && a.href) {
        try {
          const u = new URL(a.href);
          linkPath = u.pathname + u.search;
        } catch (_) {}
      }
      let fp = `${d}|||${t}|||${img}|||${linkPath}`;
      if (fp.replace(/\|/g, "").trim().length < 10) {
        const raw = (row.innerText || "").replace(/\s+/g, " ").trim().slice(0, 360);
        if (raw.length > 20) fp = `raw:::${raw}`;
      }
      return fp.length > 12 ? fp : "";
    };
  });
}

/**
 * Single visible feed entry: rowIdx = index in __toddleGetFeedRows(); manifestIdx0 = 0-based for manifest.
 */
async function backupOneFeedRow(page, context, cfg, rowIdx, manifestIdx0) {
  const sinceRaw = await extractFeedRowDateFromRow(page, rowIdx);
  const dateFromCard = extractDateFromText(sinceRaw);

  let postUrl = await getHrefFromFeedRow(page, rowIdx);
  console.log(`  date (card): ${sinceRaw ? sinceRaw.slice(0, 48) : "(none)"}`);
  console.log(`  href in row: ${postUrl || "(none)"}`);

  if (cfg.debugDetail && manifestIdx0 === 0) {
    await writeToddleDebugSnapshot(page, cfg, rowIdx, "card");
  }

  _networkMediaUrls.clear();

  if (!postUrl) {
    const before = page.url();
    const clk = await clickFeedRowPrimaryTarget(page, rowIdx);
    console.log(`  click (title/link): ${clk.ok ? clk.target : "FAILED"}`);
    if (!clk.ok) {
      console.warn("  click failed");
      return;
    }
    await sleep(4500);

    const dialogLoc = page.locator(
      '[role="dialog"], [aria-modal="true"], [class*="ReactModal__Content" i], [class*="modal"][class*="open" i], div[class*="Drawer" i]:visible'
    );
    let hasDialog = await dialogLoc.first().isVisible().catch(() => false);
    if (!hasDialog) {
      await sleep(2200);
      hasDialog = await dialogLoc.first().isVisible().catch(() => false);
    }

    if (hasDialog) {
      if (cfg.debugDetail && manifestIdx0 === 0) {
        await writeToddleDebugSnapshot(page, cfg, rowIdx, "modal");
      }
      const meta = await extractJournalDetailMeta(page);
      let folderDate =
        meta.folderDate || extractDateFromText(meta.description) || dateFromCard;
      const description = meta.description;
      if (!folderDate) folderDate = dateFromCard;
      console.log(`  date (modal): ${folderDate || "(none)"}`);
      console.log(`  desc: ${description ? description.slice(0, 80) + "…" : "(none)"}`);
      const mediaUrls = await harvestAllMediaFromDetailPage(page);
      const { folderName, full: dir } = await allocatePostFolder(
        cfg.out,
        folderDate,
        before,
        manifestIdx0
      );
      console.log(`  → modal | folder: ${folderName} | media files: ${mediaUrls.length}`);
      await savePostMediaAndManifest(context, cfg, manifestIdx0, folderName, dir, mediaUrls, before);
      await fs.writeFile(path.join(dir, "description.txt"), description, "utf8");
      await closeDetailIfOpen(page);
      await sleep(500);
      return;
    }

    const after = page.url();
    if (after !== before && !/\/studentFeed\/?$/i.test(after)) {
      postUrl = after;
    }
  }

  if (postUrl && /toddleapp\.com/i.test(postUrl)) {
    const detail = await context.newPage();
    try {
      await detail.goto(postUrl, { waitUntil: "domcontentloaded", timeout: 120000 });
      await detail.waitForLoadState("networkidle", { timeout: 45000 }).catch(() => {});
      await sleep(2000);

      const meta = await extractJournalDetailMeta(detail);
      let folderDate =
        meta.folderDate || extractDateFromText(meta.description) || dateFromCard;
      const description = meta.description;
      if (!folderDate) folderDate = dateFromCard;
      console.log(`  date (detail): ${folderDate || "(none)"}`);
      console.log(`  desc: ${description ? description.slice(0, 80) + "…" : "(none)"}`);
      const mediaUrls = await harvestAllMediaFromDetailPage(detail);

      const { folderName, full: dir } = await allocatePostFolder(cfg.out, folderDate, postUrl, manifestIdx0);
      console.log(`  → folder: ${folderName} | media files: ${mediaUrls.length}`);
      await savePostMediaAndManifest(context, cfg, manifestIdx0, folderName, dir, mediaUrls, postUrl);
      await fs.writeFile(path.join(dir, "description.txt"), description, "utf8");
    } finally {
      await detail.close().catch(() => {});
    }
  } else if (!postUrl) {
    console.warn(
      "  After clicking title, still no URL or view — skipping (scroll/overlay?). Try --dump-dom."
    );
  }

  await sleep(400);
}

/** Strategy: large img → smaller img → rows (article / scroll children / clickable blocks). */
async function probeFeedEntries(page) {
  return page.evaluate(() => {
    const large = (function () {
      const main = document.querySelector("main") || document.body;
      return Array.from(main.querySelectorAll("img")).filter((img) => {
        const src = img.getAttribute("src") || img.src || "";
        if (!src.startsWith("http")) return false;
        const r = img.getBoundingClientRect();
        if (r.width * r.height < 1200) return false;
        if (/avatar|icon|logo|emoji|favicon|spinner|placeholder/i.test(src)) return false;
        return true;
      });
    })();
    if (large.length) return { total: large.length, strategy: "largeImg" };

    const small = (function () {
      const main = document.querySelector("main") || document.body;
      return Array.from(main.querySelectorAll("img")).filter((img) => {
        const src = img.getAttribute("src") || img.src || "";
        if (!src.startsWith("http")) return false;
        const r = img.getBoundingClientRect();
        if (r.width * r.height < 400) return false;
        if (/avatar|icon|logo|emoji|favicon|spinner|placeholder/i.test(src)) return false;
        return true;
      });
    })();
    if (small.length) return { total: small.length, strategy: "smallImg" };

    const main = document.querySelector("main") || document.body;
    let rows = Array.from(main.querySelectorAll('article, [role="article"]')).filter((el) => {
      const r = el.getBoundingClientRect();
      return r.height > 48 && r.width > 120;
    });

    if (rows.length === 0 && window.__toddleBestScrollable) {
      const sc = window.__toddleBestScrollable();
      rows = Array.from(sc.querySelectorAll(":scope > div")).filter((div) => {
        const r = div.getBoundingClientRect();
        return r.height > 64 && r.width > 220;
      });
    }

    if (rows.length === 0) {
      rows = Array.from(main.querySelectorAll("div")).filter((div) => {
        const s = getComputedStyle(div);
        const r = div.getBoundingClientRect();
        return (
          (s.cursor === "pointer" || div.tabIndex === 0 || div.getAttribute("role") === "button") &&
          r.height > 56 &&
          r.width > 200
        );
      });
    }

    rows = rows.filter((e, i, arr) => !arr.some((o, j) => j !== i && o !== e && o.contains(e)));
    rows.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);

    return { total: rows.length, strategy: rows.length ? "row" : "none" };
  });
}

async function clickFeedEntry(page, index, strategy) {
  return page.evaluate(
    ({ i, strategy: st }) => {
      const main = document.querySelector("main") || document.body;

      function filterFeedImages(minArea) {
        const root = document.querySelector("main") || document.body;
        return Array.from(root.querySelectorAll("img")).filter((img) => {
          const src = img.getAttribute("src") || img.src || "";
          if (!src.startsWith("http")) return false;
          const r = img.getBoundingClientRect();
          if (r.width * r.height < minArea) return false;
          if (/avatar|icon|logo|emoji|favicon|spinner|placeholder/i.test(src)) return false;
          return true;
        });
      }

      function clickImg(minArea) {
        const imgs = filterFeedImages(minArea);
        const img = imgs[i];
        if (!img) return false;
        img.scrollIntoView({ block: "center", behavior: "instant" });
        let el = img;
        for (let d = 0; d < 14 && el; d++) {
          const p = el.parentElement;
          if (!p || p === main) break;
          const s = getComputedStyle(p);
          const role = p.getAttribute("role");
          if (
            s.cursor === "pointer" ||
            role === "button" ||
            p.tabIndex === 0 ||
            p.getAttribute("data-clickable")
          ) {
            p.click();
            return true;
          }
          el = p;
        }
        img.click();
        return true;
      }

      if (st === "largeImg") return clickImg(1200);
      if (st === "smallImg") return clickImg(400);

      let rows = Array.from(main.querySelectorAll('article, [role="article"]')).filter((el) => {
        const r = el.getBoundingClientRect();
        return r.height > 48 && r.width > 120;
      });
      if (rows.length === 0 && window.__toddleBestScrollable) {
        const sc = window.__toddleBestScrollable();
        rows = Array.from(sc.querySelectorAll(":scope > div")).filter((div) => {
          const r = div.getBoundingClientRect();
          return r.height > 64 && r.width > 220;
        });
      }
      if (rows.length === 0) {
        rows = Array.from(main.querySelectorAll("div")).filter((div) => {
          const s = getComputedStyle(div);
          const r = div.getBoundingClientRect();
          return (
            (s.cursor === "pointer" || div.tabIndex === 0 || div.getAttribute("role") === "button") &&
            r.height > 56 &&
            r.width > 200
          );
        });
      }
      rows = rows.filter((e, j, arr) => !arr.some((o, k) => k !== j && o !== e && o.contains(e)));
      rows.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
      const row = rows[i];
      if (!row) return false;
      row.scrollIntoView({ block: "center", behavior: "instant" });
      row.click();
      return true;
    },
    { i: index, strategy }
  );
}

async function extractDateNearEntry(page, index, strategy) {
  return page.evaluate(
    ({ i, strategy: st }) => {
      const main = document.querySelector("main") || document.body;

      function filterFeedImages(minArea) {
        const root = document.querySelector("main") || document.body;
        return Array.from(root.querySelectorAll("img")).filter((img) => {
          const src = img.getAttribute("src") || img.src || "";
          if (!src.startsWith("http")) return false;
          const r = img.getBoundingClientRect();
          if (r.width * r.height < minArea) return false;
          if (/avatar|icon|logo|emoji|favicon|spinner|placeholder/i.test(src)) return false;
          return true;
        });
      }

      if (st === "largeImg" || st === "smallImg") {
        const minA = st === "largeImg" ? 1200 : 400;
        const imgs = filterFeedImages(minA);
        const img = imgs[i];
        if (!img) return "";
        let block = img.closest("article") || img.closest('[class*="card"]') || img.parentElement;
        let text = "";
        for (let d = 0; d < 8 && block; d++) {
          text += " " + (block.innerText || "").slice(0, 1200);
          block = block.parentElement;
        }
        return text;
      }
      let rows = Array.from(main.querySelectorAll('article, [role="article"]')).filter((el) => {
        const r = el.getBoundingClientRect();
        return r.height > 48 && r.width > 120;
      });
      if (rows.length === 0 && window.__toddleBestScrollable) {
        const sc = window.__toddleBestScrollable();
        rows = Array.from(sc.querySelectorAll(":scope > div")).filter((div) => {
          const r = div.getBoundingClientRect();
          return r.height > 64 && r.width > 220;
        });
      }
      if (rows.length === 0) {
        rows = Array.from(main.querySelectorAll("div")).filter((div) => {
          const s = getComputedStyle(div);
          const r = div.getBoundingClientRect();
          return (
            (s.cursor === "pointer" || div.tabIndex === 0 || div.getAttribute("role") === "button") &&
            r.height > 56 &&
            r.width > 200
          );
        });
      }
      rows = rows.filter((e, j, arr) => !arr.some((o, k) => k !== j && o !== e && o.contains(e)));
      rows.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
      const row = rows[i];
      return row ? (row.innerText || "").slice(0, 1500) : "";
    },
    { i: index, strategy }
  );
}

async function extractModalOrPageContent(page) {
  await sleep(400);
  const hasDialog = await page
    .locator('[role="dialog"], [aria-modal="true"]')
    .first()
    .isVisible()
    .catch(() => false);

  const description = await page.evaluate(() => {
    const d =
      document.querySelector('[role="dialog"]') ||
      document.querySelector("[aria-modal='true']") ||
      Array.from(document.querySelectorAll("div")).find(
        (el) =>
          getComputedStyle(el).zIndex !== "auto" &&
          el.getBoundingClientRect().width > 400 &&
          /modal|drawer|overlay/i.test(el.className)
      ) ||
      document.querySelector("main") ||
      document.body;
    const t = (d.innerText || "").trim();
    return t.slice(0, 50000);
  });

  const imageUrls = await page.evaluate(() => {
    const d =
      document.querySelector('[role="dialog"]') ||
      document.querySelector("[aria-modal='true']") ||
      document.querySelector("main") ||
      document.body;
    const set = new Set();
    d.querySelectorAll("img").forEach((img) => {
      const src = img.src || img.getAttribute("src");
      if (!src || !src.startsWith("http")) return;
      const r = img.getBoundingClientRect();
      if (r.width * r.height < 400 && r.width < 32) return;
      if (/avatar|icon|emoji|favicon|logo|spinner|placeholder/i.test(src)) return;
      set.add(src);
    });
    d.querySelectorAll("video[src], source[src]").forEach((v) => {
      const src = v.src || v.getAttribute("src");
      if (src && src.startsWith("http")) set.add(src);
    });
    return [...set];
  });

  return { description, imageUrls, hasDialog };
}

async function closeDetailIfOpen(page) {
  await page.keyboard.press("Escape");
  await sleep(400);
  const closeBtn = page.locator(
    'button[aria-label*="Close" i], button[aria-label*="Close" i], [data-testid*="close" i], [aria-label="close"]'
  ).first();
  if (await closeBtn.isVisible().catch(() => false)) {
    await closeBtn.click().catch(() => {});
    await sleep(300);
  }
}

async function downloadMediaGet(context, url) {
  const res = await context.request.get(url, { timeout: 120000 });
  if (!res.ok()) throw new Error(`HTTP ${res.status()}`);
  const buf = await res.body();
  const ct = res.headers()["content-type"] || "";
  return { buf, ct };
}

function upgradeToFullSizeUrl(u) {
  try {
    const url = new URL(u);
    ["w", "width", "h", "height", "resize", "size"].forEach((p) => url.searchParams.delete(p));
    let s = url.toString();
    s = s.replace(/[?&]w=\d+/gi, "").replace(/[?&]h=\d+/gi, "");
    return s;
  } catch {
    return u;
  }
}

async function waitGalleryMediaSettled(detailPage) {
  await detailPage.evaluate(() => {
    const imgs = Array.from(document.images || []);
    const imgPromises = imgs.map(
      (img) =>
        new Promise((resolve) => {
          if (img.complete && img.naturalWidth > 0) return resolve();
          const t = setTimeout(resolve, 4000);
          img.onload = () => {
            clearTimeout(t);
            resolve();
          };
          img.onerror = () => {
            clearTimeout(t);
            resolve();
          };
        })
    );
    const videos = Array.from(document.querySelectorAll("video"));
    const vidPromises = videos.map(
      (v) =>
        new Promise((resolve) => {
          if (v.readyState >= 2) return resolve();
          const t = setTimeout(resolve, 8000);
          const done = () => {
            clearTimeout(t);
            resolve();
          };
          v.addEventListener("loadeddata", done, { once: true });
          v.addEventListener("error", done, { once: true });
        })
    );
    return Promise.all([...imgPromises, ...vidPromises]);
  }).catch(() => {});
}

/** For evaluate: selects the largest visible post panel (modal/drawer), not the feed list. */
async function ensureJournalDetailDomHelpers(detailPage) {
  await detailPage.evaluate(() => {
    window.__toddlePickJournalDetailRoot = function () {
      const sels = [
        '[role="dialog"]',
        '[aria-modal="true"]',
        '[class*="ReactModal__Content"]',
        '[class*="Modal__Content"]',
        '[class*="Drawer"]',
      ];
      let best = null;
      let bestArea = 0;
      for (const sel of sels) {
        document.querySelectorAll(sel).forEach((el) => {
          const st = getComputedStyle(el);
          if (st.display === "none" || st.visibility === "hidden") return;
          const r = el.getBoundingClientRect();
          if (r.width < 72 || r.height < 56) return;
          if (r.bottom < -40 || r.top > window.innerHeight + 40) return;
          const a = r.width * r.height;
          if (a > bestArea) {
            bestArea = a;
            best = el;
          }
        });
      }
      return best;
    };
  });
}

/**
 * Date + description exclusively from the open post detail view (modal / detail page).
 * document.querySelector without scope grabbed the first sinceDateText from the list → same date for every post.
 */
/** Removes noise from description (file names, UI artifacts, duplicates) — after DOM extraction. */
function cleanDescriptionText(s) {
  if (!s || typeof s !== "string") return "";
  let t = s.replace(/\u00a0/g, " ").replace(/\r/g, "\n");
  /* "00:00 / 00:00" video player timecodes */
  t = t.replace(/\d{1,2}:\d{2}\s*\/\s*\d{1,2}:\d{2}/g, "");
  /* File names / PDF names stuck to beginning: "20250908_094015", "Gr1...Slides.pdf" */
  t = t.replace(/^\d{8}[_\d]*/gm, "");
  t = t.replace(/[^\n]*\.pdf/gi, "");
  /* "SomeName ... tagged OtherName ..." + optional date — any number of name words */
  t = t.replace(/(?:[A-Z][a-zżźćńółęąś]+\s+){1,4}tagged\s+(?:[A-Z][a-zżźćńółęąś]+\s*){1,4}/g, "");
  /* "26 Mar 2026" or "9 Feb" date at start of remaining text; don't eat next capital letter */
  t = t.replace(/^\s*\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)(?:[a-z]*(?:\s+\d{4}))?\s*(?=[A-Z\n]|$)/gim, "");
  t = t.replace(/[A-Za-z0-9_\-]{4,}\d{4,}[_\w\-]*\.(?:jpe?g|png|webp|gif|mp4|mov|webm)\b/gi, "");
  t = t.replace(/\bImage\b/gi, "");
  t = t.replace(/Shift\s*\+\s*Return[^\n]*/gi, "");
  t = t.replace(/\b(Like|Comment)\s*$/gim, "");
  t = t.replace(/Liked by[^.\n]+/gi, "");
  const chunks = t.split(/\n+/).map((x) => x.trim()).filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const line of chunks) {
    if (line.length < 12) continue;
    if (/^(Unit\s+\d+|BD|AG|Image)$/i.test(line)) continue;
    if (/^Shift/i.test(line)) continue;
    const k = line.slice(0, 200);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(line);
  }
  let joined = out.join("\n\n").trim();
  const parts = joined.split(/\n\n+/);
  const uniq = [];
  for (const p of parts) {
    const t = p.trim();
    if (!t) continue;
    if (uniq.length && uniq[uniq.length - 1] === t) continue;
    uniq.push(t);
  }
  joined = uniq.join("\n\n");
  return joined.slice(0, 50000);
}

/** Saves toddle-debug-postcard-row.json / toddle-debug-modal.json when --debug-detail is set */
async function writeToddleDebugSnapshot(page, cfg, rowIdx, phase) {
  if (!cfg.debugDetail) return;
  const base = path.isAbsolute(cfg.out) ? cfg.out : path.join(process.cwd(), cfg.out);
  await ensureDir(base);
  if (phase === "card" || phase === "both") {
    const data = await page.evaluate((i) => {
      const rows = window.__toddleGetFeedRows?.() || [];
      const row = rows[i];
      if (!row) return { error: "no row", i };
      return {
        rowIdx: i,
        dateExtracted: window.__toddleExtractListDateFromPostcardRow
          ? window.__toddleExtractListDateFromPostcardRow(row)
          : null,
        innerTextSample: (row.innerText || "").slice(0, 2500),
        outerHTMLSample: row.outerHTML.slice(0, 14000),
      };
    }, rowIdx);
    const f = path.join(base, "toddle-debug-postcard-row.json");
    await fs.writeFile(f, JSON.stringify(data, null, 2), "utf8");
    console.warn(`[debug] Saved: ${f}`);
  }
  if (phase === "modal" || phase === "both") {
    await ensureJournalDetailDomHelpers(page);
    const data = await page.evaluate(() => {
      const root = window.__toddlePickJournalDetailRoot?.();
      const probe = (sel) => {
        const els = root ? root.querySelectorAll(sel) : [];
        const first = root?.querySelector(sel);
        return {
          sel,
          count: els.length,
          head: first ? (first.innerText || "").slice(0, 400) : "",
        };
      };
      return {
        hasRoot: !!root,
        rootClass: root?.className?.slice(0, 300),
        probes: [
          probe('[data-test-id="journal-post-description"]'),
          probe('[class*="RichText"]'),
          probe("p"),
        ],
        rootTextSample: root ? (root.innerText || "").slice(0, 2000) : "",
      };
    });
    const f = path.join(base, "toddle-debug-modal.json");
    await fs.writeFile(f, JSON.stringify(data, null, 2), "utf8");
    console.warn(`[debug] Saved: ${f}`);
  }
}

async function extractJournalDetailMeta(detailPage) {
  await ensureJournalDetailDomHelpers(detailPage);
  const raw = await detailPage.evaluate(() => {
    const KILL_SELS =
      'script, style, img, video, picture, source, nav, header, footer, svg, ' +
      '[aria-label*="Close" i], [class*="closeButton" i], [class*="CloseIcon" i], ' +
      '[class*="carousel" i], [class*="Carousel" i], [class*="swiper" i], ' +
      '[class*="gallery" i], [class*="avatar" i], [role="toolbar"], ' +
      'button, [class*="Like" i][class*="btn" i], [class*="Comment" i][class*="btn" i], ' +
      'button[class*="send" i], [class*="MediaViewer" i], [class*="ImageGrid" i]';

    function killUi(node) {
      node.querySelectorAll(KILL_SELS).forEach((s) => s.remove());
    }

    function pickJournalBodyText(root) {
      if (!root) return "";

      const descSels = [
        '[data-test-id="journal-post-description"]',
        '[data-testid="journal-post-description"]',
        '[data-test-id*="post-description" i]',
        '[data-testid*="post-description" i]',
        '[data-test-id*="journal" i][data-test-id*="description" i]',
        '[class*="JournalDetail"] [class*="RichText" i]',
        '[class*="feed"][class*="detail" i] [class*="RichText" i]',
        '[class*="RichTextEditor"]',
        '[class*="rich-text" i]',
        '[class*="trix-content"]',
        '[class*="ProseMirror"]',
        '[class*="ql-editor"]',
        '[class*="PostBody" i]',
        '[class*="post-body" i]',
        '[class*="description" i][class*="journal" i]',
        '[class*="description" i]',
      ];
      for (const sel of descSels) {
        try {
          const el = root.querySelector(sel);
          if (!el) continue;
          /* textContent works on detached clones (innerText does NOT in Chromium) */
          const c = el.cloneNode(true);
          killUi(c);
          const txt = (c.textContent || "").replace(/\s+/g, " ").trim();
          if (txt.length > 40) return txt.slice(0, 50000);
        } catch (_) {}
      }

      const paras = Array.from(root.querySelectorAll("p")).filter((p) => {
        const tx = (p.innerText || "").trim();
        return (
          tx.length > 50 &&
          /[aeiouąęó]{2,}/i.test(tx) &&
          !/tagged|Liked by|^Like$|^Comment$|Unit\s+\d|\.jpe?g/i.test(tx)
        );
      });
      if (paras.length) {
        const tx = paras
          .map((p) => (p.innerText || "").trim())
          .filter(Boolean)
          .join("\n\n");
        if (tx.length > 40) return tx.slice(0, 50000);
      }

      /* FALLBACK: use root.innerText directly (works because root is in the live DOM;
         cloneNode + innerText returns "" in Chromium for detached nodes!) */
      const allText = (root.innerText || root.textContent || "").trim();
      const lines = allText.split(/\n/);

      const DATE_RE = /^\d{1,2}\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)/i;
      const NOISE_RE = /^(Like|Comment|Share|Send|Image|Unit\s+\d|Liked by|Write your comment|Shift)/i;
      const FILE_RE = /\.(jpe?g|png|webp|gif|mp4|mov|webm|pdf)$/i;
      const FNAME_LINE = /^[A-Za-z0-9_\-]{4,}\d{4,}[_\w\-]*\.(jpe?g|png|webp|gif|mp4|mov|webm)/i;

      let startIdx = -1;
      for (let i = 0; i < lines.length; i++) {
        const l = lines[i].trim();
        if (DATE_RE.test(l) && l.length < 30) { startIdx = i + 1; break; }
      }
      if (startIdx === -1) startIdx = 0;

      const descLines = [];
      for (let i = startIdx; i < lines.length; i++) {
        const l = lines[i].trim();
        if (!l) continue;
        if (FNAME_LINE.test(l)) break;
        if (FILE_RE.test(l) && l.length < 160) break;
        if (NOISE_RE.test(l)) break;
        if (/tagged/i.test(l) && l.length < 80) continue;
        if (/^(BD|AG|AH|BK|BM|AD|AK|AM|AO|AB|SA|SD|SK)$/i.test(l)) continue;
        if (/and\s+\d+\s+others?/i.test(l) && l.length < 40) break;
        if (l.length < 8) continue;
        descLines.push(l);
      }
      const fb = descLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
      if (fb.length > 30) return fb.slice(0, 50000);
      return "";
    }

    function pickDateFromRoot(root) {
      if (!root) return { dateText: "", isoDate: "" };

      /* Specific selectors first */
      const dateSels = [
        "[class*='sinceDateText']",
        "[class*='SinceDate']",
        "[class*='postedAt' i]",
        "[class*='PostedAt' i]",
        "[class*='postDate' i]",
        "[class*='PostDate' i]",
        "[class*='timestamp' i]",
        "[class*='Timestamp' i]",
        "[class*='dateText' i]",
        "[class*='DateText' i]",
        "[data-test-id*='date' i]",
        "[data-testid*='date' i]",
        "[data-test-id*='time' i]",
        "[data-test-id*='posted' i]",
        "[data-testid*='posted' i]",
      ];
      for (const sel of dateSels) {
        try {
          const el = root.querySelector(sel);
          if (!el) continue;
          const t = (el.textContent || "").trim();
          if (t.length >= 5 && /\d/.test(t)) return { dateText: t.slice(0, 200), isoDate: "" };
        } catch (_) {}
      }

      const timeEl = root.querySelector("time[datetime]");
      if (timeEl?.getAttribute("datetime")) {
        const m = (timeEl.getAttribute("datetime") || "").match(/^(\d{4}-\d{2}-\d{2})/);
        if (m) return { dateText: "", isoDate: m[1] };
        return { dateText: (timeEl.textContent || "").trim(), isoDate: "" };
      }

      /* Fallback: scan all text nodes in the dialog for a date-like pattern */
      const fullText = (root.innerText || "").replace(/\s+/g, " ").slice(0, 3000);
      /* "26 Mar 2026, 3.02 pm" */
      const mFull = fullText.match(
        /\b(\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{4})\b/i
      );
      if (mFull) return { dateText: mFull[1], isoDate: "" };
      /* "26 Mar" without year */
      const cleanedText = fullText.replace(
        /\b[\w-]+_20\d{6}(?:_\d+)*\.(?:jpe?g|png|webp|gif)\b/gi, " "
      );
      const mShort = cleanedText.match(
        /\b(\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*)\b/i
      );
      if (mShort) return { dateText: mShort[1], isoDate: "" };
      /* ISO date */
      const mIso = fullText.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
      if (mIso) return { dateText: "", isoDate: mIso[1] };
      return { dateText: "", isoDate: "" };
    }

    const root = window.__toddlePickJournalDetailRoot?.();
    const out = { dateText: "", isoDate: "", desc: "", debug: "" };

    if (!root) {
      out.debug = "no_root";
      const main = document.querySelector("main") || document.body;
      const d = pickDateFromRoot(main);
      out.dateText = d.dateText;
      out.isoDate = d.isoDate;
      out.desc = pickJournalBodyText(main);
      return out;
    }

    out.debug = "root_class=" + (root.className || "").slice(0, 120);
    const d = pickDateFromRoot(root);
    out.dateText = d.dateText;
    out.isoDate = d.isoDate;
    out.desc = pickJournalBodyText(root);

    return out;
  });

  console.log(`  [meta] debug: ${raw.debug || "-"}, dateText: ${(raw.dateText || "").slice(0, 60)}, isoDate: ${raw.isoDate || "-"}, descLen: ${(raw.desc || "").length}`);

  let folderDate = null;
  if (raw.isoDate && /^\d{4}-\d{2}-\d{2}$/.test(raw.isoDate)) folderDate = raw.isoDate;
  if (!folderDate) folderDate = extractDateFromText(raw.dateText);
  if (!folderDate) folderDate = extractDateFromText(raw.desc);

  return {
    folderDate,
    description: cleanDescriptionText(raw.desc || "").trim().slice(0, 50000),
  };
}

/** Media URLs from the post view: images, videos, audio, PDFs, attachments. */
async function extractMediaUrlsFromDetailView(detailPage) {
  await ensureJournalDetailDomHelpers(detailPage);
  return detailPage.evaluate(() => {
    const scope =
      window.__toddlePickJournalDetailRoot?.() ||
      document.querySelector('[role="dialog"]') ||
      document.querySelector("[aria-modal='true']") ||
      document.querySelector("main") ||
      document.body;
    const out = [];
    const seen = new Set();
    const SKIP = /avatar|icon|emoji|favicon|logo|spinner|placeholder|1x1|blank|tracking|analytics|pixel/i;
    const pushHttp = (u) => {
      if (!u || typeof u !== "string") return;
      u = u.trim();
      if (!u.startsWith("http")) return;
      if (SKIP.test(u)) return;
      if (seen.has(u)) return;
      seen.add(u);
      out.push(u);
    };

    /* Images */
    scope.querySelectorAll("img").forEach((img) => {
      const u = img.currentSrc || img.src || img.getAttribute("data-src") || "";
      if (!u.startsWith("http")) return;
      if (SKIP.test(u)) return;
      const r = img.getBoundingClientRect();
      if (r.width < 28 && r.height < 28 && img.naturalWidth < 80) return;
      pushHttp(u);
    });

    /* Video elements + their <source> children */
    scope.querySelectorAll("video").forEach((video) => {
      pushHttp(video.currentSrc || video.src || video.getAttribute("data-src"));
      video.querySelectorAll("source[src]").forEach((s) => {
        pushHttp(s.src || s.getAttribute("src"));
      });
    });

    /* Audio elements */
    scope.querySelectorAll("audio").forEach((audio) => {
      pushHttp(audio.currentSrc || audio.src || audio.getAttribute("data-src"));
      audio.querySelectorAll("source[src]").forEach((s) => {
        pushHttp(s.src || s.getAttribute("src"));
      });
    });

    /* Stand-alone <source> elements (e.g. inside <picture> or custom players) */
    scope.querySelectorAll("source[src]").forEach((s) => {
      pushHttp(s.src || s.getAttribute("src"));
    });

    /* Links (<a href>) to downloadable files: PDFs, docs, cloud URLs */
    scope.querySelectorAll("a[href]").forEach((a) => {
      const h = a.href || a.getAttribute("href") || "";
      if (!h.startsWith("http")) return;
      if (/\.(pdf|doc[x]?|xls[x]?|ppt[x]?|zip|rar|mp4|webm|mov|mp3|wav|ogg)(\?|#|$)/i.test(h)) {
        pushHttp(h);
        return;
      }
      if (/cloud\.toddleapp\.com/i.test(h) && /\/content\//i.test(h)) {
        pushHttp(h);
      }
    });

    /* data-src / data-url / data-video-url / data-file-url on any element */
    const dataAttrs = ["data-src", "data-url", "data-video-url", "data-file-url",
                       "data-original", "data-full-url", "data-download-url"];
    scope.querySelectorAll("*").forEach((el) => {
      for (const attr of dataAttrs) {
        const v = el.getAttribute(attr);
        if (v) pushHttp(v);
      }
    });

    /* background-image: url(...) */
    scope.querySelectorAll("[style]").forEach((el) => {
      const st = el.getAttribute("style") || "";
      const m = st.match(/url\(["']?([^"')]+)["']?\)/g);
      if (m) {
        for (const raw of m) {
          const u = raw.replace(/url\(["']?/, "").replace(/["']?\)$/, "");
          pushHttp(u);
        }
      }
    });

    return out;
  });
}

async function tryClickGalleryNext(detailPage) {
  const selectors = [
    'button[aria-label*="Next" i]',
    'button[aria-label*="następ" i]',
    '[aria-label*="Next" i][role="button"]',
    '[aria-label*="next image" i]',
    '[aria-label*="next video" i]',
    'button:has-text("Next")',
    '[data-testid*="next" i]',
    '[class*="Photo"] [class*="next" i]',
    '[class*="carousel"] button[class*="right" i]',
    '[class*="swiper"] [class*="next" i]',
    '[class*="Video"] [class*="next" i]',
  ];
  for (const sel of selectors) {
    const loc = detailPage.locator(sel).first();
    if (await loc.isVisible().catch(() => false)) {
      const dis = await loc.isDisabled().catch(() => false);
      if (dis) continue;
      await loc.click({ timeout: 4000 }).catch(() => {});
      return true;
    }
  }
  return false;
}

/**
 * Collects images and videos from the current slide, clicks Next repeatedly until no more slides or no new URLs.
 */
async function harvestAllMediaFromDetailPage(detailPage) {
  const collected = new Set();
  let noNewStreak = 0;

  for (let step = 0; step < 120; step++) {
    await sleep(900);
    await waitGalleryMediaSettled(detailPage);
    const batch = await extractMediaUrlsFromDetailView(detailPage);
    let added = 0;
    for (const raw of batch) {
      const u = upgradeToFullSizeUrl(raw);
      if (!looksLikeMediaUrl(u)) continue;
      if (/avatar|icon|emoji|favicon|logo|spinner|placeholder/i.test(u)) continue;
      if (!collected.has(u)) {
        collected.add(u);
        added++;
      }
    }
    if (added === 0) noNewStreak++;
    else noNewStreak = 0;

    const clicked = await tryClickGalleryNext(detailPage);
    if (!clicked) {
      if (noNewStreak >= 2 || step > 0) break;
      continue;
    }
    await sleep(1600);
    if (noNewStreak >= 4) break;
  }

  for (const u of _networkMediaUrls) {
    const uu = upgradeToFullSizeUrl(u);
    if (!collected.has(uu) && looksLikeMediaUrl(uu)) {
      collected.add(uu);
    }
  }
  _networkMediaUrls.clear();

  /* Deduplicate: prefer /content/ over /processed/ (processed = server-generated thumbnail) */
  const result = [...collected];
  const hasContent = result.some((u) => /\/content\//i.test(u));
  const filtered = hasContent
    ? result.filter((u) => !/\/processed\//i.test(u) || !hasContent)
    : result;
  return filtered;
}

/** Post body only — always from the open detail view (see extractJournalDetailMeta). */
async function extractPostDescriptionNarrow(detailPage) {
  const m = await extractJournalDetailMeta(detailPage);
  return m.description;
}

async function extractDateFromDetailPage(detailPage) {
  const m = await extractJournalDetailMeta(detailPage);
  return m.folderDate;
}

async function dumpFeedDiagnostics(page, outDir) {
  await ensureDir(outDir);
  const payload = await page.evaluate(() => {
    const links = [];
    document.querySelectorAll("a[href]").forEach((a) => {
      links.push({
        href: a.href,
        text: (a.innerText || "").slice(0, 80),
        className: a.className,
      });
    });
    const testids = [];
    document.querySelectorAll("[data-testid]").forEach((el) => {
      testids.push({
        id: el.getAttribute("data-testid"),
        tag: el.tagName,
        className: el.className,
      });
    });
    const roles = [];
    document.querySelectorAll("[role]").forEach((el) => {
      const r = el.getAttribute("role") || "";
      if (/list|row|article|feed|dialog|option|grid/i.test(r))
        roles.push({ role: r, className: el.className });
    });
    return {
      url: location.href,
      title: document.title,
      mainClass: (document.querySelector("main") || {}).className,
      bodyChildTagClasses: [...document.body.children].map((c) => ({
        tag: c.tagName,
        className: c.className,
      })),
      linkSample: links.slice(0, 200),
      testIds: testids.slice(0, 300),
      roles: roles.slice(0, 120),
    };
  });
  await fs.writeFile(path.join(outDir, "toddle-feed-debug.json"), JSON.stringify(payload, null, 2), "utf8");
  const htmlSnippet = await page.evaluate(() => {
    const m = document.querySelector("main") || document.body;
    return m.outerHTML.slice(0, 300000);
  });
  await fs.writeFile(path.join(outDir, "main-outer.html"), htmlSnippet, "utf8");
  console.log(`[dump] Saved: ${path.join(outDir, "toddle-feed-debug.json")}, main-outer.html`);
}

async function countFeedRows(page) {
  return page.evaluate(() =>
    window.__toddleGetFeedRows ? window.__toddleGetFeedRows().length : 0
  );
}

async function getRowPreviewText(page, index) {
  return page.evaluate((i) => {
    const rows = window.__toddleGetFeedRows();
    return rows[i] ? (rows[i].innerText || "").slice(0, 2500) : "";
  }, index);
}

/** Date from the feed list — from the card, before opening the post (patrz __toddleExtractListDateFromPostcardRow). */
async function extractFeedRowDateFromRow(page, index) {
  return page.evaluate((i) => {
    const rows = window.__toddleGetFeedRows?.();
    if (!rows || !rows[i]) return "";
    if (window.__toddleExtractListDateFromPostcardRow) {
      return window.__toddleExtractListDateFromPostcardRow(rows[i]) || "";
    }
    const row = rows[i];
    const el =
      row.querySelector("[class*='sinceDateText']") ||
      row.querySelector("[class*='SinceDate']");
    return el ? (el.textContent || "").trim() : "";
  }, index);
}

/** Current row index for a segment (after closing the modal, snapshot indices are stale — virtualization). */
async function resolveFeedRowIndexByFingerprint(page, fingerprint) {
  await installFeedRowHelper(page);
  await ensureFeedFingerprintHelpers(page);
  return page.evaluate((fp) => {
    const rows = window.__toddleGetFeedRows?.() || [];
    for (let i = 0; i < rows.length; i++) {
      if (window.__toddleFingerprintRow(rows[i]) === fp) {
        rows[i].scrollIntoView({ block: "center", behavior: "instant" });
        return i;
      }
    }
    return -1;
  }, fingerprint);
}

async function getHrefFromFeedRow(page, index) {
  return page.evaluate((i) => {
    const rows = window.__toddleGetFeedRows();
    const row = rows[i];
    if (!row) return null;
    const herePath = new URL(location.href).pathname;
    for (const a of row.querySelectorAll("a[href], a")) {
      let h = a.href || a.getAttribute("href");
      if (!h || h === "#" || h.startsWith("javascript:")) continue;
      if (h.startsWith("/")) h = location.origin + h;
      if (!/toddleapp\.com/i.test(h)) continue;
      let path = "";
      try {
        path = new URL(h).pathname;
      } catch {
        continue;
      }
      if (/studentFeed\/?$/i.test(path)) continue;
      if (path === herePath) continue;
      if (/sign|login|logout/i.test(path)) continue;
      return h;
    }
    return null;
  }, index);
}

/**
 * Click the element leading to the post.
 * Toddle: handler is often on the description / card title (`journal-feed-postcard-title`, cardBody).
 * We use a marker + locator.click() — raw el.click() in evaluate bypasses some React handlers.
 */
async function clickFeedRowPrimaryTarget(page, index) {
  await page.evaluate(() => {
    document.querySelectorAll("[data-toddle-backup-target]").forEach((el) => {
      el.removeAttribute("data-toddle-backup-target");
    });
  });

  const meta = await page.evaluate((i) => {
    const rows = window.__toddleGetFeedRows();
    const row = rows[i];
    if (!row) return { ok: false, target: "none" };

    row.scrollIntoView({ block: "center", behavior: "instant" });

    const visible = (el) => {
      if (!el || el.nodeType !== 1) return null;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return null;
      const st = getComputedStyle(el);
      if (st.visibility === "hidden" || st.display === "none") return null;
      return el;
    };

    const mark = (el) => {
      const v = visible(el);
      if (!v) return false;
      v.setAttribute("data-toddle-backup-target", "1");
      return true;
    };

    const trySelector = (sel) => {
      try {
        return row.querySelector(sel);
      } catch {
        return null;
      }
    };

    /** 1 — description / post title (matches Toddle UI; user: "you need to click the description"). */
    const descriptionFirst = [
      '[data-test-id="journal-feed-postcard-title"]',
      '[data-testid="journal-feed-postcard-title"]',
      '[data-test-id="journal-feed-postcard-title"] span',
      '[data-testid="journal-feed-postcard-title"] span',
      '[data-test-id*="journal-feed-postcard-title" i]',
      '[data-testid*="journal-feed-postcard-title" i]',
      '[data-test-id*="postcard-title" i]',
      '[data-testid*="postcard-title" i]',
      'div[class*="SubjectJournalCard__cardBody" i]',
      'div[class*="SubjectJournalCard"][class*="cardBody" i]',
      '[class*="JournalCard"][class*="cardBody" i]',
    ];
    for (const sel of descriptionFirst) {
      const el = trySelector(sel);
      if (mark(el)) return { ok: true, target: `desc:${sel}` };
    }

    const anchors = Array.from(row.querySelectorAll("a"));
    const named = anchors.find((a) => {
      const t = (a.innerText || "").trim();
      const h = (a.getAttribute("href") || "").trim();
      return t.length > 1 && t.length < 600 && h && h !== "#" && !/^javascript:/i.test(h);
    });
    if (named && mark(named)) return { ok: true, target: "a-named" };

    for (const a of anchors) {
      const h = a.getAttribute("href") || "";
      if (h && h !== "#" && !/^javascript:/i.test(h)) {
        if (mark(a)) return { ok: true, target: "a-href" };
      }
    }

    const titleEl = row.querySelector(
      '[class*="title" i], [class*="Title" i], [class*="name" i], [class*="Name" i], [class*="heading" i], [class*="Heading" i], [class*="activity" i], h1, h2, h3, h4, h5, p[class*="bold" i]'
    );
    if (titleEl && mark(titleEl)) return { ok: true, target: "title" };

    const bold = row.querySelector("strong, b");
    if (bold && mark(bold)) return { ok: true, target: "bold" };

    if (mark(row)) return { ok: true, target: "row-fallback" };
    return { ok: false, target: "none" };
  }, index);

  if (!meta.ok) return meta;

  const targetLoc = page.locator("[data-toddle-backup-target='1']").first();
  try {
    await targetLoc.waitFor({ state: "attached", timeout: 5000 });
    await targetLoc.click({ timeout: 12000, force: true });
  } catch {
    const dispatched = await page.evaluate(() => {
      const el = document.querySelector("[data-toddle-backup-target='1']");
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const opts = { bubbles: true, cancelable: true, clientX: cx, clientY: cy, view: window };
      if (typeof PointerEvent !== "undefined") {
        el.dispatchEvent(
          new PointerEvent("pointerdown", {
            ...opts,
            pointerId: 1,
            pointerType: "mouse",
            isPrimary: true,
          })
        );
        el.dispatchEvent(
          new PointerEvent("pointerup", {
            ...opts,
            pointerId: 1,
            pointerType: "mouse",
            isPrimary: true,
          })
        );
      }
      for (const type of ["mousedown", "mouseup", "click"]) {
        el.dispatchEvent(new MouseEvent(type, opts));
      }
      return true;
    });
    if (!dispatched) {
      await page.evaluate(() => {
        document.querySelectorAll("[data-toddle-backup-target]").forEach((el) => {
          el.removeAttribute("data-toddle-backup-target");
        });
      });
      return { ok: false, target: meta.target };
    }
  } finally {
    await page.evaluate(() => {
      document.querySelectorAll("[data-toddle-backup-target]").forEach((el) => {
        el.removeAttribute("data-toddle-backup-target");
      });
    });
  }

  return { ok: true, target: meta.target };
}

async function clickFeedRowByIndex(page, index) {
  const r = await clickFeedRowPrimaryTarget(page, index);
  return r.ok;
}

/** Links to subpages from feed (bez samego studentFeed). */
async function collectPostLinksFromFeed(page) {
  return page.evaluate(() => {
    const origin = location.origin;
    const here = new URL(location.href).pathname;
    const seen = new Set();
    const out = [];
    const root = document.querySelector("main") || document.body;
    root.querySelectorAll("a[href]").forEach((a) => {
      let href = a.href || a.getAttribute("href");
      if (!href) return;
      if (href.startsWith("/")) href = origin + href;
      let path = "";
      let dedupeKey = "";
      try {
        const u = new URL(href);
        path = u.pathname;
        dedupeKey = path + u.search;
      } catch {
        return;
      }
      if (seen.has(dedupeKey)) return;
      if (path === here) return;
      if (/studentFeed\/?$/i.test(path)) return;
      if (!/toddleapp\.com/i.test(href)) return;
      if (/sign|login|logout|password|invite|settings|admin|help/i.test(path)) return;
      const depth = path.split("/").filter(Boolean).length;
      const looksLikePost =
        /post|activity|portfolio|event|journal|moment|timeline|reflection|unit|submission|evidence/i.test(
          path
        ) ||
        (/\/student-profile\/[^/]+\//i.test(path) && !/studentFeed$/i.test(path) && depth >= 4) ||
        (depth >= 6 && /\/platform\/\d+\//i.test(path)) ||
        (/\/platform\/\d+\/[^/]+\/\d{8,}\b/i.test(path) && !/studentFeed$/i.test(path)) ||
        (/\/platform\/\d+\/student-profile\/\d+\/[^/]+\/\d+/i.test(path) && !/studentFeed/i.test(path));
      if (!looksLikePost) return;
      seen.add(dedupeKey);
      out.push(href);
    });
    return out;
  });
}

async function savePostMediaAndManifest(
  context,
  cfg,
  idx,
  folderName,
  dir,
  mediaUrls,
  postUrlForManifest
) {
  let mediaIndex = 1;
  for (const mediaUrl of mediaUrls) {
    if (!looksLikeMediaUrl(mediaUrl)) continue;
    try {
      const { buf, ct } = await downloadMediaGet(context, mediaUrl);
      const hash = crypto.createHash("md5").update(buf).digest("hex");
      if (_globalFileHashes.has(hash)) {
        console.log(`  skipping duplicate (${(buf.length / 1024 / 1024).toFixed(1)} MB)`);
        continue;
      }
      _globalFileHashes.add(hash);
      /* Skip tiny files (icons, tracking pixels) and small SVGs (UI icons) */
      if (buf.length < 1024) {
        console.log(`  skipping small file (${buf.length} B)`);
        continue;
      }
      let ext = extFromContentType(ct, mediaUrl) || guessExtFromUrl(mediaUrl) || ".bin";
      let mainCt = (ct || "").split(";")[0].trim().toLowerCase();
      /* octet-stream / empty content-type: detect by magic bytes or URL extension */
      if (!mainCt || mainCt === "application/octet-stream" || mainCt === "binary/octet-stream") {
        const urlExt = guessExtFromUrl(mediaUrl);
        if (urlExt) ext = urlExt;
        if (/^\x89PNG/i.test(buf.toString("ascii", 0, 4))) mainCt = "image/png";
        else if (buf[0] === 0xff && buf[1] === 0xd8) mainCt = "image/jpeg";
        else if (buf.toString("ascii", 0, 4) === "GIF8") mainCt = "image/gif";
        else if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") mainCt = "image/webp";
        else if (buf.toString("ascii", 4, 8) === "ftyp") mainCt = "video/mp4";
        else if (buf.toString("ascii", 0, 4) === "\x1aE\xdf\xa3") mainCt = "video/webm";
        else if (buf.toString("ascii", 0, 5) === "%PDF-") mainCt = "application/pdf";
      }
      /* Skip SVG icons (UI) — real SVG content is rare and usually > 20KB */
      if ((ext === ".svg" || mainCt === "image/svg+xml") && buf.length < 20480) {
        console.log(`  skipping SVG icon (${buf.length} B)`);
        continue;
      }
      let prefix = "file";
      if (mainCt.startsWith("image/")) prefix = "photo";
      else if (mainCt.startsWith("video/")) prefix = "video";
      else if (mainCt.startsWith("audio/")) prefix = "audio";
      else if (mainCt === "application/pdf" || ext === ".pdf") prefix = "document";
      else if (/\.(doc|xls|ppt)/i.test(ext)) prefix = "document";
      if (ext === ".bin" && mainCt.startsWith("image/")) ext = "." + mainCt.split("/")[1].replace("jpeg", "jpg");
      if (ext === ".bin" && mainCt.startsWith("video/")) ext = "." + mainCt.split("/")[1];
      if (ext === ".bin" && mainCt === "application/pdf") ext = ".pdf";
      const fn = `${prefix}_${String(mediaIndex++).padStart(2, "0")}${ext}`;
      const dest = path.join(dir, fn);
      await fs.writeFile(dest, buf);
      const bytes = buf.length;
      await appendManifest(cfg.out, {
        postIndex: idx + 1,
        folder: folderName,
        file: fn,
        url: mediaUrl,
        contentType: ct,
        postUrl: postUrlForManifest,
        bytes,
        ok: true,
      });
      console.log(`  saved ${fn} (${bytes} B)`);
    } catch (e) {
      await appendManifest(cfg.out, {
        postIndex: idx + 1,
        folder: folderName,
        url: mediaUrl,
        ok: false,
        error: String(e.message),
      });
      console.warn(`  error: ${mediaUrl.slice(0, 72)}…`, e.message);
    }
  }
}

async function runFeedBackupFromLinks(page, context, cfg, links) {
  let from = cfg.fromIdx - 1;
  let to = cfg.toIdx != null ? cfg.toIdx - 1 : links.length - 1;
  from = Math.max(0, Math.min(from, links.length - 1));
  to = Math.max(from, Math.min(to, links.length - 1));

  const planned = to - from + 1;
  console.log(
    `[feed] (links) Range: entries ${cfg.fromIdx}–${cfg.toIdx != null ? cfg.toIdx : links.length} → ${planned} of ${links.length} links.`
  );
  if (cfg.toIdx != null && planned === 1 && cfg.fromIdx === cfg.toIdx) {
    console.warn(
      "[feed] Single entry (--from = --to). Full list: remove both or add `--all`."
    );
  }

  for (let idx = from; idx <= to; idx++) {
    const postUrl = links[idx];
    console.log(`\n--- Entry ${idx + 1} / ${links.length} (link) ---\n  ${postUrl}`);
    const detail = await context.newPage();
    try {
      await detail.goto(postUrl, { waitUntil: "domcontentloaded", timeout: 120000 });
      await detail.waitForLoadState("networkidle", { timeout: 45000 }).catch(() => {});
      await sleep(2000);
      const mediaUrls = await harvestAllMediaFromDetailPage(detail);
      const meta = await extractJournalDetailMeta(detail);
      let folderDate = meta.folderDate || extractDateFromText(meta.description);
      const description = meta.description;
      if (!folderDate) folderDate = extractDateFromText(description);
      const { folderName, full: dir } = await allocatePostFolder(cfg.out, folderDate, postUrl, idx);
      console.log(`  → ${folderName} | media files: ${mediaUrls.length}`);
      await savePostMediaAndManifest(context, cfg, idx, folderName, dir, mediaUrls, postUrl);
      await fs.writeFile(path.join(dir, "description.txt"), description, "utf8");
    } finally {
      await detail.close().catch(() => {});
    }
    await sleep(400);
  }
}

async function runFeedBackup(page, context, cfg) {
  const feedBaseUrl = cfg.url;
  console.log("Loading feed:", feedBaseUrl);
  console.log(
    "[feed] Default: ALL entries on the list. Restrict with explicit --to / --from (or `--all` to ignore a previous range)."
  );
  await ensureStudentFeedPage(page, feedBaseUrl);

  const initialRows = await waitForFeedRowsVisible(page, cfg);
  await ensureFeedFingerprintHelpers(page);

  await installFeedScrollTarget(page);
  await page.evaluate(() => {
    const el =
      window.__toddleFeedScrollTarget?.() || window.__toddleBestScrollable?.();
    if (el) el.scrollTop = 0;
  });
  await sleep(500);

  if (cfg.dumpDom) {
    const dumpPath = path.isAbsolute(cfg.dumpDom)
      ? cfg.dumpDom
      : path.join(process.cwd(), cfg.dumpDom);
    await dumpFeedDiagnostics(page, dumpPath);
  }

  if (initialRows === 0) {
    console.warn(
      "[feed] No rows found — trying <a> links. Run with --dump-dom ./debug to inspect DOM."
    );
    const links = await collectPostLinksFromFeed(page);
    console.log(`[feed] Links (Toddle filter): ${links.length}`);
    if (links.length > 0) {
      await runFeedBackupFromLinks(page, context, cfg, links);
      console.log(`\n[feed] Done. Output: ${cfg.out}`);
      return;
    }
    const probe = await probeFeedEntries(page);
    if (probe.total === 0 || probe.strategy === "none") {
      console.error("[feed] Nothing to process — run --dump-dom and inspect toddle-feed-debug.json.");
      return;
    }
    await runFeedBackupFallbackModal(page, context, cfg, probe);
    console.log(`\n[feed] Done (fallback modal). Output: ${cfg.out}`);
    return;
  }

  console.log(
    "[feed] Mode: process all visible cards in order; scroll down only when nothing left to do in the current view."
  );

  if (cfg.toIdx == null) {
    console.log(`[feed] Range: from entry ${cfg.fromIdx} to end of list.`);
  } else {
    console.log(`[feed] Range: entries ${cfg.fromIdx}–${cfg.toIdx}.`);
    if (cfg.fromIdx === cfg.toIdx) {
      console.warn(
        "[feed] Single entry — --from equals --to. Full feed: remove both or use `--all`."
      );
    }
  }

  const processed = new Set();
  let feedOrder = 0;
  let stopRange = false;
  let idleNoNewAfterScroll = 0;
  const maxRounds = 800;

  for (let round = 0; round < maxRounds; round++) {
    await closeDetailIfOpen(page);

    if (!/studentFeed/i.test(page.url())) {
      console.log("[feed] Navigating back to studentFeed.");
      await page.goto(feedBaseUrl, { waitUntil: "domcontentloaded", timeout: 120000 });
      await sleep(2000);
      await installFeedScrollTarget(page);
      await page.evaluate(() => {
        const el =
          window.__toddleFeedScrollTarget?.() || window.__toddleBestScrollable?.();
        if (el) el.scrollTop = 0;
      });
      await installFeedRowHelper(page);
      await ensureFeedFingerprintHelpers(page);
    }

    await installFeedScrollTarget(page);
    await installFeedRowHelper(page);
    await ensureFeedFingerprintHelpers(page);

    const snapshot = await page.evaluate(() => {
      const rows = window.__toddleGetFeedRows?.() || [];
      return rows
        .map((row, idx) => ({
          idx,
          fp: window.__toddleFingerprintRow(row),
        }))
        .filter((x) => x.fp);
    });

    let worked = 0;

    for (const { fp } of snapshot) {
      if (processed.has(fp)) continue;
      feedOrder += 1;
      if (feedOrder < cfg.fromIdx) {
        processed.add(fp);
        continue;
      }
      if (cfg.toIdx != null && feedOrder > cfg.toIdx) {
        stopRange = true;
        break;
      }

      const rowIdxLive = await resolveFeedRowIndexByFingerprint(page, fp);
      if (rowIdxLive < 0) {
        console.warn("[feed] Skipping — no row in DOM for this segment.");
        processed.add(fp);
        continue;
      }
      await sleep(200);
      console.log(
        `\n--- Entry #${feedOrder} (round ${round + 1}, DOM row=${rowIdxLive}, visible cards=${snapshot.length}) ---`
      );
      await backupOneFeedRow(page, context, cfg, rowIdxLive, feedOrder - 1);
      processed.add(fp);
      worked++;
      idleNoNewAfterScroll = 0;
    }

    if (stopRange) {
      console.log("[feed] Stop — reached --from / --to range.");
      break;
    }

    if (worked > 0) {
      continue;
    }

    await scrollFeedViewportForward(page, 2);
    await sleep(Math.min(2200, Math.max(650, cfg.pauseMs * 0.45)));

    const fpsAfter = await page.evaluate(() => {
      const rows = window.__toddleGetFeedRows?.() || [];
      return rows.map((row) => window.__toddleFingerprintRow(row)).filter(Boolean);
    });
    const anyNew = fpsAfter.some((fp) => !processed.has(fp));
    if (!anyNew) idleNoNewAfterScroll++;
    else idleNoNewAfterScroll = 0;

    if (idleNoNewAfterScroll >= 3) {
      console.log("[feed] End of feed — no new visible entries after scrolling.");
      break;
    }
  }

  console.log(`\n[feed] Done. Unique entries: ${processed.size}. Output: ${cfg.out}`);
}

/** When Toddle doesn't expose href (SPA) — modal on the same card. */
async function runFeedBackupFallbackModal(page, context, cfg, probe) {
  const { total, strategy } = probe;
  let from = cfg.fromIdx - 1;
  let to = cfg.toIdx != null ? cfg.toIdx - 1 : total - 1;
  from = Math.max(0, Math.min(from, total - 1));
  to = Math.max(from, Math.min(to, total - 1));

  for (let idx = from; idx <= to; idx++) {
    console.log(`\n--- Entry ${idx + 1} / ${total} (${strategy}) [fallback modal] ---`);
    await closeDetailIfOpen(page);

    const snap = await probeFeedEntries(page);
    const activeStrategy = snap.strategy !== "none" ? snap.strategy : strategy;
    if (idx >= snap.total) continue;

    const cardText = await extractDateNearEntry(page, idx, activeStrategy);
    let dateStr = extractDateFromText(cardText);

    const clicked = await clickFeedEntry(page, idx, activeStrategy);
    if (!clicked) continue;
    await sleep(1000);
    await page.locator('[role="dialog"], [aria-modal="true"]').first().waitFor({ state: "visible", timeout: 10000 }).catch(() => {});
    await sleep(1500);

    const meta = await extractJournalDetailMeta(page);
    const description = meta.description;
    dateStr = meta.folderDate || extractDateFromText(description) || dateStr;
    const mediaUrls = await harvestAllMediaFromDetailPage(page);

    const { folderName, full: dir } = await allocatePostFolder(
      cfg.out,
      dateStr,
      page.url(),
      idx
    );
    await savePostMediaAndManifest(context, cfg, idx, folderName, dir, mediaUrls, page.url());
    await fs.writeFile(path.join(dir, "description.txt"), description, "utf8");
    await closeDetailIfOpen(page);
    await sleep(500);
  }
}

async function runLegacyScrollBackup(page, context, cfg, seen, queue, processQueue, downloadOne) {
  console.log("Loading (legacy mode):", cfg.url);
  if (/studentFeed/i.test(cfg.url)) {
    await ensureStudentFeedPage(page, cfg.url);
  } else {
    await page.goto(cfg.url, { waitUntil: "domcontentloaded", timeout: 120000 });
    await sleep(3000);
  }

  await scrollFeedToEnd(page, cfg, {
    afterPause: async () => {
      await processQueue();
    },
  });

  const domUrls = await page.evaluate(() => {
    const out = new Set();
    const add = (u) => {
      if (u && typeof u === "string" && u.startsWith("http")) out.add(u);
    };
    document.querySelectorAll("img[src], video[src], source[src]").forEach((el) => {
      add(el.src || el.getAttribute("src"));
    });
    document.querySelectorAll("[style*='url']").forEach((el) => {
      const m = /url\(["']?([^"')]+)["']?\)/.exec(el.getAttribute("style") || "");
      if (m) add(m[1]);
    });
    return [...out];
  });

  for (const u of domUrls) {
    if (looksLikeMediaUrl(u)) queue.push(() => downloadOne(u, { source: "dom" }));
  }
  await processQueue();
}

async function main() {
  const cfg = parseArgs(process.argv);

  if (!cfg.loginOnly && !cfg.url) {
    console.error(
      "Usage:\n  npm run login\n  npm run backup -- [--url URL] [--out ./out]\n" +
        "  All entries are downloaded by default. Optional: --from N --to M, or --all (entire feed).\n"
    );
    process.exit(1);
  }

  await ensureDir(cfg.out);

  const storageStatePath = cfg.auth;
  let contextOpts = {
    headless: cfg.headless,
    viewport: { width: 1400, height: 1080 },
    userAgent:
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  };
  try {
    await fs.access(storageStatePath);
    contextOpts.storageState = storageStatePath;
  } catch {
    if (!cfg.loginOnly) {
      console.warn(
        `Missing ${storageStatePath} — run: HEADLESS=0 node toddle-backup.mjs --login-only`
      );
    }
  }

  const browser = await chromium.launch({
    headless: cfg.headless,
    args: ["--disable-blink-features=AutomationControlled"],
  });

  const context = await browser.newContext(contextOpts);
  const page = await context.newPage();

  const seen = new Set();
  const queue = [];

  const downloadOne = async (url, meta = {}) => {
    if (seen.has(url)) return;
    seen.add(url);
    try {
      const res = await context.request.get(url, { timeout: 120000 });
      if (!res.ok()) {
        await appendManifest(cfg.out, { url, ok: false, status: res.status(), ...meta });
        return;
      }
      const buf = await res.body();
      const ct = res.headers()["content-type"] || "";
      const hash = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 16);
      const ext = extFromContentType(ct, url) || ".bin";
      const base = `file_${hash}${ext}`;
      await fs.writeFile(path.join(cfg.out, base), buf);
      await appendManifest(cfg.out, {
        url,
        ok: true,
        file: base,
        contentType: ct,
        bytes: buf.length,
        ...meta,
      });
      console.log("saved", base);
    } catch (e) {
      await appendManifest(cfg.out, { url, ok: false, error: String(e.message), ...meta });
    }
  };

  page.on("response", async (response) => {
    const reqUrl = response.url();
    const ct = (response.headers()["content-type"] || "").toLowerCase();

    if (ct.includes("application/json") && /toddleapp\.com/i.test(reqUrl)) {
      try {
        const txt = await response.text();
        if (txt.length > 2_000_000) return;
        const urls = txt.match(/https?:\/\/[^"'\s\\]+/g) || [];
        for (const raw of urls) {
          const u = raw.replace(/\\u002f/gi, "/").replace(/\\\//g, "/");
          if (looksLikeMediaUrl(u)) {
            const isNonImageFile = /\.(mp4|webm|mov|m4v|mp3|wav|ogg|aac|flac|pdf|doc[x]?|xls[x]?|ppt[x]?|zip|rar|7z)(\?|#|$)/i.test(u);
            const isImage = /\.(jpe?g|png|gif|webp|svg|bmp)(\?|#|$)/i.test(u);
            if (isNonImageFile) {
              _networkMediaUrls.add(u);
            }
            if ((isNonImageFile || isImage) && !cfg.feedMode) {
              queue.push(() => downloadOne(u, { source: "json_api" }));
            }
          }
        }
      } catch (_) {}
      return;
    }

    if (!looksLikeMediaUrl(reqUrl)) return;
    const hdr = response.headers()["content-type"] || "";
    if (
      !MEDIA_CT.some((m) => hdr.toLowerCase().startsWith(m) || hdr.toLowerCase().includes(m)) &&
      !/\.(jpe?g|png|gif|webp|mp4|webm|mov|m4v|mp3|wav|ogg|pdf|doc[x]?|xls[x]?|ppt[x]?)(\?|$)/i.test(reqUrl)
    ) {
      return;
    }
    const isNonImage = /\.(mp4|webm|mov|m4v|mp3|wav|ogg|pdf|doc|xls|ppt|zip|rar)/i.test(reqUrl) ||
      /video\/|audio\/|application\/pdf|application\/msword|application\/vnd\./i.test(hdr);
    if (isNonImage) {
      _networkMediaUrls.add(reqUrl);
    }
    if (!cfg.feedMode) {
      queue.push(() => downloadOne(reqUrl, { source: "network" }));
    }
  });

  const processQueue = async () => {
    while (queue.length) {
      const task = queue.shift();
      await task();
    }
  };

  if (cfg.loginOnly) {
    const start = cfg.url || DEFAULT_FEED_URL;
    console.log("Opening this exact feed URL (not root Toddle):", start);
    console.log(
      "Log in via the browser. Once you see the student feed (or complete SSO), come back here and press Enter."
    );
    await page.goto(start, { waitUntil: "domcontentloaded", timeout: 120000 });
    await sleep(1500);
    await new Promise((resolve) => {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      rl.question("Press Enter when logged in and on the feed…\n", () => {
        rl.close();
        resolve();
      });
    });
    let samePath = false;
    try {
      samePath =
        new URL(page.url()).pathname.replace(/\/$/, "") ===
        new URL(start).pathname.replace(/\/$/, "");
    } catch {
      samePath = false;
    }
    if (samePath && (await waitForStudentFeedUiVisible(page, 8000))) {
      console.log("[login] Already on the feed — saving session without reloading.");
    } else {
      await ensureStudentFeedPage(page, start);
    }
    await context.storageState({ path: storageStatePath });
    console.log("Saved:", storageStatePath);
    await browser.close();
    return;
  }

  if (cfg.feedMode) {
    await runFeedBackup(page, context, cfg);
  } else {
    await runLegacyScrollBackup(page, context, cfg, seen, queue, processQueue, downloadOne);
    console.log(`Legacy: ${path.join(cfg.out, MANIFEST)}`);
  }

  await browser.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
