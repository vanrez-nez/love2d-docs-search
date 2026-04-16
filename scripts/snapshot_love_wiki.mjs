#!/usr/bin/env node

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

const options = parseArgs(process.argv.slice(2));
const rootDir = resolve(options.outDir);
const pagesDir = join(rootDir, "pages");
const assetsDir = join(rootDir, "assets");
const manifestPath = join(rootDir, "manifest.jsonl");
const failuresPath = join(rootDir, "failures.jsonl");

mkdirSync(pagesDir, { recursive: true });
mkdirSync(assetsDir, { recursive: true });

const seenPages = new Set();
const queuedPages = [];
const savedPages = new Map();
const assetMap = new Map();
let fetchedSinceLastSleep = false;
let cachedPages = 0;

enqueuePage(new URL(options.url || options.startUrl));

while (queuedPages.length > 0 && savedPages.size < options.maxPages) {
  const pageUrl = queuedPages.shift();
  const normalized = normalizePageUrl(pageUrl);
  if (!normalized || seenPages.has(normalized)) continue;
  seenPages.add(normalized);

  const pageFile = pageFileName(normalized);
  const pagePath = join(pagesDir, pageFile);
  const metaPath = pageMetaPath(normalized);

  try {
    let html;
    let fetched = false;
    let cached = false;
    let discoveredPages = [];
    let assetUrls = [];

    if (!options.noCache && existsSync(pagePath) && existsSync(metaPath)) {
      const metadata = readPageSidecar(metaPath);
      discoveredPages = metadata.discovered_page_links || [];
      assetUrls = metadata.discovered_asset_urls || [];
      cached = true;
    } else {
      if (fetchedSinceLastSleep && options.sleepMs > 0) {
        await sleep(options.sleepMs);
      }
      html = await fetchPageHtml(normalized);
      fetched = true;
      fetchedSinceLastSleep = true;
      discoveredPages = discoverPageLinks(html, normalized);
      assetUrls = discoverAssets(html, normalized);
      writePageSidecar(metaPath, {
        url: normalized,
        file: `pages/${pageFile}`,
        discovered_page_links: discoveredPages,
        discovered_asset_urls: assetUrls,
        saved_at: new Date().toISOString(),
      });
    }

    for (const link of discoveredPages) enqueuePage(link);

    if (!cached) {
      for (const assetUrl of assetUrls) {
        await saveAsset(assetUrl);
      }
    }

    if (fetched) {
      const rewritten = rewriteHtml(html, normalized);
      writeFileSync(pagePath, rewritten);
    }
    savedPages.set(normalized, pageFile);
    if (cached) {
      cachedPages += 1;
      if (cachedPages === 1 || cachedPages % 100 === 0) {
        console.error(`Checked cached pages: ${cachedPages} (${savedPages.size}/${options.maxPages})`);
      }
    } else {
      appendJsonLine(manifestPath, {
        type: "page",
        url: normalized,
        file: `pages/${pageFile}`,
        fetched,
        saved_at: new Date().toISOString(),
      });
      console.error(`Saved page ${savedPages.size}/${options.maxPages}: ${normalized}`);
    }
  } catch (error) {
    appendJsonLine(failuresPath, {
      type: "page",
      url: normalized,
      error: String(error?.message || error),
      failed_at: new Date().toISOString(),
    });
    console.error(`Failed page ${normalized}: ${error?.message || error}`);
  }
}

console.error(`Snapshot complete: ${savedPages.size} pages saved in ${rootDir}`);

function enqueuePage(url) {
  const normalized = normalizePageUrl(url.href || url);
  if (normalized && !seenPages.has(normalized) && !queuedPages.includes(normalized)) {
    queuedPages.push(normalized);
  }
}

async function fetchPageHtml(url) {
  if (options.fetchMode === "browser") {
    return fetchPageWithChrome(url);
  }
  const response = await fetch(url, {
    headers: {
      "User-Agent": options.userAgent,
      "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
    },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
  return response.text();
}

function fetchPageWithChrome(url) {
  let beforeUrl = "";
  try {
    beforeUrl = chromeJs("window.location.href");
  } catch {
    beforeUrl = "";
  }
  openChromeUrl(url);
  waitForChromeReady(url, beforeUrl);
  return chromeJs("document.documentElement.outerHTML");
}

function openChromeUrl(url) {
  runAppleScript(`
tell application "Google Chrome"
  activate
  if (count of windows) = 0 then make new window
  set URL of active tab of front window to ${appleScriptString(url)}
end tell
`);
}

function waitForChromeReady(url, beforeUrl = "") {
  const deadline = Date.now() + options.challengeTimeoutMs;
  let prompted = false;
  let lastState = {};
  while (Date.now() < deadline) {
    const currentUrl = chromeJs("window.location.href");
    const title = chromeJs("document.title");
    const body = chromeJs("document.body ? document.body.innerText : ''");
    const ready = chromeJs("document.readyState");
    lastState = {
      targetUrl: url,
      currentUrl,
      title,
      readyState: ready,
      bodySample: body.replace(/\s+/g, " ").slice(0, 300),
    };

    const reachedTarget = samePageUrl(currentUrl, url);
    const acceptedRedirect =
      beforeUrl &&
      !samePageUrl(currentUrl, beforeUrl) &&
      isAcceptableWikiNavigation(currentUrl, url);

    if (!reachedTarget && !acceptedRedirect) {
      sleepSync(options.pollMs);
      continue;
    }

    if (/Incompatible browser extension or network configuration|blocked the security verification process|required by love2d\.org|challenges\.cloudflare\.com/i.test(body)) {
      throw new Error("Cloudflare verification is blocked in this Chrome session/network context.");
    }

    if (/Performing security verification|verify you are not a bot|malicious bots/i.test(`${title}\n${body}`)) {
      if (!prompted) {
        console.error("Security verification is open in Chrome. Complete it once; snapshotting will continue automatically.");
        prompted = true;
      }
      sleepSync(options.pollMs);
      continue;
    }

    if (body.trim().length > 100 && /LOVE|LÖVE|View source|History|All Versions|Function|Synopsis|love\./i.test(`${title}\n${body}`)) {
      return;
    }
    sleepSync(options.pollMs);
  }
  throw new Error(`Timed out waiting for Chrome page: ${url}; last_state=${JSON.stringify(lastState)}`);
}

function samePageUrl(actual, expected) {
  try {
    const a = new URL(actual);
    const e = new URL(expected);
    a.hash = "";
    e.hash = "";
    return a.href === e.href;
  } catch {
    return false;
  }
}

function isAcceptableWikiNavigation(actual, expected) {
  try {
    const a = new URL(actual);
    const e = new URL(expected);
    if (a.origin !== e.origin) return false;
    if (!a.pathname.startsWith("/wiki/")) return false;
    return normalizePageUrl(a.href) !== undefined;
  } catch {
    return false;
  }
}

function chromeJs(source) {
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
    maxBuffer: options.maxOutput,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

async function saveAsset(url) {
  const normalized = normalizeAssetUrl(url.href || url);
  if (!normalized || assetMap.has(normalized)) return;

  const file = assetFileName(normalized);
  const path = join(assetsDir, file);
  assetMap.set(normalized, `assets/${file}`);

  if (!options.noCache && existsSync(path)) return;

  try {
    const response = await fetch(normalized, {
      headers: { "User-Agent": options.userAgent },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
    mkdirSync(dirname(path), { recursive: true });
    const bytes = new Uint8Array(await response.arrayBuffer());
    writeFileSync(path, bytes);
    appendJsonLine(manifestPath, {
      type: "asset",
      url: normalized,
      file: `assets/${file}`,
      saved_at: new Date().toISOString(),
    });
  } catch (error) {
    appendJsonLine(failuresPath, {
      type: "asset",
      url: normalized,
      error: String(error?.message || error),
      failed_at: new Date().toISOString(),
    });
  }
}

function discoverPageLinks(html, baseUrl) {
  const out = [];
  for (const raw of attrValues(html, "a", "href")) {
    const url = resolveUrl(raw, baseUrl);
    const normalized = url && normalizePageUrl(url);
    if (normalized) out.push(normalized);
  }
  return out;
}

function discoverAssets(html, baseUrl) {
  const out = [];
  for (const [tag, attr] of [["img", "src"], ["script", "src"], ["link", "href"]]) {
    for (const raw of attrValues(html, tag, attr)) {
      const url = resolveUrl(raw, baseUrl);
      if (url && normalizeAssetUrl(url)) out.push(url);
    }
  }
  return out;
}

function rewriteHtml(html, pageUrl) {
  return html
    .replace(/\s(href|src)=["']([^"']+)["']/gi, (match, attr, raw) => {
      const absolute = resolveUrl(raw, pageUrl);
      if (!absolute) return match;
      const page = normalizePageUrl(absolute);
      if (page) return ` ${attr}="../pages/${pageFileName(page)}"`;
      const asset = normalizeAssetUrl(absolute);
      if (asset) return ` ${attr}="../${assetMap.get(asset) || `assets/${assetFileName(asset)}`}"`;
      return match;
    });
}

function attrValues(html, tag, attr) {
  const values = [];
  const pattern = new RegExp(`<${tag}\\b[^>]*\\s${attr}=["']([^"']+)["'][^>]*>`, "gi");
  let match;
  while ((match = pattern.exec(html))) values.push(decodeEntities(match[1]));
  return values;
}

function normalizePageUrl(value) {
  const url = toUrl(value);
  if (!url) return undefined;
  if (url.origin !== options.origin) return undefined;
  if (!url.pathname.startsWith("/wiki/")) return undefined;
  if (url.search) return undefined;
  if (/\.(png|jpe?g|gif|webp|svg|css|js|ico|pdf|zip|gz|tar|love)$/i.test(url.pathname)) return undefined;
  const title = decodeURIComponent(url.pathname.slice("/wiki/".length));
  if (!title || title.includes(":") && /^(Talk|User|File|Category|Special|Template|Help|MediaWiki):/i.test(title)) return undefined;
  if (isNonEnglishWikiTitle(title)) return undefined;
  url.hash = "";
  return url.href;
}

function isNonEnglishWikiTitle(title) {
  const normalized = title.replace(/_/g, " ");
  return /\((Dansk|Deutsch|Espa[ñn]ol|Fran[çc]ais|Indonesia|Italiano|Lietuviškai|Magyar|Nederlands|Polski|Portugu[eê]s|Română|Slovenský|Suomi|Svenska|Türkçe|Česky|Ελληνικά|Български|Русский|Српски|Українська|עברית|ไทย|日本語|正體中文|简体中文|Tiếng Việt|한국어)\)$/iu.test(normalized)
    || /_(Dansk|Deutsch|Espa_ol|Fran_ais|Indonesia|Italiano|Lietuvi_kai|Magyar|Nederlands|Polski|Portugu_s|Rom_n_|Slovensk_|Suomi|Svenska|T_rk_e|_esky|Ti_ng_Vi_t)$/i.test(title);
}

function normalizeAssetUrl(value) {
  const url = toUrl(value);
  if (!url) return undefined;
  if (url.origin !== options.origin) return undefined;
  if (url.pathname.startsWith("/wiki/") && !/\.(png|jpe?g|gif|webp|svg|css|js|ico)$/i.test(url.pathname)) return undefined;
  url.hash = "";
  return url.href;
}

function resolveUrl(value, baseUrl) {
  if (!value || value.startsWith("#") || value.startsWith("javascript:") || value.startsWith("mailto:")) return undefined;
  try {
    return new URL(value, baseUrl).href;
  } catch {
    return undefined;
  }
}

function toUrl(value) {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

function pageFileName(url) {
  const parsed = new URL(url);
  const title = decodeURIComponent(parsed.pathname.slice("/wiki/".length)) || "index";
  return `${safeFileName(title)}.html`;
}

function pageMetaPath(url) {
  return join(pagesDir, pageFileName(url).replace(/\.html$/i, ".json"));
}

function readPageSidecar(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function writePageSidecar(path, metadata) {
  writeFileSync(path, `${JSON.stringify(metadata, null, 2)}\n`);
}

function assetFileName(url) {
  const parsed = new URL(url);
  const ext = extname(parsed.pathname);
  const base = safeFileName(decodeURIComponent(parsed.pathname.replace(/^\/+/, "")));
  return ext ? base : `${base}.asset`;
}

function safeFileName(value) {
  return String(value).replace(/[^a-z0-9_.:-]+/gi, "_");
}

function appendJsonLine(path, value) {
  writeFileSync(path, `${JSON.stringify(value)}\n`, { flag: "a" });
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
    .replace(/&amp;/g, "&");
}

function appleScriptString(value) {
  return `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function parseArgs(args) {
  const parsed = {
    startUrl: "https://love2d.org/wiki/Main_Page",
    url: "",
    origin: "https://love2d.org",
    outDir: "wiki-snapshot",
    fetchMode: "browser",
    maxPages: 1000,
    sleepMs: 500,
    pollMs: 100,
    challengeTimeoutMs: 1000,
    maxOutput: 10000000,
    noCache: false,
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X) AppleWebKit/537.36 Chrome Safari/537.36",
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--start-url") parsed.startUrl = args[++i];
    else if (arg === "--url") parsed.url = args[++i];
    else if (arg === "--out-dir") parsed.outDir = args[++i];
    else if (arg === "--fetch-mode") parsed.fetchMode = args[++i];
    else if (arg === "--max-pages") parsed.maxPages = Number(args[++i]);
    else if (arg === "--sleep-ms") parsed.sleepMs = Number(args[++i]);
    else if (arg === "--poll-ms") parsed.pollMs = Number(args[++i]);
    else if (arg === "--challenge-timeout-ms") parsed.challengeTimeoutMs = Number(args[++i]);
    else if (arg === "--no-cache") parsed.noCache = true;
    else if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  parsed.origin = new URL(parsed.startUrl).origin;
  return parsed;
}

function printHelp() {
  console.log(`Usage: node scripts/snapshot_love_wiki.mjs [options]

Creates a browsable local snapshot of love2d.org/wiki.

Options:
  --start-url <url>       Start page. Default: https://love2d.org/wiki/Main_Page
  --url <url>             Single URL to snapshot/debug instead of the start page.
  --out-dir <path>        Snapshot output. Default: wiki-snapshot
  --fetch-mode <browser|http>
                          Fetch via Chrome AppleScript or raw HTTP. Default: browser
  --max-pages <n>         Maximum wiki pages to save. Default: 1000
  --sleep-ms <n>          Sleep after actual page fetches. Default: 500
  --challenge-timeout-ms <n>
                          Time to wait for browser verification/page readiness. Default: 1000
  --poll-ms <n>           Browser readiness polling interval. Default: 100
  --no-cache              Refetch pages even if already saved.
`);
}
