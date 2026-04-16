#!/usr/bin/env node

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const options = parseArgs(process.argv.slice(2));
const loveDb = JSON.parse(readFileSync(resolve(options.loveApi), "utf8"));
const wikiDb = JSON.parse(readFileSync(resolve(options.wiki), "utf8"));

const apiKinds = new Set(["module", "function", "method", "callback", "type", "enum", "constant"]);
const lowLevelKinds = new Set(["argument", "return", "table"]);

const loveApiObjects = loveDb.records.filter((record) => apiKinds.has(record.kind));
const wikiApiObjects = wikiDb.records.filter((record) => apiKinds.has(record.kind));
const loveLowLevel = loveDb.records.filter((record) => lowLevelKinds.has(record.kind));

const loveByKey = mapByMergeKey(loveApiObjects);
const wikiByKey = mapByMergeKey(wikiApiObjects);
const records = [];
const report = {
  generated_at: new Date().toISOString(),
  inputs: {
    love_api: options.loveApi,
    wiki: options.wiki,
  },
  keying: "fullname except constants use enum.name",
  common: [],
  wiki_only: [],
  love_api_only: [],
  kind_mismatches: [],
  signature_count_differences: [],
  stale_or_renamed_candidates: [],
  low_level: {
    included: 0,
    skipped_missing_parent: 0,
  },
};

for (const [key, wikiRecord] of [...wikiByKey.entries()].sort(([a], [b]) => a.localeCompare(b))) {
  const loveRecord = loveByKey.get(key);
  if (loveRecord) {
    if (loveRecord.kind !== wikiRecord.kind) {
      report.kind_mismatches.push({ key, love_kind: loveRecord.kind, wiki_kind: wikiRecord.kind });
    }
    const merged = mergeCommonRecord(wikiRecord, loveRecord);
    records.push(merged);
    report.common.push(key);

    if (isFunctionLike(loveRecord) && isFunctionLike(wikiRecord)) {
      const loveCount = loveRecord.signatures?.length || 0;
      const wikiCount = wikiRecord.signatures?.length || 0;
      if (loveCount !== wikiCount) {
        report.signature_count_differences.push({ key, love: loveCount, wiki: wikiCount });
      }
    }
  } else {
    records.push(markSource(wikiRecord, ["wiki"], "wiki_only"));
    report.wiki_only.push(key);
  }
}

for (const [key, loveRecord] of [...loveByKey.entries()].sort(([a], [b]) => a.localeCompare(b))) {
  if (wikiByKey.has(key)) continue;
  const marked = markSource(loveRecord, ["love-api"], "love_api_only");
  marked.merge_warning = "Record is present in love-api but absent from the authoritative wiki snapshot.";
  records.push(marked);
  report.love_api_only.push(key);
  const candidate = findRenameCandidate(key, loveRecord, wikiByKey);
  if (candidate) {
    report.stale_or_renamed_candidates.push({ key, candidate });
  }
}

const apiKeySet = new Set(records.filter((record) => apiKinds.has(record.kind)).map(mergeKey));
for (const record of loveLowLevel) {
  const parentKey = lowLevelParentKey(record);
  if (!parentKey || !apiKeySet.has(parentKey)) {
    report.low_level.skipped_missing_parent += 1;
    continue;
  }
  const cloned = cleanRecord({
    ...structuredClone(record),
    sources: ["love-api"],
    source_status: "love_api_low_level",
    love_api_id: record.id,
  });
  records.push(cloned);
  report.low_level.included += 1;
}

dedupeById(records, report);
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

const counts = countRecords(records);
report.counts = {
  merged: counts,
  by_source_status: countBy(records, "source_status"),
  common: report.common.length,
  wiki_only: report.wiki_only.length,
  love_api_only: report.love_api_only.length,
  signature_count_differences: report.signature_count_differences.length,
  records_with_examples: records.filter((record) => record.examples?.length).length,
};

const db = {
  source: "merged love-api + love2d.org/wiki snapshot",
  sources: [
    {
      name: loveDb.source || "love-api",
      path: options.loveApi,
      version: loveDb.version,
    },
    {
      name: wikiDb.source || "love2d.org/wiki snapshot",
      path: options.wiki,
      version: wikiDb.version,
    },
  ],
  version: wikiDb.version || loveDb.version,
  generated_by: "scripts/merge_love_api_dbs.mjs",
  generated_at: report.generated_at,
  counts,
  records,
  by_id,
  by_fullname,
  inverted_index,
};

mkdirSync(dirname(resolve(options.out)), { recursive: true });
mkdirSync(dirname(resolve(options.jsonl)), { recursive: true });
mkdirSync(dirname(resolve(options.report)), { recursive: true });
mkdirSync(dirname(resolve(options.dumpVersion)), { recursive: true });
writeFileSync(resolve(options.out), `${JSON.stringify(db)}\n`);
writeFileSync(resolve(options.jsonl), `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
writeFileSync(resolve(options.report), `${JSON.stringify(report, null, 2)}\n`);
writeFileSync(resolve(options.dumpVersion), `${JSON.stringify(dumpVersion(db, report, options), null, 2)}\n`);

console.error(`Wrote ${records.length} merged records`);
console.error(`JSON: ${resolve(options.out)}`);
console.error(`JSONL: ${resolve(options.jsonl)}`);
console.error(`Report: ${resolve(options.report)}`);
console.error(`Dump version: ${resolve(options.dumpVersion)}`);

function parseArgs(args) {
  const out = {
    loveApi: "tmp/love-api-db.json",
    wiki: "tmp/love-wiki-api-db.json",
    out: "dist/love-api-merged-db.json",
    jsonl: "dist/love-api-merged-records.jsonl",
    report: "tmp/love-api-merged-report.json",
    dumpVersion: "dist/dump_version.json",
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--love-api") out.loveApi = args[++i];
    else if (arg === "--wiki") out.wiki = args[++i];
    else if (arg === "--out") out.out = args[++i];
    else if (arg === "--jsonl") out.jsonl = args[++i];
    else if (arg === "--report") out.report = args[++i];
    else if (arg === "--dump-version") out.dumpVersion = args[++i];
    else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/merge_love_api_dbs.mjs [--love-api tmp/love-api-db.json] [--wiki tmp/love-wiki-api-db.json] [--out dist/love-api-merged-db.json] [--jsonl dist/love-api-merged-records.jsonl] [--report tmp/love-api-merged-report.json] [--dump-version dist/dump_version.json]");
      process.exit(0);
    }
  }
  return out;
}

function dumpVersion(db, report, options) {
  return {
    schema: "love-docs-search.dump_version.v1",
    generated_at: db.generated_at,
    generated_unix_ms: Date.parse(db.generated_at),
    generated_by: db.generated_by,
    version: db.version,
    outputs: {
      json: options.out,
      jsonl: options.jsonl,
    },
    inputs: {
      love_api: options.loveApi,
      wiki: options.wiki,
    },
    sources: db.sources,
    counts: {
      records: db.records.length,
      by_kind: db.counts,
      by_source_status: report.counts.by_source_status,
      common: report.counts.common,
      wiki_only: report.counts.wiki_only,
      love_api_only: report.counts.love_api_only,
      low_level_included: report.low_level.included,
      low_level_skipped_missing_parent: report.low_level.skipped_missing_parent,
      signature_count_differences: report.counts.signature_count_differences,
      records_with_examples: report.counts.records_with_examples,
    },
  };
}

function mergeCommonRecord(wikiRecord, loveRecord) {
  const merged = structuredClone(wikiRecord);
  merged.sources = ["wiki", "love-api"];
  merged.source_status = "wiki_with_love_api_supplement";
  merged.wiki_id = wikiRecord.id;
  merged.love_api_id = loveRecord.id;

  for (const key of ["constructs", "getter", "setter"]) {
    if (merged[key] === undefined && loveRecord[key] !== undefined) merged[key] = structuredClone(loveRecord[key]);
  }
  for (const key of ["constructors", "supertypes", "subtypes", "constants"]) {
    if ((!Array.isArray(merged[key]) || merged[key].length === 0) && Array.isArray(loveRecord[key])) {
      merged[key] = structuredClone(loveRecord[key]);
    }
  }
  return cleanRecord(merged);
}

function markSource(record, sources, sourceStatus) {
  const cloned = structuredClone(record);
  cloned.sources = sources;
  cloned.source_status = sourceStatus;
  if (sources.includes("wiki")) cloned.wiki_id = record.id;
  if (sources.includes("love-api")) cloned.love_api_id = record.id;
  return cleanRecord(cloned);
}

function mapByMergeKey(records) {
  const map = new Map();
  for (const record of records) {
    const key = mergeKey(record);
    if (key && !map.has(key)) map.set(key, record);
  }
  return map;
}

function mergeKey(record) {
  if (record.kind === "constant" && record.enum && record.name !== undefined) {
    return `${record.enum}.${record.name}`;
  }
  return record.fullname || record.id;
}

function lowLevelParentKey(record) {
  if (record.parent_function) return record.parent_function;
  if (record.parent_type) return record.parent_type;
  if (record.module) return record.module;
  const id = record.id || "";
  const chunks = id.split("_");
  while (chunks.length > 1) {
    chunks.pop();
    const guess = chunks.join("_");
    const parent = loveDb.records.find((item) => item.id === guess && apiKinds.has(item.kind));
    if (parent) return mergeKey(parent);
  }
  return undefined;
}

function findRenameCandidate(key, record, wikiByKey) {
  if (record.kind === "constant" && record.enum) {
    const lowerName = String(record.name || "").toLowerCase();
    for (const [wikiKey, wikiRecord] of wikiByKey) {
      if (wikiRecord.kind !== "constant" || wikiRecord.enum !== record.enum) continue;
      const wikiName = String(wikiRecord.name || "").toLowerCase();
      if (levenshtein(lowerName, wikiName) <= 1 || lowerName.replace(/o/g, "lo") === wikiName) {
        return wikiKey;
      }
    }
  }
  return undefined;
}

function dedupeById(records, report) {
  const seen = new Map();
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const id = records[i].id;
    if (!seen.has(id)) {
      seen.set(id, records[i]);
      continue;
    }
    report.duplicate_ids ??= [];
    report.duplicate_ids.push(id);
    records.splice(i, 1);
  }
}

function isFunctionLike(record) {
  return ["function", "method", "callback"].includes(record.kind);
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
    record.source_status,
    record.merge_warning,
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

function tokenize(text) {
  return String(text)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .match(/[a-z0-9_:.]+/g) ?? [];
}

function countRecords(records) {
  const counts = { records: records.length };
  for (const record of records) counts[`${record.kind}s`] = (counts[`${record.kind}s`] || 0) + 1;
  return counts;
}

function countBy(records, key) {
  const counts = {};
  for (const record of records) {
    const value = record[key] || "unknown";
    counts[value] = (counts[value] || 0) + 1;
  }
  return counts;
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

function levenshtein(a, b) {
  const dp = Array.from({ length: a.length + 1 }, () => Array(b.length + 1).fill(0));
  for (let i = 0; i <= a.length; i += 1) dp[i][0] = i;
  for (let j = 0; j <= b.length; j += 1) dp[0][j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[a.length][b.length];
}
