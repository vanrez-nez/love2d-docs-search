#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const args = process.argv.slice(2);
const dbFlag = args.findIndex((arg) => arg === "--db");
const defaultDbPath = "dist/love-api-merged-db.json";
let dbPath = defaultDbPath;

if (dbFlag !== -1) {
  dbPath = args[dbFlag + 1] || dbPath;
  args.splice(dbFlag, 2);
}

const limitFlag = args.findIndex((arg) => arg === "--limit" || arg === "-n");
let limit = 10;
const allFlag = args.findIndex((arg) => arg === "--all");
const detailFlag = args.findIndex((arg) => arg === "--detail" || arg === "detail");

if (allFlag !== -1) {
  args.splice(allFlag, 1);
}

if (detailFlag !== -1) {
  args.splice(detailFlag, 1);
}

if (limitFlag !== -1) {
  const value = Number(args[limitFlag + 1]);
  if (Number.isFinite(value) && value > 0) {
    limit = value;
  }
  args.splice(limitFlag, 2);
}

const query = args.join(" ").trim().toLowerCase();
const rawQuery = args.join(" ").trim();

if (!query) {
  console.error(`Usage: node scripts/search_love_api.mjs <query> [--limit 10] [--db ${defaultDbPath}]`);
  console.error(`Detail: node scripts/search_love_api.mjs --detail <id-or-fullname> [--db ${defaultDbPath}]`);
  console.error("Example: node scripts/search_love_api.mjs graphics draw");
  process.exit(1);
}

const db = JSON.parse(readFileSync(resolve(dbPath), "utf8"));
const includeAll = allFlag !== -1;
const wantDetail = detailFlag !== -1;
const exactIndex = exactLookup(db, rawQuery, includeAll);
const searchResults = search(db.records, query, allFlag !== -1);

if (exactIndex !== undefined && wantDetail) {
  printDetail(db.records[exactIndex]);
} else {
  const results = pinExactResult(searchResults, exactIndex).slice(0, limit);
  if (results.length) {
    console.log(`expand details with: node scripts/search_love_api.mjs --detail {name}${dbPath === defaultDbPath ? "" : ` --db ${dbPath}`}`);
    console.log("");
  }
  for (const result of results) {
    printCompact({ ...result.record, _snippet: result.snippet });
  }
}

function pinExactResult(results, exactIndex) {
  if (exactIndex === undefined) return results;
  const exactRecord = db.records[exactIndex];
  const rest = results.filter((result) => result.record !== exactRecord);
  const existing = results.find((result) => result.record === exactRecord);
  return [
    existing || { record: exactRecord, score: Number.POSITIVE_INFINITY, snippet: exactRecord.summary || exactRecord.description || "" },
    ...rest,
  ];
}

function exactLookup(db, value, includeAll) {
  if (
    db.by_fullname[value] !== undefined &&
    canExactReturn(db.records[db.by_fullname[value]], includeAll, value)
  ) {
    return db.by_fullname[value];
  }
  if (db.by_id[value] !== undefined && canExactReturn(db.records[db.by_id[value]], includeAll, value)) {
    return db.by_id[value];
  }

  const lowerValue = value.toLowerCase();
  for (const [fullname, index] of Object.entries(db.by_fullname)) {
    if (fullname.toLowerCase() === lowerValue && canExactReturn(db.records[index], includeAll, value)) return index;
  }
  for (const [id, index] of Object.entries(db.by_id)) {
    if (id.toLowerCase() === lowerValue && canExactReturn(db.records[index], includeAll, value)) return index;
  }
  for (let index = 0; index < db.records.length; index += 1) {
    const record = db.records[index];
    if (record.kind !== "constant" || !record.enum || record.name === undefined) continue;
    const constantName = `${record.enum}.${record.name}`;
    if (constantName.toLowerCase() === lowerValue && canExactReturn(record, includeAll, value)) return index;
  }

  return undefined;
}

function canExactReturn(record, includeAll, queryValue) {
  if (!record) return false;
  if (includeAll) return true;
  if (!["argument", "return", "table"].includes(record.kind)) return true;

  // Short common words like "matrix" can be generated as argument IDs. Treat
  // them as search terms unless the caller asks for every low-level record.
  return queryValue.includes("_") || queryValue.includes(":") || queryValue.includes(".");
}

function isApiObject(record) {
  return ["module", "function", "method", "callback", "type", "enum", "constant"].includes(record.kind);
}

function search(records, rawQuery, includeAll) {
  const terms = tokenize(rawQuery).filter((term) => term.length > 1);
  const phrase = rawQuery.trim().toLowerCase();
  const preferredKinds = new Set(["module", "function", "method", "callback", "type", "enum", "constant"]);

  return records
    .map((record) => {
      if (!includeAll && !preferredKinds.has(record.kind)) {
        return null;
      }

      let score = 0;
      let matched = 0;

      if ((record.fullname || "").toLowerCase() === rawQuery) {
        score += 1000;
      }

      const fields = [
        { text: record.fullname || "", weight: 35 },
        { text: record.name || "", weight: 30 },
        { text: (record.signatures || []).join(" "), weight: 22 },
        { text: record.summary || "", weight: 14 },
        { text: record.description || "", weight: 10 },
        { text: record.search_text || "", weight: 3 },
      ].map((field) => ({
        ...field,
        lower: field.text.toLowerCase(),
        tokens: tokenize(field.text),
      }));

      if (phrase.length > 3) {
        for (const field of fields) {
          if (field.lower.includes(phrase)) {
            score += field.weight * 4;
          }
        }
      }

      for (const term of terms) {
        let termScore = 0;

        for (const field of fields) {
          termScore += scoreTerm(term, field.tokens, field.lower) * field.weight;
        }

        if (termScore > 0) {
          matched += 1;
          score += termScore;
        }
      }

      if (matched === 0) {
        return null;
      }

      const minimumMatches = terms.length <= 1 ? 1 : Math.ceil(terms.length * 0.6);
      if (matched < minimumMatches) {
        return null;
      }

      score *= matched / Math.max(terms.length, 1);
      if (matched === terms.length) score *= 1.25;
      if (record.kind === "function" || record.kind === "method" || record.kind === "callback") score *= 1.1;
      if (record.kind === "constant") score *= 0.6;
      if (record.kind === "argument" || record.kind === "return" || record.kind === "table") score *= 0.55;

      return { record, score, snippet: makeSnippet(record, terms) };
    })
    .filter(Boolean)
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return (a.record.fullname || a.record.id).localeCompare(b.record.fullname || b.record.id);
    });
}

function tokenize(text) {
  return String(text)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .match(/[a-z0-9_:.]+/g) ?? [];
}

function scoreTerm(term, tokens, lowerText) {
  let best = 0;

  if (lowerText.includes(term)) {
    best = Math.max(best, 1.5);
  }

  for (const token of tokens) {
    if (token === term) {
      return 3;
    }
    if (token.startsWith(term) || (token.length >= 4 && term.startsWith(token))) {
      best = Math.max(best, 2.1);
    } else if (token.includes(term) || (token.length >= 3 && term.includes(token))) {
      best = Math.max(best, 1.4);
    } else if (term.length >= 4 && token.length >= 4) {
      const similarity = diceCoefficient(term, token);
      if (similarity >= 0.75) {
        best = Math.max(best, similarity);
      }
    }
  }

  return best;
}

function diceCoefficient(a, b) {
  const aPairs = bigrams(a);
  const bPairs = bigrams(b);
  if (aPairs.length === 0 || bPairs.length === 0) return 0;

  const counts = new Map();
  for (const pair of aPairs) {
    counts.set(pair, (counts.get(pair) || 0) + 1);
  }

  let overlap = 0;
  for (const pair of bPairs) {
    const count = counts.get(pair) || 0;
    if (count > 0) {
      overlap += 1;
      counts.set(pair, count - 1);
    }
  }

  return (2 * overlap) / (aPairs.length + bPairs.length);
}

function bigrams(value) {
  const pairs = [];
  for (let i = 0; i < value.length - 1; i += 1) {
    pairs.push(value.slice(i, i + 2));
  }
  return pairs;
}

function makeSnippet(record, terms) {
  const source = record.description || record.summary || "";
  if (!source) return "";

  const normalized = source.toLowerCase();
  let index = -1;
  for (const term of terms) {
    index = normalized.indexOf(term);
    if (index !== -1) break;
  }

  if (index === -1) {
    return source.split(/\n+/)[0].slice(0, 220);
  }

  const start = Math.max(0, index - 80);
  const end = Math.min(source.length, index + 180);
  const prefix = start > 0 ? "..." : "";
  const suffix = end < source.length ? "..." : "";
  return `${prefix}${source.slice(start, end).replace(/\s+/g, " ").trim()}${suffix}`;
}

function printCompact(record) {
  console.log(`match: ${record._snippet || record.summary || record.description || record.fullname || record.id}`);
  const moduleName = record.module || (record.kind === "module" ? record.fullname : undefined);
  if (moduleName) console.log(`module: ${moduleName}`);
  console.log(`name: ${record.fullname || record.id}`);
  console.log(`kind: ${record.kind}`);
  if (record.introduced_from) console.log(`introduced_from: ${record.introduced_from}`);
  if (record.deprecated_from) console.log(`deprecated_from: ${record.deprecated_from}`);
  if (record.removed_from) console.log(`removed_from: ${record.removed_from}`);

  if (record.constants?.length) {
    console.log(`constants: ${record.constants.slice(0, 12).join(", ")}${record.constants.length > 12 ? ", ..." : ""}`);
  }
  console.log("");
}

function printDetail(record) {
  console.log(`${record.fullname || record.id} [${record.kind}]`);
  console.log(`id: ${record.id}`);
  const moduleName = record.module || (record.kind === "module" ? record.fullname : undefined);
  if (moduleName) console.log(`module: ${moduleName}`);
  if (record.parent_type) console.log(`type: ${record.parent_type}`);
  if (record.parent_function) console.log(`parent function: ${record.parent_function}`);
  if (record.merge_warning) console.log(`merge_warning: ${record.merge_warning}`);
  if (record.introduced_from) console.log(`introduced_from: ${record.introduced_from}`);
  if (record.deprecated_from) console.log(`deprecated_from: ${record.deprecated_from}`);
  if (record.removed_from) console.log(`removed_from: ${record.removed_from}`);
  console.log("");

  const { prose, examples } = splitExamples(record.description || record.summary || "");
  if (prose) {
    console.log("Description");
    console.log(wrap(prose));
    console.log("");
  }

  if (record.signatures?.length) {
    console.log("Signatures");
    for (const signature of record.signatures) {
      console.log(`  ${signature}`);
    }
    console.log("");
  }

  if (record.variants?.length) {
    console.log("Variants");
    const variantExamples = [];
    record.variants.forEach((variant, index) => {
      const split = splitExamples(variant.description || "");
      for (const example of split.examples) {
        variantExamples.push({ index: index + 1, text: example });
      }

      console.log(`${index + 1}. ${variant.signature}`);
      if (split.prose) console.log(indent(wrap(split.prose), "   "));

      if (variant.arguments?.length) {
        console.log("   arguments:");
        printValues(variant.arguments, "     ");
      }

      if (variant.returns?.length) {
        console.log("   returns:");
        printValues(variant.returns, "     ");
      }
    });
    console.log("");

    if (variantExamples.length) {
      record._variantExamples = variantExamples;
    }
  }

  if (record.constants?.length) {
    console.log("Constants");
    for (const constant of record.constants) {
      console.log(`  ${constant}`);
    }
    console.log("");
  }

  if (record.constructors?.length) {
    console.log(`constructors: ${record.constructors.join(", ")}`);
  }
  if (record.supertypes?.length) {
    console.log(`supertypes: ${record.supertypes.join(", ")}`);
  }
  if (record.subtypes?.length) {
    console.log(`subtypes: ${record.subtypes.join(", ")}`);
  }
  if (record.constructs) console.log(`constructs: ${record.constructs}`);
  if (record.getter) console.log(`getter: ${record.getter}`);
  if (record.setter) console.log(`setter: ${record.setter}`);

  if (record.notes?.length) {
    console.log("");
    console.log("Notes");
    for (const note of record.notes) {
      console.log(wrap(note));
      console.log("");
    }
  }

  if (record.see_also?.length) {
    console.log("");
    console.log(`see also: ${record.see_also.join(", ")}`);
  }

  if (record.examples?.length) {
    console.log("");
    console.log("Examples");
    record.examples.forEach((example, index) => {
      console.log(example.title || `Example ${index + 1}`);
      if (example.description) {
        console.log(wrap(example.description));
      }
      console.log("```lua");
      console.log(String(example.code || "").trim());
      console.log("```");
    });
  } else if (examples.length) {
    console.log("");
    console.log("Examples");
    examples.forEach((example, index) => {
      console.log(`Example ${index + 1}`);
      console.log("```lua");
      console.log(example.trim());
      console.log("```");
    });
  }

  if (record._variantExamples?.length) {
    console.log("");
    console.log("Examples");
    record._variantExamples.forEach((example) => {
      console.log(`Variant ${example.index}`);
      console.log("```lua");
      console.log(example.text.trim());
      console.log("```");
    });
    delete record._variantExamples;
  }

  console.log("");
}

function printValues(values, prefix) {
  for (const value of values) {
    const optional = value.default !== undefined ? ` = ${value.default}` : "";
    const description = value.description ? ` - ${oneLine(value.description)}` : "";
    console.log(`${prefix}${value.name || "value"}: ${value.type || "unknown"}${optional}${description}`);
    if (value.table?.length) {
      printValues(value.table, `${prefix}  `);
    }
  }
}

function splitExamples(text) {
  if (!text) return { prose: "", examples: [] };

  const marker = /(?:^|\n)\s*--example\s*\n/gi;
  const parts = text.split(marker);
  if (parts.length === 1) {
    return { prose: text.trim(), examples: [] };
  }

  return {
    prose: parts[0].trim(),
    examples: parts.slice(1).map((part) => part.trim()).filter(Boolean),
  };
}

function wrap(text, width = 96) {
  return text
    .split(/\n{2,}/)
    .map((paragraph) => {
      const words = paragraph.replace(/\s+/g, " ").trim().split(" ");
      const lines = [];
      let line = "";
      for (const word of words) {
        if (!line) {
          line = word;
        } else if ((line + " " + word).length > width) {
          lines.push(line);
          line = word;
        } else {
          line += " " + word;
        }
      }
      if (line) lines.push(line);
      return lines.join("\n");
    })
    .join("\n\n");
}

function indent(text, prefix) {
  return text
    .split("\n")
    .map((line) => `${prefix}${line}`)
    .join("\n");
}

function oneLine(text) {
  return String(text).replace(/\s+/g, " ").trim();
}
