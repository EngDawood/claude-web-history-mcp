/**
 * The files of one conversation: what you uploaded and what Claude produced.
 *
 * Sources in the raw payload (shapes seen via `inspect`):
 *   message.files[]                 uploads and outputs: file_uuid, file_name, file_kind, size_bytes, *_asset.url
 *   tool_result.file_deliveries[]   files Claude handed over: { file_uuid, path }
 *   tool_result.content[] local_resource  { file_path, name, mime_type, uuid? }
 */

import { existsSync } from "node:fs";
import { join, extname, basename } from "node:path";
import { isFilePath } from "./claude-web.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const base = (p) => String(p || "").split("/").filter(Boolean).pop() || "";

/** Merge duplicates (same file_uuid) while keeping the richest fields. */
export function collectFiles(data) {
  const byKey = new Map();
  const put = (key, patch) => {
    const cur = byKey.get(key) || { names: [] };
    for (const [k, v] of Object.entries(patch)) if (v !== undefined && v !== null && v !== "" && cur[k] === undefined) cur[k] = v;
    // the same file can be known by several names (display name, delivery path): keep them all
    if (patch.name && !cur.names.includes(patch.name)) cur.names.push(patch.name);
    byKey.set(key, cur);
  };

  (data.chat_messages || []).forEach((m, index) => {
    for (const f of m.files || []) {
      const uuid = f.file_uuid || f.uuid;
      put(uuid || `m${index}:${f.file_name}`, {
        uuid, name: f.file_name, kind: f.file_kind, size: f.size_bytes, mime: f.media_type,
        origin: f.download_source ? "generated" : m.sender === "human" ? "upload" : "generated",
        message: index,
        assets: [f.original_asset?.url, f.document_asset?.url, f.preview_url].filter(Boolean),
      });
    }
    for (const block of m.content || []) {
      if (block?.type !== "tool_result") continue;
      for (const d of block.file_deliveries || []) {
        put(d.file_uuid || `d${index}:${d.path}`, { uuid: d.file_uuid, name: base(d.path), path: d.path, origin: "generated", message: index });
      }
      for (const p of Array.isArray(block.content) ? block.content : []) {
        if (p?.type !== "local_resource") continue;
        put(p.uuid || `r${index}:${p.file_path}`, { uuid: p.uuid, name: p.name || base(p.file_path), path: p.file_path, mime: p.mime_type, origin: "generated", message: index });
      }
    }
  });

  return [...byKey.values()]
    .map((f) => ({ ...f, downloadable: Boolean(f.uuid && UUID.test(f.uuid)) }))
    .sort((a, b) => (a.message ?? 0) - (b.message ?? 0));
}

/** Candidate claude.ai paths to try, best first (all validated by isFilePath at fetch time). */
export function downloadCandidates(file, orgId) {
  if (!file.uuid || !UUID.test(file.uuid)) return [];
  const list = [
    ...(file.assets || []).filter((u) => u.endsWith("/contents")),
    `/api/organizations/${orgId}/files/${file.uuid}/contents`,
    ...(file.assets || []).filter((u) => !u.endsWith("/contents")),
  ];
  return [...new Set(list)].filter(isFilePath);
}

/** A file name that is safe to put in a header or on disk. */
export function safeName(name, fallback = "file") {
  const n = String(name || fallback)
    .replace(/[\\/\u0000-\u001f<>:"|?*]+/g, "_")
    .replace(/^\.+/, "")
    .trim()
    .slice(0, 120);
  return n || fallback;
}

/** `folder/name`, or `folder/name-1.ext`, `-2`... so an existing file is never overwritten. */
export function uniquePath(folder, name, exists = existsSync) {
  const ext = extname(name);
  const stem = basename(name, ext);
  let target = join(folder, name);
  for (let i = 1; exists(target); i++) target = join(folder, `${stem}-${i}${ext}`);
  return target;
}
