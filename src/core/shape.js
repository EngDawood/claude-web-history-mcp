/**
 * Describe the SHAPE of a JSON value: key names, types, array sizes. String
 * contents are never included (only their length), except for a short list of
 * enum-like keys (type, sender, ...), so the output is safe to paste elsewhere.
 */

const SHOW = new Set([
  "type", "sender", "role", "stop_reason", "command", "kind",
  "file_kind", "mime_type", "media_type", "model",
]);
const TOOL_KEYS = new Set(["name"]);
const MAX_DEPTH = 8;
const MAX_KEYS = 25;
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// Only enum-like values may be shown: a single short token, never a sentence, path or command line.
const ENUM = /^[\w.-]{1,32}$/;
const ENUM_BY_KEY = {
  command: /^[a-z_]{1,20}$/,
  mime_type: /^[\w.+-]+\/[\w.+-]+$/,
  media_type: /^[\w.+-]+\/[\w.+-]+$/,
};

function scalar(values, key, force) {
  const strs = values.filter((v) => typeof v === "string");
  if (strs.length === values.length) {
    const pattern = ENUM_BY_KEY[key] || ENUM;
    if ((force || SHOW.has(key)) && strs.every((s) => pattern.test(s))) {
      return [...new Set(strs)].map((s) => `"${s}"`).join("|");
    }
    return `string(${Math.max(...strs.map((s) => s.length))})`;
  }
  return [...new Set(values.map((v) => typeof v))].join("|");
}

/** Shape of several values that live under the same key. */
function merge(values, key, depth, force) {
  const defined = values.filter((v) => v !== undefined);
  const nonNull = defined.filter((v) => v !== null);
  if (nonNull.length === 0) return "null";
  if (depth > MAX_DEPTH) return "…";
  const nullable = nonNull.length < defined.length ? "|null" : "";

  if (nonNull.every(Array.isArray)) return arrayShape(nonNull.flat(), depth);
  if (nonNull.every(isObj)) return objectShape(nonNull, depth);
  if (nonNull.some((v) => typeof v === "object")) return "mixed";
  return scalar(nonNull, key, force) + nullable;
}

// `showKeys`: extra keys whose short string values may be shown for this object level only
// (a tool_use block's `name` is a tool name; a top-level `name` is a chat title, so it is not global).
function objectShape(list, depth, showKeys) {
  const keys = [...new Set(list.flatMap((o) => Object.keys(o)))];
  if (keys.length > MAX_KEYS) {
    // A map keyed by ids or names (e.g. enabled tools): count it, don't list (or leak) the keys.
    const values = list.flatMap((o) => Object.values(o));
    return { _map_with_keys: keys.length, _values: merge(values, "", depth + 1) };
  }
  const out = {};
  for (const k of keys) {
    const have = list.filter((o) => o[k] !== undefined);
    const name = have.length < list.length ? `${k}?` : k;
    out[name] = merge(have.map((o) => o[k]), k, depth + 1, showKeys?.has(k));
  }
  return out;
}

function arrayShape(items, depth) {
  if (items.length === 0) return "[] (empty)";
  if (!items.every(isObj)) {
    return `array(${items.length}) of ${merge(items, "", depth + 1)}`;
  }
  const typed = items.every((o) => typeof o.type === "string");
  if (!typed) return { _array: items.length, ...objectShape(items, depth) };

  const groups = {};
  for (const o of items) (groups[o.type] ||= []).push(o);
  const byType = {};
  for (const [t, list] of Object.entries(groups)) {
    byType[`${t} (x${list.length})`] = objectShape(list, depth + 1, t === "tool_use" ? TOOL_KEYS : undefined);
  }
  return { _array: items.length, by_type: byType };
}

export function describeShape(value) {
  return merge([value], "", 0);
}
