# Love Docs Search DB

This workspace builds a searchable LÖVE API database from two local sources:

- `love-api`, pinned as a Git submodule.
- `wiki-snapshot`, a local snapshot of the LÖVE wiki.

The wiki is treated as authoritative when the two sources disagree. The
`love-api` data is still merged in for compatibility and lower-level structured
records that are not present in the wiki snapshot.

## Setup

Clone with submodules, or initialize them after cloning:

```sh
git submodule update --init --recursive
```

The raw scrape/snapshot folders are intentionally local-only:

- `wiki-snapshot/`
- `data/`
- `tmp/`

Only the final merged JSON and JSONL files belong in `dist/`.

## Build

Run the full JSON generation pipeline:

```sh
sh scripts/build_all.sh
```

This builds both source databases into `tmp/`, then writes the final merged
artifacts and version dump into `dist/`.

Individual steps are also available when debugging a specific source.

Build the structured `love-api` source database into `tmp/`:

```sh
lua scripts/build_love_api_db.lua
```

Build the wiki snapshot source database into `tmp/`:

```sh
node scripts/build_love_wiki_api_db.mjs
```

Merge both sources into the final public outputs:

```sh
node scripts/merge_love_api_dbs.mjs
```

Final outputs:

- `dist/love-api-merged-db.json`
- `dist/love-api-merged-records.jsonl`
- `dist/dump_version.json`

Intermediate outputs and reports are written under `tmp/`, including the
source-specific databases and merge report.

`dist/dump_version.json` is generated automatically after the final JSON and JSONL.
It is a small JSON metadata file containing the generation timestamp, source
versions, output paths, and merge counts.

## Snapshot

Create or refresh a navigable wiki snapshot:

```sh
node scripts/snapshot_love_wiki.mjs
```

The snapshot stores local HTML, sidecar metadata, assets, and crawl manifests
under `wiki-snapshot/`. That directory is ignored because it is large and should
be regenerated or copied locally when needed.

Older scrape helpers may also write browser profiles and page caches under
`data/`. That directory is ignored as local crawler state.

## Search

Search uses the merged DB by default:

```sh
node scripts/search_love_api.mjs graphics draw
node scripts/search_love_api.mjs transform --limit 5
node scripts/search_love_api.mjs KeyConstant.scrolllock
```

Results are compact by default. Exact matches are ranked first but do not expand
automatically, so broad terms such as `transform` still show alternatives.

Use `--detail` to print the full record with variants, arguments, returns,
constants, notes, related links, and examples:

```sh
node scripts/search_love_api.mjs --detail love.graphics.draw
node scripts/search_love_api.mjs --detail MatrixLayout
```

Use `--all` to include generated low-level records such as arguments, returns,
and table fields:

```sh
node scripts/search_love_api.mjs matrix --all
```

Use `--db` to inspect a non-default database:

```sh
node scripts/search_love_api.mjs --db tmp/love-wiki-api-db.json --detail love.touch.getPosition
```

## Database Shape

The final merged database contains:

- `version`: the wiki version when available, otherwise the `love-api` version.
- `counts`: record counts by API category.
- `records`: flattened searchable records.
- `by_id`: map from record ID to `records` index.
- `by_fullname`: map from full API name to `records` index.
- `inverted_index`: lowercase token to record IDs.

API records include modules, functions, callbacks, methods, types, enums, and
constants. Function-like records include signatures and normalized variants.
Wiki-derived records may also include `introduced_from`, `deprecated_from`,
`removed_from`, examples, notes, and `see_also`.
