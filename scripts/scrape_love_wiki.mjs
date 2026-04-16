#!/usr/bin/env node

import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { execFileSync, spawn } from "node:child_process";

const options = parseArgs(process.argv.slice(2));
const db = JSON.parse(readFileSync(resolve(options.db), "utf8"));
const records = db.records.filter((record) => isWikiBacked(record));
const selected = options.limit > 0 ? records.slice(0, options.limit) : records;

mkdirSync(resolve(options.cacheDir), { recursive: true });
mkdirSync(resolve(options.outDir), { recursive: true });
mkdirSync(resolve(options.pagesDir), { recursive: true });

const docs = [];
const failures = [];

console.error(`Scraping ${selected.length} LÖVE wiki pages from ${options.apiUrl}`);

for (let i = 0; i < selected.length; i += options.concurrency) {
  const batch = selected.slice(i, i + options.concurrency);
  const results = options.concurrency <= 1
    ? []
    : await Promise.all(batch.map(scrapeSafely));

  if (options.concurrency <= 1) {
    for (const record of batch) {
      const result = await scrapeSafely(record);
      results.push(result);
      const done = i + results.length;
      if (result?.fetched && options.sleepMs > 0 && done < selected.length) {
        await sleep(options.sleepMs);
      }
    }
  }

  for (const result of results) {
    if (result) docs.push(result);
  }

  if (options.concurrency > 1 && results.some((result) => result?.fetched) && options.sleepMs > 0 && i + options.concurrency < selected.length) {
    await sleep(options.sleepMs);
  }

  console.error(`Scraped ${Math.min(i + options.concurrency, selected.length)}/${selected.length}`);
}

const output = {
  source: "love2d.org/wiki MediaWiki API",
  api_url: options.apiUrl,
  fetch_mode: options.fetchMode,
  generated_at: new Date().toISOString(),
  source_db_version: db.version,
  counts: {
    requested: selected.length,
    scraped: docs.length,
    failed: failures.length,
  },
  failures,
};

const manifestPath = join(resolve(options.outDir), "scrape-manifest.json");
writeFileSync(manifestPath, JSON.stringify(output, null, 2) + "\n");

console.error(`Saved ${docs.length} HTML pages in ${resolve(options.pagesDir)}`);
console.error(`Manifest: ${manifestPath}`);
if (failures.length) {
  console.error(`Failures: ${failures.length}`);
}

async function scrapeRecord(record) {
  const page = record.fullname || record.name;
  const pagePath = join(resolve(options.pagesDir), `${safeFileName(page)}.html`);
  const metaPath = join(resolve(options.pagesDir), `${safeFileName(page)}.json`);
  let payload;
  let loadedFromDisk = false;

  if (!options.noCache && existsSync(pagePath)) {
    const html = readFileSync(pagePath, "utf8");
    const metadata = existsSync(metaPath) ? JSON.parse(readFileSync(metaPath, "utf8")) : {};
    payload = payloadFromStoredHtml(page, html, metadata);
    loadedFromDisk = true;
  } else {
    payload = await fetchPage(page);
    writeStoredPage(page, payload, pagePath, metaPath);
  }

  if (payload.error) {
    throw new Error(`${payload.error.code}: ${payload.error.info}`);
  }

  const parsed = payload.parse;
  if (!parsed) {
    throw new Error("missing parse payload");
  }

  return {
    id: record.id,
    name: record.fullname || record.name,
    kind: record.kind,
    module: record.module || (record.kind === "module" ? record.fullname : undefined),
    wiki_title: parsed.title,
    wiki_pageid: parsed.pageid,
    wiki_revid: parsed.revid,
    wiki_url: `https://love2d.org/wiki/${encodeURIComponent(parsed.title).replace(/%20/g, "_")}`,
    fetched: !loadedFromDisk,
  };
}

function payloadFromStoredHtml(page, html, metadata) {
  return {
    parse: {
      title: metadata.wiki_title || metadata.title || extractHtmlTitle(html) || page,
      pageid: metadata.wiki_pageid,
      revid: metadata.wiki_revid || extractRevisionId(html),
      text: { "*": html },
    },
  };
}

function writeStoredPage(page, payload, pagePath, metaPath) {
  const parsed = payload.parse;
  const html = parsed?.text?.["*"] || "";
  writeFileSync(pagePath, html);
  writeFileSync(metaPath, JSON.stringify({
    name: page,
    wiki_title: parsed?.title,
    wiki_pageid: parsed?.pageid,
    wiki_revid: parsed?.revid,
    fetched_at: new Date().toISOString(),
    fetch_mode: options.fetchMode,
    source_url: options.fetchMode === "api"
      ? options.apiUrl
      : `https://love2d.org/wiki/${encodeURIComponent(page).replace(/%20/g, "_")}`,
  }, null, 2) + "\n");
}

async function scrapeSafely(record) {
  try {
    return await scrapeRecord(record);
  } catch (error) {
    console.error(`Failed ${record.fullname}: ${String(error?.message || error)}`);
    failures.push({
      name: record.fullname,
      id: record.id,
      error: String(error?.message || error),
    });
    return null;
  }
}

async function fetchPage(page) {
  if (options.fetchMode === "browser") {
    return fetchPageBrowser(page);
  }

  if (options.fetchMode === "html") {
    return fetchPageHtml(page);
  }

  const url = new URL(options.apiUrl);
  url.searchParams.set("action", "parse");
  url.searchParams.set("format", "json");
  url.searchParams.set("formatversion", "2");
  url.searchParams.set("redirects", "1");
  url.searchParams.set("prop", "text|revid|categories|sections");
  url.searchParams.set("page", page);

  for (let attempt = 1; attempt <= options.retries + 1; attempt += 1) {
    const response = await fetch(url, {
      headers: {
        "User-Agent": options.userAgent,
        "Accept": "application/json,text/javascript,*/*;q=0.1",
        "Accept-Language": "en-US,en;q=0.9",
        "Referer": `https://love2d.org/wiki/${encodeURIComponent(page).replace(/%20/g, "_")}`,
      },
    });

    if (response.ok) {
      return response.json();
    }

    const retryAfterHeader = response.headers.get("retry-after");
    const retryAfter = retryAfterHeader && /^\d+$/.test(retryAfterHeader.trim())
      ? Number(retryAfterHeader)
      : NaN;
    const shouldRetry = response.status === 403 || response.status === 429 || response.status >= 500;

    if (!shouldRetry || attempt > options.retries) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`);
    }

    const waitMs = Number.isFinite(retryAfter)
      ? retryAfter * 1000
      : Math.min(options.maxBackoffMs, options.backoffMs * 2 ** (attempt - 1));

    console.error(`HTTP ${response.status} for ${page}; retrying in ${waitMs}ms (${attempt}/${options.retries})`);
    await sleep(waitMs);
  }

  throw new Error("unreachable retry state");
}

async function fetchPageBrowser(page) {
  const url = `https://love2d.org/wiki/${encodeURIComponent(page).replace(/%20/g, "_")}`;
  const baseArgs = [
    "--max-output",
    String(options.browserMaxOutput),
    "--allowed-domains",
    "love2d.org",
  ];
  if (options.browserAutoConnect) {
    baseArgs.push("--auto-connect");
  } else {
    baseArgs.push("--cdp", String(options.browserDebugPort));
  }
  if (options.browserUserAgent) {
    baseArgs.push("--user-agent", options.browserUserAgent);
  }

  for (let attempt = 1; attempt <= options.retries + 1; attempt += 1) {
    try {
      if (!options.browserAutoConnect) {
        await ensureChromeForBrowserMode();
      }
      runAgentBrowser([...baseArgs, "open", url]);
      waitForBrowserVerification(baseArgs, page);
      const currentUrl = runAgentBrowser([...baseArgs, "get", "url"]);
      const title = runAgentBrowser([...baseArgs, "get", "title"]).replace(/\s+-\s+LOVE\s*$/i, "").trim() || page;
      let html = "";
      try {
        html = runAgentBrowser([...baseArgs, "get", "html", "#mw-content-text"]);
      } catch {
        html = runAgentBrowser([...baseArgs, "get", "html", "body"]);
      }

      if (!html || /403 Forbidden|Access Denied|Performing security verification/i.test(html)) {
        throw new Error(`browser page returned forbidden content (${title}, ${currentUrl})`);
      }
      if (!/#mw-content-text|mw-content-ltr|mw-parser-output|Function|Synopsis/i.test(html)) {
        throw new Error(`browser page did not look like a wiki article (${title}, ${currentUrl})`);
      }

      return {
        parse: {
          title,
          pageid: undefined,
          revid: extractRevisionId(html),
          text: { "*": html },
        },
      };
    } catch (error) {
      if (/Failed to connect via CDP|No running Chrome instance with remote debugging found|remote browser is accessible|ECONNREFUSED|WebSocket|Chrome did not open CDP port/i.test(error.message)) {
        if (options.browserAutoConnect && options.chromeAppleScriptFallback) {
          console.error("CDP is unavailable for your running Chrome; falling back to Chrome AppleScript control.");
          return await fetchPageChromeAppleScript(page);
        }

        throw new Error(
          options.browserAutoConnect
            ? "Could not control your running Chrome because it is not available over CDP. Quit Chrome, relaunch it with remote debugging enabled, then rerun the scraper. Example: open -na 'Google Chrome' --args --remote-debugging-port=9222"
            : `Could not launch or connect to scraper Chrome on CDP port ${options.browserDebugPort}. Close existing scraper Chrome windows and rerun, or pass --browser-debug-port with a free port.`
        );
      }

      if (attempt > options.retries) {
        throw error;
      }

      const waitMs = Math.min(options.maxBackoffMs, options.backoffMs * 2 ** (attempt - 1));
      console.error(`Browser fetch failed for ${page}; retrying in ${waitMs}ms (${attempt}/${options.retries}): ${error.message}`);
      await sleep(waitMs);
    }
  }

  throw new Error("unreachable browser retry state");
}

async function fetchPageChromeAppleScript(page) {
  const url = `https://love2d.org/wiki/${encodeURIComponent(page).replace(/%20/g, "_")}`;

  openChromeUrlWithAppleScript(url);
  await waitForChromeAppleScriptPage(page);

  const html = chromeExecuteJavaScript("document.documentElement.outerHTML");
  const title = chromeExecuteJavaScript("document.title").replace(/\s+-\s+LOVE\s*$/i, "").trim() || page;

  if (!html || /403 Forbidden|Access Denied|Performing security verification/i.test(html)) {
    throw new Error(`Chrome AppleScript returned forbidden or verification HTML for ${page}`);
  }
  if (!/#mw-content-text|mw-content-ltr|mw-parser-output|Function|Synopsis/i.test(html)) {
    throw new Error(`Chrome AppleScript page did not look like a wiki article (${title})`);
  }

  return {
    parse: {
      title,
      pageid: undefined,
      revid: extractRevisionId(html),
      text: { "*": extractContentHtml(html) || html },
    },
  };
}

function openChromeUrlWithAppleScript(url) {
  runAppleScript(`
tell application "Google Chrome"
  activate
  if (count of windows) = 0 then
    make new window
  end if
  set URL of active tab of front window to ${appleScriptString(url)}
end tell
`);
}

async function waitForChromeAppleScriptPage(page) {
  const deadline = Date.now() + options.browserChallengeTimeoutMs;
  let prompted = false;
  let lastTitle = "";

  while (Date.now() < deadline) {
    await sleep(options.browserWaitMs);

    const title = chromeExecuteJavaScript("document.title");
    const body = chromeExecuteJavaScript("document.body ? document.body.innerText : ''");
    const readyState = chromeExecuteJavaScript("document.readyState");
    lastTitle = title;

    if (/Incompatible browser extension or network configuration|blocked the security verification process|required by love2d\.org|challenges\.cloudflare\.com/i.test(body)) {
      throw new Error("Cloudflare security verification is blocked in this Chrome session/network context.");
    }

    if (/Performing security verification|verify you are not a bot|malicious bots/i.test(`${title}\n${body}`)) {
      if (!prompted) {
        console.error("Security verification is open in Chrome. Complete it once; scraping will continue automatically.");
        prompted = true;
      } else {
        console.error(`Still waiting for security verification on ${page}...`);
      }
      continue;
    }

    if (readyState === "complete" && /LOVE|LÖVE|Function|Synopsis|From LOVE|love\./i.test(`${title}\n${body}`)) {
      return;
    }
  }

  throw new Error(`Chrome AppleScript page did not become ready for ${page}; last title: ${lastTitle}`);
}

function chromeExecuteJavaScript(source) {
  return runAppleScript(`
tell application "Google Chrome"
  if (count of windows) = 0 then return ""
  tell active tab of front window
    return execute javascript ${appleScriptString(source)}
  end tell
end tell
`);
}

function runAppleScript(source) {
  return execFileSync("osascript", ["-e", source], {
    encoding: "utf8",
    maxBuffer: options.browserMaxOutput,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function appleScriptString(value) {
  return `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

async function ensureChromeForBrowserMode() {
  if (await isChromeDebugPortReady()) {
    return;
  }

  mkdirSync(resolve(options.browserProfile), { recursive: true });

  const chromeArgs = [
    `--remote-debugging-port=${options.browserDebugPort}`,
    `--user-data-dir=${resolve(options.browserProfile)}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-crash-reporter",
    "--disable-crashpad",
    "about:blank",
  ];

  if (options.browserExecutable) {
    console.error(`Launching Chrome: ${options.browserExecutable} ${chromeArgs.join(" ")}`);
    const child = spawn(options.browserExecutable, chromeArgs, {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
  } else {
    console.error(`Launching Chrome via macOS open on CDP port ${options.browserDebugPort}`);
    const child = spawn("open", ["-na", "Google Chrome", "--args", ...chromeArgs], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
  }

  const deadline = Date.now() + options.browserLaunchTimeoutMs;
  while (Date.now() < deadline) {
    if (await isChromeDebugPortReady()) {
      return;
    }
    await sleep(500);
  }

  throw new Error(`Chrome did not open CDP port ${options.browserDebugPort}. Launch attempted with profile ${resolve(options.browserProfile)}. Make sure Chrome is not already running with a conflicting profile/port, or pass --browser-debug-port with a free port.`);
}

async function isChromeDebugPortReady() {
  try {
    const response = await fetch(`http://127.0.0.1:${options.browserDebugPort}/json/version`);
    return response.ok;
  } catch {
    return false;
  }
}

function waitForBrowserVerification(baseArgs, page) {
  const deadline = Date.now() + options.browserChallengeTimeoutMs;
  let lastTitle = "";
  let prompted = false;

  while (Date.now() < deadline) {
    runAgentBrowser([...baseArgs, "wait", String(options.browserWaitMs)]);
    const title = runAgentBrowser([...baseArgs, "get", "title"]);
    const body = runAgentBrowser([...baseArgs, "get", "text", "body"]);
    lastTitle = title;

    if (/Incompatible browser extension or network configuration|blocked the security verification process|required by love2d\.org|challenges\.cloudflare\.com/i.test(body)) {
      throw new Error(
        "Cloudflare security verification is blocked in this browser/network context. " +
        "The scraper cannot complete verification automatically; use an existing wiki HTML dump or run from a browser/network where challenges.cloudflare.com is allowed."
      );
    }

    if (!/Performing security verification|verify you are not a bot|malicious bots/i.test(`${title}\n${body}`)) {
      return;
    }

    if (!prompted) {
      console.error("Security verification is open in Chrome. Complete it once; scraping will continue automatically.");
      prompted = true;
    } else {
      console.error(`Still waiting for security verification on ${page}...`);
    }
  }

  throw new Error(`security verification did not clear for ${page}; last title: ${lastTitle}`);
}

function runAgentBrowser(args) {
  return execFileSync(options.browserCommand, args, {
    encoding: "utf8",
    maxBuffer: options.browserMaxOutput,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

async function fetchPageHtml(page) {
  const url = `https://love2d.org/wiki/${encodeURIComponent(page).replace(/%20/g, "_")}`;

  for (let attempt = 1; attempt <= options.retries + 1; attempt += 1) {
    const response = await fetch(url, {
      headers: {
        "User-Agent": options.userAgent,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
      },
    });

    if (response.ok) {
      const html = await response.text();
      const title = extractHtmlTitle(html) || page;
      const revid = extractRevisionId(html);
      return {
        parse: {
          title,
          pageid: undefined,
          revid,
          text: { "*": extractContentHtml(html) || html },
        },
      };
    }

    const retryAfterHeader = response.headers.get("retry-after");
    const retryAfter = retryAfterHeader && /^\d+$/.test(retryAfterHeader.trim())
      ? Number(retryAfterHeader)
      : NaN;
    const shouldRetry = response.status === 403 || response.status === 429 || response.status >= 500;

    if (!shouldRetry || attempt > options.retries) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`);
    }

    const waitMs = Number.isFinite(retryAfter)
      ? retryAfter * 1000
      : Math.min(options.maxBackoffMs, options.backoffMs * 2 ** (attempt - 1));

    console.error(`HTTP ${response.status} for ${page}; retrying in ${waitMs}ms (${attempt}/${options.retries})`);
    await sleep(waitMs);
  }

  throw new Error("unreachable retry state");
}

function isWikiBacked(record) {
  return ["module", "function", "method", "callback", "type", "enum"].includes(record.kind) && (record.fullname || record.name);
}

function extractVersionMetadata(html) {
  const added = valuesForAttribute(html, "data-love-version-added")
    .concat(valuesForAttribute(html, "data-newin").map(cleanWikiVersionLink));
  const removed = valuesForAttribute(html, "data-love-version-removed")
    .concat(valuesNearImageAlt(html, "Removed in"));
  const deprecated = valuesForAttribute(html, "data-love-version-deprecated")
    .concat(valuesNearImageAlt(html, "Deprecated in"));

  return {
    introduced_from: minVersion(added),
    deprecated_from: minVersion(deprecated),
    removed_from: minVersion(removed),
    notes: extractVersionNotes(html),
  };
}

function valuesForAttribute(html, attribute) {
  const values = [];
  const pattern = new RegExp(`${attribute}=["']([^"']+)["']`, "gi");
  let match;
  while ((match = pattern.exec(html))) {
    const value = decodeEntities(match[1]).trim();
    const version = normalizeVersion(value);
    if (version) values.push(version);
  }
  return values;
}

function valuesNearImageAlt(html, altText) {
  const values = [];
  const pattern = new RegExp(`<img[^>]+alt=["']${escapeRegExp(altText)}["'][\\s\\S]{0,300}?title=["']([^"']+)["']`, "gi");
  let match;
  while ((match = pattern.exec(html))) {
    const version = normalizeVersion(match[1]);
    if (version) values.push(version);
  }
  return values;
}

function extractVersionNotes(html) {
  const notes = [];
  const pattern = /data-love-version-note=["']1["'][^>]*>([\s\S]*?)<\/(?:div|td|table)>/gi;
  let match;
  while ((match = pattern.exec(html))) {
    const note = htmlToText(match[1]).trim();
    if (note) notes.push(note);
  }
  return Array.from(new Set(notes));
}

function cleanWikiVersionLink(value) {
  return normalizeVersion(value.replace(/\[\[/g, "").replace(/\]\]/g, ""));
}

function normalizeVersion(value) {
  const text = decodeEntities(String(value));
  const match = text.match(/(?:L[ÖO]VE\s*)?(\d+\.\d+(?:\.\d+)?)/i);
  if (!match) return undefined;
  return match[1];
}

function minVersion(values) {
  const clean = values.filter(Boolean);
  if (!clean.length) return undefined;
  return clean.sort(compareVersions)[0];
}

function compareVersions(a, b) {
  const aa = String(a).split(".").map(Number);
  const bb = String(b).split(".").map(Number);
  const len = Math.max(aa.length, bb.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (aa[i] || 0) - (bb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function extractSections(html) {
  const sections = [];
  const pattern = /<h([2-4])[^>]*>[\s\S]*?<span[^>]*class=["'][^"']*mw-headline[^"']*["'][^>]*id=["']([^"']+)["'][^>]*>([\s\S]*?)<\/span>[\s\S]*?<\/h\1>/gi;
  let match;
  while ((match = pattern.exec(html))) {
    sections.push({
      level: Number(match[1]),
      id: decodeEntities(match[2]),
      title: htmlToText(match[3]).trim(),
    });
  }
  return sections;
}

function extractHtmlTitle(html) {
  const heading = String(html).match(/<h1[^>]*id=["']firstHeading["'][^>]*>([\s\S]*?)<\/h1>/i);
  if (heading) return htmlToText(heading[1]).trim();
  const title = String(html).match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!title) return undefined;
  return htmlToText(title[1]).replace(/\s+-\s+LOVE\s*$/i, "").trim();
}

function extractRevisionId(html) {
  const match = String(html).match(/"wgRevisionId"\s*:\s*(\d+)/);
  return match ? Number(match[1]) : undefined;
}

function extractContentHtml(html) {
  const match = String(html).match(/<div[^>]+id=["']mw-content-text["'][^>]*>([\s\S]*?)<\/div>\s*<div[^>]+class=["']printfooter/i);
  return match ? match[1] : undefined;
}

function extractExamples(html) {
  const examples = [];
  const blocks = html.match(/<pre[^>]*>[\s\S]*?<\/pre>/gi) || [];
  for (const block of blocks) {
    const text = htmlToText(block).trim();
    if (text && looksLikeLua(text)) {
      examples.push(text);
    }
  }
  return examples;
}

function looksLikeLua(text) {
  return /\blove\.|function\b|local\b|=\s*love\b|:\w+\(/.test(text);
}

function htmlToText(html) {
  return decodeEntities(String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h[1-6]|li|dd|dt|tr|table|pre)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim());
}

function firstParagraph(text) {
  return String(text).split(/\n{2,}/).map((part) => part.trim()).find(Boolean) || "";
}

function decodeEntities(value) {
  return String(value)
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCharCode(parseInt(code, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#039;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&nbsp;/g, " ");
}

function safeFileName(value) {
  return String(value).replace(/[^a-z0-9_.:-]+/gi, "_");
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseArgs(args) {
  const parsed = {
    db: "dist/love-api-db.json",
    apiUrl: "https://love2d.org/w/api.php",
    fetchMode: "browser",
    outDir: "data/wiki-scrape",
    cacheDir: "data/wiki-scrape/cache",
    pagesDir: "data/wiki-pages",
    concurrency: 1,
    sleepMs: 1500,
    retries: 5,
    backoffMs: 15000,
    maxBackoffMs: 300000,
    userAgent: "Mozilla/5.0 (compatible; love-docs-wiki-scraper/1.0; +https://love2d.org/wiki)",
    browserCommand: "agent-browser",
    browserAutoConnect: false,
    chromeAppleScriptFallback: true,
    browserProfile: "data/chrome-profile",
    browserExecutable: "",
    browserDebugPort: 9222,
    browserLaunchTimeoutMs: 15000,
    browserUserAgent: "",
    browserWaitMs: 1500,
    browserChallengeTimeoutMs: 120000,
    browserMaxOutput: 5000000,
    limit: 0,
    noCache: false,
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--db") parsed.db = args[++i];
    else if (arg === "--api-url") parsed.apiUrl = args[++i];
    else if (arg === "--fetch-mode") parsed.fetchMode = args[++i];
    else if (arg === "--out-dir") parsed.outDir = args[++i];
    else if (arg === "--cache-dir") parsed.cacheDir = args[++i];
    else if (arg === "--pages-dir") parsed.pagesDir = args[++i];
    else if (arg === "--concurrency") parsed.concurrency = Number(args[++i]);
    else if (arg === "--sleep-ms" || arg === "--delay-ms") parsed.sleepMs = Number(args[++i]);
    else if (arg === "--retries") parsed.retries = Number(args[++i]);
    else if (arg === "--backoff-ms") parsed.backoffMs = Number(args[++i]);
    else if (arg === "--max-backoff-ms") parsed.maxBackoffMs = Number(args[++i]);
    else if (arg === "--user-agent") parsed.userAgent = args[++i];
    else if (arg === "--browser-command") parsed.browserCommand = args[++i];
    else if (arg === "--browser-auto-connect") parsed.browserAutoConnect = parseBoolean(args[++i] ?? "true");
    else if (arg === "--chrome-applescript-fallback") parsed.chromeAppleScriptFallback = parseBoolean(args[++i] ?? "true");
    else if (arg === "--browser-profile") parsed.browserProfile = args[++i];
    else if (arg === "--browser-executable") parsed.browserExecutable = args[++i];
    else if (arg === "--browser-debug-port") parsed.browserDebugPort = Number(args[++i]);
    else if (arg === "--browser-launch-timeout-ms") parsed.browserLaunchTimeoutMs = Number(args[++i]);
    else if (arg === "--browser-user-agent") parsed.browserUserAgent = args[++i];
    else if (arg === "--browser-wait-ms") parsed.browserWaitMs = Number(args[++i]);
    else if (arg === "--browser-challenge-timeout-ms") parsed.browserChallengeTimeoutMs = Number(args[++i]);
    else if (arg === "--browser-max-output") parsed.browserMaxOutput = Number(args[++i]);
    else if (arg === "--limit") parsed.limit = Number(args[++i]);
    else if (arg === "--no-cache") parsed.noCache = true;
    else if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return parsed;
}

function parseBoolean(value) {
  return !["0", "false", "no", "off"].includes(String(value).toLowerCase());
}

function printHelp() {
  console.log(`Usage: node scripts/scrape_love_wiki.mjs [options]

Scrapes fresh LÖVE wiki pages for API records in dist/love-api-db.json.

Options:
  --db <path>             API DB to use for page names. Default: dist/love-api-db.json
  --api-url <url>         MediaWiki API endpoint. Default: https://love2d.org/w/api.php
  --fetch-mode <api|html|browser>
                          Fetch through api.php, normal HTML, or Chrome. Default: browser
  --out-dir <path>        Output directory. Default: data/wiki-scrape
  --pages-dir <path>      Directory for saved full HTML pages. Default: data/wiki-pages
  --cache-dir <path>      Deprecated alias kept for old scripts.
  --limit <n>             Scrape only the first n records for testing.
  --concurrency <n>       Concurrent requests. Default: 1
  --sleep-ms <n>          Friendly sleep between pages/batches. Default: 1500
  --delay-ms <n>          Alias for --sleep-ms.
  --retries <n>           Retries for 403/429/5xx responses. Default: 5
  --backoff-ms <n>        Initial retry backoff. Default: 15000
  --max-backoff-ms <n>    Maximum retry backoff. Default: 300000
  --user-agent <value>    Override User-Agent header.
  --browser-command <cmd> Browser CLI command. Default: agent-browser
  --browser-auto-connect <true|false>
                          Connect to your running Chrome when possible. Default: false
  --chrome-applescript-fallback <true|false>
                          With --browser-auto-connect, use macOS Chrome AppleScript if CDP is unavailable. Default: true
  --browser-profile <path>
                          Use a persistent Chrome profile path. Default: data/chrome-profile
  --browser-executable <path>
                          Chrome executable path. Default: open Google Chrome app
  --browser-debug-port <n>
                          Chrome DevTools port. Default: 9222
  --browser-launch-timeout-ms <n>
                          Time to wait for Chrome CDP startup. Default: 15000
  --browser-user-agent <value>
                          Optional browser-mode User-Agent override. Default: Chrome default
  --browser-wait-ms <n>   Browser wait after navigation. Default: 1500
  --browser-challenge-timeout-ms <n>
                          Time to wait for security verification. Default: 120000
  --browser-max-output <n>
                          Max browser output bytes. Default: 5000000
  --no-cache              Ignore existing saved HTML pages.

Outputs:
  data/wiki-pages/*.html
  data/wiki-pages/*.json
`);
}
