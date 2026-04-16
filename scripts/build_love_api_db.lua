#!/usr/bin/env lua

local repo_root = arg[1] or "love-api"
local output_json = arg[2] or "tmp/love-api-db.json"
local output_jsonl = arg[3] or "tmp/love-api-records.jsonl"

package.path = table.concat({
    repo_root .. "/?.lua",
    repo_root .. "/?/init.lua",
    repo_root .. "/modules/?.lua",
    repo_root .. "/modules/?/?.lua",
    repo_root .. "/modules/?/types/?.lua",
    repo_root .. "/modules/?/enums/?.lua",
    package.path,
}, ";")

local api = require("extra")(require("love_api"))
local version_overrides = {}

do
    local ok, overrides = pcall(dofile, "data/version_overrides.lua")
    if ok and type(overrides) == "table" then
        version_overrides = overrides
    end
end

local function sorted_keys(t)
    local keys = {}
    for key in pairs(t) do
        keys[#keys + 1] = key
    end
    table.sort(keys)
    return keys
end

local function json_escape(s)
    local replacements = {
        ['"'] = '\\"',
        ["\\"] = "\\\\",
        ["\b"] = "\\b",
        ["\f"] = "\\f",
        ["\n"] = "\\n",
        ["\r"] = "\\r",
        ["\t"] = "\\t",
    }

    return (s:gsub('[%z\1-\31"\\]', function(c)
        return replacements[c] or string.format("\\u%04x", c:byte())
    end))
end

local function is_array(t)
    local max = 0
    local count = 0
    for key in pairs(t) do
        if type(key) ~= "number" or key < 1 or key % 1 ~= 0 then
            return false
        end
        if key > max then
            max = key
        end
        count = count + 1
    end
    return max == count
end

local function encode_json(value)
    local kind = type(value)
    if kind == "nil" then
        return "null"
    elseif kind == "boolean" then
        return value and "true" or "false"
    elseif kind == "number" then
        return tostring(value)
    elseif kind == "string" then
        return '"' .. json_escape(value) .. '"'
    elseif kind == "table" then
        local parts = {}
        if is_array(value) then
            for i = 1, #value do
                parts[#parts + 1] = encode_json(value[i])
            end
            return "[" .. table.concat(parts, ",") .. "]"
        end

        for _, key in ipairs(sorted_keys(value)) do
            parts[#parts + 1] = encode_json(tostring(key)) .. ":" .. encode_json(value[key])
        end
        return "{" .. table.concat(parts, ",") .. "}"
    end

    error("cannot JSON encode " .. kind)
end

local function list_names(items)
    local names = {}
    for _, item in ipairs(items or {}) do
        if type(item) == "table" then
            names[#names + 1] = item.fullname or item.name or item.id
        else
            names[#names + 1] = item
        end
    end
    table.sort(names)
    return names
end

local function values_to_schema(values)
    local out = {}
    for _, value in ipairs(values or {}) do
        local row = {
            name = value.name,
            type = value.type,
            description = value.description,
            default = value.default,
        }
        if value.table then
            row.table = values_to_schema(value.table)
        end
        out[#out + 1] = row
    end
    return out
end

local function variant_signature(function_, variant)
    local args = {}
    for _, argument in ipairs(variant.arguments or {}) do
        local name = argument.name or argument.type or "value"
        if argument.default then
            name = "[" .. name .. "=" .. argument.default .. "]"
        end
        args[#args + 1] = name
    end

    local returns = {}
    for _, value in ipairs(variant.returns or {}) do
        returns[#returns + 1] = value.name or value.type or "value"
    end

    local signature = (function_.fullname or function_.name) .. "(" .. table.concat(args, ", ") .. ")"
    if #returns > 0 then
        signature = signature .. " -> " .. table.concat(returns, ", ")
    end
    return signature
end

local function function_record(item)
    local variants = {}
    local signatures = {}
    for _, variant in ipairs(item.variants or {}) do
        local signature = variant_signature(item, variant)
        signatures[#signatures + 1] = signature
        variants[#variants + 1] = {
            id = variant.id,
            description = variant.description,
            signature = signature,
            arguments = values_to_schema(variant.arguments),
            returns = values_to_schema(variant.returns),
        }
    end

    return {
        signatures = signatures,
        variants = variants,
        constructs = item.constructs and item.constructs.name or nil,
        getter = item.getter and item.getter.fullname or nil,
        setter = item.setter and item.setter.fullname or nil,
    }
end

local function make_record(item)
    if not item.id or not item.what then
        return nil
    end

    local module_name = item.module and item.module.fullname or nil
    local parent_type = item.type_ and item.type_.name or nil
    local parent_function = item.function_ and item.function_.fullname or nil
    local fullname = item.fullname or item.name or item.id

    local record = {
        id = item.id,
        kind = item.what,
        name = item.name,
        fullname = fullname,
        module = module_name,
        parent_type = parent_type,
        parent_function = parent_function,
        description = item.description,
        summary = item.minidescription,
        introduced_from = item.introduced_from or item.since or item.version or item.added,
        deprecated_from = item.deprecated_from or item.deprecated,
        removed_from = item.removed_from or item.removed,
    }

    local override = version_overrides[fullname] or version_overrides[item.id]
    if override then
        for key, value in pairs(override) do
            record[key] = value
        end
    end

    if item.what == "function" or item.what == "method" or item.what == "callback" then
        local details = function_record(item)
        for key, value in pairs(details) do
            record[key] = value
        end
    elseif item.what == "type" then
        record.constructors = list_names(item.constructors)
        record.supertypes = list_names(item.supertypes)
        record.subtypes = list_names(item.subtypes)
    elseif item.what == "enum" then
        record.constants = list_names(item.constants)
    elseif item.what == "constant" then
        record.enum = item.enum and item.enum.name or nil
    elseif item.what == "argument" or item.what == "return" or item.what == "table" then
        record.value_type = item.type
        record.default = item.default
    end

    local search_parts = {}
    for _, value in ipairs({
        record.id,
        record.kind,
        record.name,
        record.fullname,
        record.module,
        record.parent_type,
        record.parent_function,
        record.description,
    }) do
        if value then
            search_parts[#search_parts + 1] = value
        end
    end
    for _, signature in ipairs(record.signatures or {}) do
        search_parts[#search_parts + 1] = signature
    end
    for _, constant in ipairs(record.constants or {}) do
        search_parts[#search_parts + 1] = constant
    end
    record.search_text = table.concat(search_parts, "\n"):lower()

    return record
end

local records = {}
local by_id = {}
local by_fullname = {}
local inverted_index = {}

for _, item in ipairs(api.everything) do
    local record = make_record(item)
    if record then
        records[#records + 1] = record
        by_id[record.id] = #records - 1
        if record.fullname then
            by_fullname[record.fullname] = #records - 1
        end

        local seen = {}
        for token in record.search_text:gmatch("[%w_%.:]+") do
            if #token >= 2 and not seen[token] then
                seen[token] = true
                inverted_index[token] = inverted_index[token] or {}
                inverted_index[token][#inverted_index[token] + 1] = record.id
            end
        end
    end
end

table.sort(records, function(a, b)
    if a.kind == b.kind then
        return (a.fullname or a.id) < (b.fullname or b.id)
    end
    return a.kind < b.kind
end)

by_id = {}
by_fullname = {}
for index, record in ipairs(records) do
    by_id[record.id] = index - 1
    if record.fullname then
        by_fullname[record.fullname] = index - 1
    end
end

local db = {
    source = "love2d-community/love-api",
    source_path = repo_root,
    version = api.version,
    generated_by = "scripts/build_love_api_db.lua",
    counts = {
        records = #records,
        modules = #api.modules,
        functions = #api.functions,
        methods = #api.methods,
        callbacks = #api.callbacks,
        types = #api.types,
        enums = #api.enums,
        constants = #api.constants,
    },
    records = records,
    by_id = by_id,
    by_fullname = by_fullname,
    inverted_index = inverted_index,
}

local function write_file(path, contents)
    local dir = path:match("^(.*)/[^/]+$")
    if dir and #dir > 0 then
        os.execute(string.format("mkdir -p %q", dir))
    end

    local file, err = io.open(path, "wb")
    if not file then
        error(err)
    end
    file:write(contents)
    file:close()
end

local json_lines = {}
for _, record in ipairs(records) do
    json_lines[#json_lines + 1] = encode_json(record)
end

write_file(output_json, encode_json(db) .. "\n")
write_file(output_jsonl, table.concat(json_lines, "\n") .. "\n")

io.stdout:write(string.format(
    "Wrote %d records for LÖVE %s\nJSON: %s\nJSONL: %s\n",
    #records,
    tostring(api.version),
    output_json,
    output_jsonl
))
