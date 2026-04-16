#!/usr/bin/env node

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const options = parseArgs(process.argv.slice(2));
const snapshotDir = resolve(options.snapshot);
const outPath = resolve(options.out);
const jsonlPath = resolve(options.jsonl);
const reportPath = resolve(options.report);

if (!existsSync(snapshotDir)) {
  console.error(`Snapshot directory not found: ${snapshotDir}`);
  process.exit(1);
}

const pages = readdirSync(snapshotDir)
  .filter((file) => file.endsWith(".html"))
  .sort()
  .map((file) => parsePage(join(snapshotDir, file)))
  .filter(Boolean);

const records = [];
const skipped = [];
const warnings = [];

for (const page of pages) {
  const record = pageToRecord(page);
  if (!record) {
    skipped.push({ title: page.title, file: page.file, categories: page.categories });
    continue;
  }
  records.push(record);
  for (const alias of aliasRecords(record, page)) {
    records.push(alias);
    for (const child of childRecords(alias)) {
      records.push(child);
    }
  }
  for (const child of childRecords(record)) {
    records.push(child);
  }
}

dedupeRecords(records, warnings);
records.sort((a, b) => {
  if (a.kind === b.kind) return (a.fullname || a.id).localeCompare(b.fullname || b.id);
  return a.kind.localeCompare(b.kind);
});

const by_id = Object.create(null);
const by_fullname = Object.create(null);
const inverted_index = Object.create(null);
for (let i = 0; i < records.length; i += 1) {
  const record = records[i];
  record.search_text = buildSearchText(record);
  by_id[record.id] = i;
  if (record.fullname) by_fullname[record.fullname] = i;
  const seen = new Set();
  for (const token of tokenize(record.search_text)) {
    if (token.length < 2 || seen.has(token)) continue;
    seen.add(token);
    inverted_index[token] ??= [];
    inverted_index[token].push(record.id);
  }
}

const counts = {};
for (const record of records) {
  counts.records = (counts.records || 0) + 1;
  counts[`${record.kind}s`] = (counts[`${record.kind}s`] || 0) + 1;
}

const db = {
  source: "love2d.org/wiki snapshot",
  source_path: snapshotDir,
  version: inferLatestVersion(pages),
  generated_by: "scripts/build_love_wiki_api_db.mjs",
  generated_at: new Date().toISOString(),
  counts,
  records,
  by_id,
  by_fullname,
  inverted_index,
};

const report = {
  source_path: snapshotDir,
  generated_at: db.generated_at,
  pages_scanned: pages.length,
  records_emitted: records.length,
  counts,
  skipped_pages: skipped,
  warnings,
  parse_warnings: records
    .filter((record) => record.parse_warnings?.length)
    .map((record) => ({ fullname: record.fullname, id: record.id, warnings: record.parse_warnings })),
};

mkdirSync(dirname(outPath), { recursive: true });
mkdirSync(dirname(jsonlPath), { recursive: true });
mkdirSync(dirname(reportPath), { recursive: true });
writeFileSync(outPath, `${JSON.stringify(db)}\n`);
writeFileSync(jsonlPath, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);

console.error(`Wrote ${records.length} wiki-derived records`);
console.error(`JSON: ${outPath}`);
console.error(`JSONL: ${jsonlPath}`);
console.error(`Report: ${reportPath}`);

function parseArgs(args) {
  const out = {
    snapshot: "wiki-snapshot/pages",
    out: "tmp/love-wiki-api-db.json",
    jsonl: "tmp/love-wiki-api-records.jsonl",
    report: "tmp/love-wiki-api-report.json",
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--snapshot") out.snapshot = args[++i];
    else if (arg === "--out") out.out = args[++i];
    else if (arg === "--jsonl") out.jsonl = args[++i];
    else if (arg === "--report") out.report = args[++i];
    else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/build_love_wiki_api_db.mjs [--snapshot wiki-snapshot/pages] [--out tmp/love-wiki-api-db.json] [--jsonl tmp/love-wiki-api-records.jsonl] [--report tmp/love-wiki-api-report.json]");
      process.exit(0);
    }
  }
  return out;
}

function parsePage(htmlPath) {
  const html = readFileSync(htmlPath, "utf8");
  const sidecarPath = htmlPath.replace(/\.html$/, ".json");
  const sidecar = existsSync(sidecarPath) ? JSON.parse(readFileSync(sidecarPath, "utf8")) : {};
  const title =
    attrMatch(html, /"wgTitle"\s*:\s*"((?:\\"|[^"])*)"/) ||
    textContent(firstMatch(html, /<h1\b[^>]*>([\s\S]*?)<\/h1>/i)) ||
    basename(htmlPath, ".html");
  const revision = attrMatch(html, /"wgRevisionId"\s*:\s*(\d+)/) || attrMatch(html, /oldid=(\d+)/);
  const categories = [...html.matchAll(/\/wiki\/Category:([^"#?]+)[^"]*"[^>]*>([^<]+)<\/a>/g)]
    .map((match) => decodeHtml(match[2]).trim());
  for (const match of html.matchAll(/"wgCategories"\s*:\s*\[([^\]]*)\]/g)) {
    for (const category of match[1].matchAll(/"((?:\\"|[^"])*)"/g)) {
      categories.push(decodeHtml(category[1].replace(/\\"/g, '"')).trim());
    }
  }
  const content = firstMatch(html, /<div id="mw-content-text"[\s\S]*?<div class="mw-parser-output">([\s\S]*?)<div class="printfooter">/i)
    || firstMatch(html, /<div id="mw-content-text"[\s\S]*?<div class="mw-parser-output">([\s\S]*?)<\/div>\s*<\/div>\s*<div class="printfooter">/i)
    || "";
  return {
    html,
    content,
    title: normalizeWikiTitle(title),
    aliases: pageAliases(html, sidecar, title),
    file: htmlPath,
    wiki_file: relativeish(htmlPath),
    wiki_url: sidecar.url || `https://love2d.org/wiki/${encodeURIComponent(title).replace(/%20/g, "_")}`,
    wiki_title: normalizeWikiTitle(title),
    wiki_revid: revision ? Number(revision) : undefined,
    categories,
  };
}

function pageAliases(html, sidecar, title) {
  const aliases = new Set();
  const redirectedFrom = attrMatch(html, /"wgRedirectedFrom"\s*:\s*"((?:\\"|[^"])*)"/);
  if (redirectedFrom) aliases.add(normalizeWikiTitle(redirectedFrom));
  if (sidecar.url) {
    try {
      const requested = decodeURIComponent(new URL(sidecar.url).pathname.split("/").pop() || "").replace(/_/g, " ");
      if (requested) aliases.add(normalizeWikiTitle(requested));
    } catch {}
  }
  aliases.delete(normalizeWikiTitle(title));
  return [...aliases];
}

function pageToRecord(page) {
  const kind = classifyPage(page);
  if (!kind) return null;

  const fullname = canonicalFullname(page.title);
  const record = cleanRecord({
    id: idFor(fullname),
    kind,
    name: shortName(fullname, kind),
    fullname,
    module: moduleFor(fullname, kind),
    parent_type: parentTypeFor(fullname, kind),
    description: leadingDescription(page.content),
    wiki_url: page.wiki_url,
    wiki_title: page.wiki_title,
    wiki_revid: page.wiki_revid,
    wiki_file: page.wiki_file,
  });
  record.parse_warnings = [];
  record.summary = firstSentence(record.description);
  Object.assign(record, extractLeadingVersions(page.content));

  if (["function", "callback", "method"].includes(kind)) {
    const variants = extractVariants(page.content, fullname);
    record.variants = variants;
    record.signatures = variants.map((variant) => variant.signature).filter(Boolean);
    if (!variants.length) record.parse_warnings.push("No function variants extracted.");
  } else if (kind === "enum") {
    const constants = extractConstants(page.content, fullname);
    record.constants = constants.map((constant) => constant.name);
    record._constant_records = constants;
    if (!constants.length) record.parse_warnings.push("No enum constants extracted.");
  } else if (kind === "type" || kind === "module") {
    Object.assign(record, extractLinkedLists(page.content, kind));
  }

  const examples = extractExamples(page.content);
  if (examples.length) record.examples = examples;
  const notes = extractSectionParagraphs(page.content, "Notes");
  if (notes.length) record.notes = notes;
  const seeAlso = extractSeeAlso(page.content);
  if (seeAlso.length) record.see_also = seeAlso;

  return cleanRecord(record);
}

function classifyPage(page) {
  const cats = new Set(page.categories);
  if (cats.has("Modules")) return "module";
  if (cats.has("Enums")) return "enum";
  if (cats.has("Types")) return "type";
  if (cats.has("Callbacks")) return "callback";
  if (cats.has("Functions")) {
    if (/^[A-Z_()]+[^.]*:/.test(page.title) || /^_[^:]+_:/.test(page.title)) return "method";
    if (/^love\.[a-z]+$/.test(page.title)) return "module";
    return page.title.includes(":") ? "method" : "function";
  }
  if (/^love\.[a-z]+$/.test(page.title) && /<h2[^>]*>[\s\S]*?(Functions|Types|Enums)/i.test(page.content)) return "module";
  return null;
}

function extractVariants(content, fullname) {
  const sections = topLevelSections(content).filter((section) => /^Function/.test(section.title));
  return sections.map((section, index) => {
    const synopsisBlock = sectionAfterH3(section.html, "Synopsis");
    const signatureText = textContent(firstMatch(synopsisBlock, /<pre[^>]*>([\s\S]*?)<\/pre>/i) || "");
    const variant = {
      id: `${idFor(fullname)}_v${index + 1}`,
      signature: normalizeWhitespace(signatureText),
      arguments: extractValues(section.html, "Arguments"),
      returns: extractValues(section.html, "Returns"),
    };
    Object.assign(variant, extractPageVersions(section.html));
    if (/Returns[\s\S]*?<p>\s*Nothing\.\s*<\/p>/i.test(section.html)) variant.returns = [];
    return cleanRecord(variant);
  }).filter((variant) => variant.signature);
}

function extractValues(html, heading) {
  const block = sectionAfterH3(html, heading);
  if (!block) return [];
  const pairs = [...block.matchAll(/<dt>([\s\S]*?)<\/dt>\s*<dd>([\s\S]*?)<\/dd>/gi)];
  return pairs.map((pair) => {
    const raw = textContent(pair[1]);
    const parsed = parseValueDecl(raw);
    return cleanRecord({
      name: parsed.name,
      type: parsed.type,
      default: parsed.default,
      description: normalizeWhitespace(textContent(pair[2])),
      ...extractPageVersions(pair[0]),
    });
  });
}

function parseValueDecl(raw) {
  const text = normalizeWhitespace(raw.replace(/^code\s+/i, ""));
  const defaultMatch = text.match(/\(([^()]*)\)\s*$/);
  const defaultValue = defaultMatch ? defaultMatch[1] : undefined;
  const withoutDefault = defaultMatch ? text.slice(0, defaultMatch.index).trim() : text;
  const parts = withoutDefault.split(/\s+/);
  if (parts.length === 1) return { type: parts[0], name: parts[0], default: defaultValue };
  return {
    type: parts.slice(0, -1).join(" "),
    name: parts.at(-1),
    default: defaultValue,
  };
}

function extractConstants(content, enumName) {
  const out = [];
  const blocks = versionBlocks(content);
  const plainPairs = [...content.matchAll(/<dl>([\s\S]*?)<\/dl>/gi)];
  for (const block of blocks) {
    for (const constant of constantsFromHtml(block.html, enumName)) {
      Object.assign(constant, block.versions);
      out.push(constant);
    }
  }
  for (const pair of plainPairs) {
    for (const constant of constantsFromHtml(pair[0], enumName)) {
      if (!out.some((item) => item.fullname === constant.fullname)) out.push(constant);
    }
  }
  for (const constant of tableConstantsFromHtml(content, enumName)) {
    if (!out.some((item) => item.fullname === constant.fullname)) out.push(constant);
  }
  return out;
}

function constantsFromHtml(html, enumName) {
  return [...html.matchAll(/<dt>([\s\S]*?)<\/dt>\s*<dd>([\s\S]*?)<\/dd>/gi)].map((match) => {
    const name = normalizeWhitespace(textContent(match[1]));
    const fullname = `${enumName}.${name}`;
    return cleanRecord({
      id: idForConstant(enumName, name),
      kind: "constant",
      name,
      fullname,
      enum: enumName,
      description: normalizeWhitespace(textContent(match[2])),
      summary: firstSentence(textContent(match[2])),
    });
  });
}

function tableConstantsFromHtml(html, enumName) {
  const constants = [];
  for (const row of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    if (/colspan=/i.test(row[1])) continue;
    const cells = [...row[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((match) => normalizeWhitespace(textContent(match[1])));
    if (cells.length < 2) continue;
    const name = cells[0];
    if (!name || /^key string$/i.test(name) || /^description$/i.test(name) || /^note/i.test(name)) continue;
    const description = [cells[1], cells.slice(2).filter(Boolean).join(" ")].filter(Boolean).join(" ");
    const fullname = `${enumName}.${name}`;
    constants.push(cleanRecord({
      id: idForConstant(enumName, name),
      kind: "constant",
      name,
      fullname,
      enum: enumName,
      description,
      summary: firstSentence(description),
    }));
  }
  return constants;
}

function extractLinkedLists(content, kind) {
  const lists = { constructors: [], supertypes: [], subtypes: [], constants: [] };
  if (kind === "module") {
    lists.functions = [];
    lists.types = [];
    lists.enums = [];
  }
  for (const section of topLevelSections(content)) {
    const rows = [...section.html.matchAll(/<tr\b[\s\S]*?<\/tr>/gi)].map((match) => match[0]);
    const links = rows.length
      ? rows.map(firstApiLink).filter(Boolean)
      : [...section.html.matchAll(/<a\b[^>]*title="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)]
        .map((match) => canonicalFullname(decodeHtml(match[1]).replace(/ \(page does not exist\)$/, "")))
        .filter(isLikelyApiName);
    const unique = [...new Set(links)];
    if (/Constructors/i.test(section.title)) lists.constructors = unique;
    else if (/Supertypes/i.test(section.title)) lists.supertypes = unique;
    else if (/Subtypes/i.test(section.title)) lists.subtypes = unique;
    else if (/Functions/i.test(section.title) && kind === "module") lists.functions = unique;
    else if (/Types/i.test(section.title) && kind === "module") lists.types = unique;
    else if (/Enums/i.test(section.title) && kind === "module") lists.enums = unique;
  }
  return cleanRecord(lists);
}

function firstApiLink(html) {
  for (const match of html.matchAll(/<a\b[^>]*title="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
    const value = canonicalFullname(decodeHtml(match[1]).replace(/ \(page does not exist\)$/, ""));
    if (isLikelyApiName(value)) return value;
  }
  return undefined;
}

function childRecords(record) {
  const out = [];
  for (const constant of record._constant_records || []) {
    out.push(cleanRecord({
      ...constant,
      wiki_url: record.wiki_url,
      wiki_title: record.wiki_title,
      wiki_revid: record.wiki_revid,
      wiki_file: record.wiki_file,
    }));
  }
  delete record._constant_records;
  return out;
}

function aliasRecords(record, page) {
  return (page.aliases || [])
    .filter((alias) => isLikelyApiName(canonicalFullname(alias)) || record.kind === "enum")
    .map((alias) => {
      const fullname = canonicalFullname(alias);
      const cloned = structuredClone(record);
      cloned.id = idFor(fullname);
      cloned.name = shortName(fullname, cloned.kind);
      cloned.fullname = fullname;
      cloned.module = moduleFor(fullname, cloned.kind);
      cloned.parent_type = parentTypeFor(fullname, cloned.kind);
      cloned.wiki_redirect_to = record.fullname;
      if (cloned.signatures) {
        cloned.signatures = cloned.signatures.map((signature) => signature.replaceAll(record.fullname, fullname));
      }
      if (cloned.variants) {
        cloned.variants = cloned.variants.map((variant, index) => ({
          ...variant,
          id: `${idFor(fullname)}_v${index + 1}`,
          signature: variant.signature?.replaceAll(record.fullname, fullname),
        }));
      }
      if (cloned._constant_records) {
        cloned._constant_records = cloned._constant_records.map((constant) => ({
          ...constant,
          id: idForConstant(fullname, constant.name),
          fullname: `${fullname}.${constant.name}`,
          enum: fullname,
          wiki_redirect_to: `${record.fullname}.${constant.name}`,
        }));
      }
      return cleanRecord(cloned);
    });
}

function extractExamples(content) {
  const section = topLevelSections(content).find((item) => /^Examples$/i.test(item.title));
  if (!section) return [];
  const chunks = section.html.split(/<h3\b[^>]*>[\s\S]*?<span[^>]*class="mw-headline"[^>]*id="[^"]*"[^>]*>([\s\S]*?)<\/span>[\s\S]*?<\/h3>/i);
  const examples = [];
  for (let i = 1; i < chunks.length; i += 2) {
    const title = normalizeWhitespace(textContent(chunks[i]));
    const body = chunks[i + 1] || "";
    const codeBlocks = [...body.matchAll(/<pre[^>]*>([\s\S]*?)<\/pre>/gi)].map((match) => textContent(match[1]).trim()).filter(Boolean);
    const description = paragraphsBeforeFirstPre(body).join("\n\n");
    for (const code of codeBlocks) {
      examples.push(cleanRecord({ title, description, code, language: "lua" }));
    }
  }
  if (!examples.length) {
    const codeBlocks = [...section.html.matchAll(/<pre[^>]*>([\s\S]*?)<\/pre>/gi)].map((match) => textContent(match[1]).trim()).filter(Boolean);
    for (const code of codeBlocks) examples.push({ title: "Example", code, language: "lua" });
  }
  return examples;
}

function paragraphsBeforeFirstPre(html) {
  const before = html.split(/<pre\b/i)[0];
  return [...before.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
    .map((match) => normalizeWhitespace(textContent(match[1])))
    .filter(Boolean);
}

function extractSectionParagraphs(content, title) {
  const section = topLevelSections(content).find((item) => item.title.toLowerCase() === title.toLowerCase());
  if (!section) return [];
  return [...section.html.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
    .map((match) => normalizeWhitespace(textContent(match[1])))
    .filter(Boolean);
}

function extractSeeAlso(content) {
  const section = topLevelSections(content).find((item) => /^See Also$/i.test(item.title));
  if (!section) return [];
  return [...section.html.matchAll(/<a\b[^>]*title="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)]
    .map((match) => canonicalFullname(decodeHtml(match[1]).replace(/ \(page does not exist\)$/, "")))
    .filter(isLikelyApiName);
}

function leadingDescription(content) {
  const leading = content
    .split(/<div id="toc"|<h2\b|<div\b[^>]*data-love-filterable=/i)[0]
    .replace(/<table[\s\S]*?<\/table>/gi, "");
  const paragraphs = [...leading.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
    .map((match) => normalizeWhitespace(textContent(match[1])))
    .map(cleanExtractedText)
    .filter(Boolean);
  return paragraphs.join("\n\n");
}

function topLevelSections(content) {
  const matches = [...content.matchAll(/<h2\b[^>]*>[\s\S]*?<span[^>]*class="mw-headline"[^>]*id="[^"]*"[^>]*>([\s\S]*?)<\/span>[\s\S]*?<\/h2>/gi)];
  const sections = [];
  for (let i = 0; i < matches.length; i += 1) {
    const start = matches[i].index + matches[i][0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index : content.length;
    sections.push({
      title: normalizeWhitespace(textContent(matches[i][1])),
      html: content.slice(start, end),
    });
  }
  return sections;
}

function sectionAfterH3(html, title) {
  const re = new RegExp(`<h3\\b[^>]*>[\\s\\S]*?${escapeRegex(title)}[\\s\\S]*?<\\/h3>`, "i");
  const match = re.exec(html);
  if (!match) return "";
  const start = match.index + match[0].length;
  const rest = html.slice(start);
  const end = rest.search(/<h[23]\b/i);
  return end === -1 ? rest : rest.slice(0, end);
}

function extractPageVersions(html) {
  const out = {};
  const added = attrVersion(html, "data-newin") || attrVersion(html, "data-love-version-added");
  const deprecated = attrVersion(html, "data-deprecatedin") || attrVersion(html, "data-love-version-deprecated");
  const removed = attrVersion(html, "data-oldin") || attrVersion(html, "data-love-version-removed");
  if (added) out.introduced_from = added;
  if (deprecated) out.deprecated_from = deprecated;
  if (removed) out.removed_from = removed;
  return out;
}

function extractLeadingVersions(content) {
  const leading = content.split(/<div id="toc"|<h2\b/i)[0] || "";
  return extractPageVersions(leading);
}

function versionBlocks(content) {
  const out = [];
  for (const match of content.matchAll(/<div\b([^>]*)data-love-filterable="(?:1|true)"([^>]*)>([\s\S]*?)<\/div>/gi)) {
    out.push({
      html: match[3],
      versions: extractPageVersions(`${match[1]} ${match[2]}`),
    });
  }
  return out;
}

function attrVersion(html, name) {
  const escaped = escapeRegex(name);
  const direct = new RegExp(`${escaped}="([^"]+)"`, "i").exec(html)?.[1];
  if (!direct) return undefined;
  const link = direct.match(/\[\[([^\]]+)\]\]/);
  return (link ? link[1] : direct).trim();
}

function dedupeRecords(records, warnings) {
  const seen = new Map();
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const key = records[i].id;
    if (!seen.has(key)) {
      seen.set(key, records[i]);
      continue;
    }
    const existing = seen.get(key);
    warnings.push(`Duplicate record id ${key}; kept first richer record.`);
    mergeMissing(existing, records[i]);
    records.splice(i, 1);
  }
}

function mergeMissing(target, source) {
  for (const [key, value] of Object.entries(source)) {
    if (target[key] === undefined || target[key] === "" || (Array.isArray(target[key]) && target[key].length === 0)) {
      target[key] = value;
    }
  }
}

function buildSearchText(record) {
  const parts = [
    record.id,
    record.kind,
    record.name,
    record.fullname,
    record.module,
    record.parent_type,
    record.parent_function,
    record.description,
    record.summary,
    ...(record.signatures || []),
    ...(record.constants || []),
    ...(record.constructors || []),
    ...(record.supertypes || []),
    ...(record.subtypes || []),
    ...(record.see_also || []),
    ...(record.notes || []),
    ...(record.examples || []).flatMap((example) => [example.title, example.description, example.code]),
  ];
  return parts.filter(Boolean).join("\n").toLowerCase();
}

function inferLatestVersion(pages) {
  const versions = pages.map((page) => page.title).filter((title) => /^\d+(?:\.\d+)+$/.test(title));
  return versions.sort(compareVersions).at(-1) || undefined;
}

function compareVersions(a, b) {
  const aa = a.split(".").map(Number);
  const bb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(aa.length, bb.length); i += 1) {
    const diff = (aa[i] || 0) - (bb[i] || 0);
    if (diff) return diff;
  }
  return 0;
}

function canonicalFullname(title) {
  return normalizeWikiTitle(title)
    .replace(/^\(([^)]+)\):/, "$1:")
    .replace(/^_([^_]+)_:/, "$1:");
}

function normalizeWikiTitle(title) {
  return decodeHtml(String(title || "")).replace(/_/g, " ").trim().replace(/\s+/g, " ");
}

function shortName(fullname, kind) {
  if (kind === "module") return fullname.split(".").at(-1);
  if (fullname.includes(":")) return fullname.split(":").at(-1);
  if (fullname.includes(".")) return fullname.split(".").at(-1);
  return fullname;
}

function moduleFor(fullname, kind) {
  if (kind === "module") return undefined;
  if (fullname.startsWith("love.")) {
    const parts = fullname.split(".");
    return parts.length >= 2 ? `${parts[0]}.${parts[1]}` : undefined;
  }
  return undefined;
}

function parentTypeFor(fullname, kind) {
  if (kind !== "method" || !fullname.includes(":")) return undefined;
  return fullname.split(":")[0];
}

function idFor(fullname) {
  return String(fullname)
    .replace(/^\(([^)]+)\):/, "$1:")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
}

function idForConstant(enumName, name) {
  const encodedName = [...String(name)].map((char) => {
    if (/^[A-Za-z0-9]$/.test(char)) return char.toLowerCase();
    return `u${char.codePointAt(0).toString(16)}`;
  }).join("_");
  return `${idFor(enumName)}_${encodedName || "empty"}`;
}

function isLikelyApiName(value) {
  return /^(love(\.[a-zA-Z0-9_]+)*|[A-Z_][A-Za-z0-9_]*(?::[A-Za-z_][A-Za-z0-9_]*)?|[a-z_]+)$/.test(value) && !/^Category:/.test(value);
}

function textContent(html) {
  return decodeHtml(String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, ""));
}

function normalizeWhitespace(text) {
  return decodeHtml(String(text || "")).replace(/\s+/g, " ").trim();
}

function cleanExtractedText(text) {
  return normalizeWhitespace(text)
    .replace(/\bDansk\s+–\s+Deutsch\s+–[\s\S]*$/i, "")
    .replace(/\bMore info\s*$/i, "")
    .trim();
}

function firstSentence(text) {
  const value = normalizeWhitespace(text);
  const match = value.match(/^(.+?[.!?])(?:\s|$)/);
  return match ? match[1] : value;
}

function cleanRecord(record) {
  for (const key of Object.keys(record)) {
    const value = record[key];
    if (value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0)) {
      delete record[key];
    }
  }
  return record;
}

function tokenize(text) {
  return String(text)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .match(/[a-z0-9_:.]+/g) ?? [];
}

function decodeHtml(value) {
  return String(value || "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#039;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCharCode(Number.parseInt(code, 16)));
}

function attrMatch(text, re) {
  const match = re.exec(text);
  return match ? decodeHtml(match[1].replace(/\\"/g, '"')) : undefined;
}

function firstMatch(text, re) {
  const match = re.exec(text);
  return match ? match[1] : "";
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function relativeish(path) {
  const root = resolve(".");
  const abs = resolve(path);
  return abs.startsWith(`${root}/`) ? abs.slice(root.length + 1) : abs;
}
