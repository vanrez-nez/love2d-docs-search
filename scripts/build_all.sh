#!/usr/bin/env sh
set -eu

cd "$(dirname "$0")/.."

lua scripts/build_love_api_db.lua
node scripts/build_love_wiki_api_db.mjs
node scripts/merge_love_api_dbs.mjs
