/**
 * Turn a message's raw content blocks and files into readable markdown.
 * Shapes come from real claude.ai payloads (see `inspect`): content[] blocks of type
 * text / thinking / tool_use / tool_result / image, tool_result parts of type text / image /
 * local_resource / knowledge / image_gallery, plus message.files[] and message.attachments[].
 *
 * `toolChars` caps each tool input/output body; 0 means "brief": one line per tool call.
 * File bodies (a create_file's file_text, an attachment's extracted text) get a larger cap.
 */

export const DEFAULT_TOOL_CHARS = 8000;
const FILE_BODY_FACTOR = 8;           // file bodies may be this many times longer than tool chatter
const FILE_BODY_KEYS = new Set(["file_text", "content", "new_str", "old_str", "skillMd"]);
const MAX_INPUT_KEYS = 12;

const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}\n… [truncated ${s.length - n} chars]` : s);
const fence = (s, lang = "") => {
  const f = s.includes("```") ? "~~~~" : "```";
  return `${f}${lang}\n${s}\n${f}`;
};
const isShort = (v) => v.length <= 100 && !v.includes("\n");
const kb = (n) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

function thinking(b) {
  const out = [];
  for (const s of b.summaries || []) {
    if (s?.summary) out.push(`> _Thinking: ${s.summary}_`);
  }
  if (typeof b.thinking === "string" && b.thinking.trim()) {
    out.push(`> _Thinking:_ ${b.thinking.trim().replace(/\n/g, "\n> ")}`);
  }
  return out.join("\n");
}

function toolUse(b, toolChars) {
  const input = b.input && typeof b.input === "object" ? b.input : {};
  const desc = typeof input.description === "string" ? input.description : typeof b.message === "string" ? b.message : "";
  const out = [`**Tool: ${b.name || "?"}**${desc ? ` — ${desc}` : ""}`];
  if (toolChars <= 0) return out[0];

  const entries = Object.entries(input).filter(([k, v]) => k !== "description" && v !== null && v !== undefined);
  for (const [k, v] of entries.slice(0, MAX_INPUT_KEYS)) {
    const cap = FILE_BODY_KEYS.has(k) ? toolChars * FILE_BODY_FACTOR : toolChars;
    if (typeof v === "string") {
      if (isShort(v)) out.push(`- ${k}: ${v}`);
      else out.push(`${k}:\n${fence(clip(v, cap), k === "command" && /bash/i.test(b.name || "") ? "bash" : "")}`);
    } else if (Array.isArray(v) && v.every((x) => typeof x === "string")) {
      out.push(`- ${k}: ${v.join(", ")}`);
    } else {
      out.push(`- ${k}: ${clip(JSON.stringify(v), 200)}`);
    }
  }
  if (entries.length > MAX_INPUT_KEYS) out.push(`_… ${entries.length - MAX_INPUT_KEYS} more input fields_`);
  return out.join("\n\n");
}

/** One tool_result part -> { text, notes[] } */
function resultParts(content) {
  const parts = Array.isArray(content) ? content : typeof content === "string" ? [{ type: "text", text: content }] : [];
  const texts = [];
  const notes = [];
  let images = 0;
  for (const p of parts) {
    switch (p?.type) {
      case "text": texts.push(p.text || ""); break;
      case "image": images++; break;
      case "local_resource":
        notes.push(`file: ${p.name || p.file_path || "?"}${p.mime_type ? ` (${p.mime_type})` : ""}${p.file_path ? ` — ${p.file_path}` : ""}`);
        break;
      case "knowledge":
        if (!p.is_missing && (p.title || p.url)) {
          notes.push(`source: ${p.title || p.url}${p.url ? ` <${p.url}>` : ""}`);
        }
        break;
      case "image_gallery":
        for (const im of (p.images || []).slice(0, 8)) {
          notes.push(`image: ${im.title || "(untitled)"}${im.page_url ? ` <${im.page_url}>` : ""}`);
        }
        break;
      default:
        if (p?.type) notes.push(`[${p.type}]`);
    }
  }
  if (images) notes.unshift(`${images} image(s)`);
  return { body: texts.join("\n"), notes };
}

function toolResult(b, toolChars) {
  const { body, notes } = resultParts(b.content);
  const delivered = (b.file_deliveries || []).map((f) => f.path).filter(Boolean);
  if (delivered.length) notes.push(`delivered: ${delivered.join(", ")}`);
  const head = `**Result${b.name ? ` (${b.name})` : ""}${b.is_error ? " — error" : ""}**`;

  if (toolChars <= 0) {
    // one line: size of the output plus a count of the notes
    const bits = [];
    if (body) bits.push(`${body.length} chars`);
    if (notes.length) bits.push(notes.length === 1 ? notes[0] : `${notes.length} items`);
    return [head, ...bits].join(" · ");
  }
  const lines = [head];
  if (notes.length) lines.push(notes.map((n) => `- ${n}`).join("\n"));
  if (body) lines.push(fence(clip(body, toolChars)));
  return lines.join("\n\n");
}

/** One content[] array -> markdown. */
export function renderBlocks(blocks, { toolChars = DEFAULT_TOOL_CHARS } = {}) {
  if (!Array.isArray(blocks)) return "";
  const out = [];
  for (const b of blocks) {
    let piece = "";
    switch (b?.type) {
      case "text": piece = b.text || ""; break;
      case "thinking": piece = thinking(b); break;
      case "tool_use": piece = toolUse(b, toolChars); break;
      case "tool_result": piece = toolResult(b, toolChars); break;
      case "image": piece = "[image]"; break;
      default: piece = b?.type ? `[${b.type}]` : "";
    }
    if (piece) out.push(piece);
  }
  return out.join("\n\n");
}

/** Files the user attached to a message: message.files[] (current) and attachments[] (legacy). */
export function describeFiles(files, attachments) {
  const out = [];
  for (const f of files || []) {
    if (!f?.file_name) continue;
    const bits = [f.file_kind];
    if (typeof f.size_bytes === "number") bits.push(kb(f.size_bytes));
    if (f.document_asset?.page_count) bits.push(`${f.document_asset.page_count} pages`);
    out.push(`${f.file_name} (${bits.filter(Boolean).join(", ")})`);
  }
  for (const a of attachments || []) {
    if (!a) continue;
    const bits = [a.file_type, typeof a.file_size === "number" ? kb(a.file_size) : ""].filter(Boolean);
    out.push(`${a.file_name || "attachment"}${bits.length ? ` (${bits.join(", ")})` : ""}`);
  }
  return out;
}

/** Text the claude.ai server extracted from attached documents (attachments[].extracted_content). */
export function renderAttachmentText(attachments, { toolChars = DEFAULT_TOOL_CHARS } = {}) {
  if (toolChars <= 0) return "";
  const out = [];
  for (const a of attachments || []) {
    if (typeof a?.extracted_content !== "string" || !a.extracted_content.trim()) continue;
    out.push(`**Attached file text: ${a.file_name || "attachment"}**\n\n${fence(clip(a.extracted_content, toolChars * FILE_BODY_FACTOR))}`);
  }
  return out.join("\n\n");
}
