/**
 * Turn a message's raw content blocks and files into readable markdown.
 * Shapes come from a real claude.ai payload (see `inspect`): content[] blocks of
 * type text / thinking / tool_use / tool_result / image, and message.files[].
 *
 * `toolChars` caps each tool input/output body; 0 means "brief": one line per tool call.
 */

export const DEFAULT_TOOL_CHARS = 8000;

const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}\n… [truncated ${s.length - n} chars]` : s);
const fence = (s, lang = "") => {
  const f = s.includes("```") ? "~~~~" : "```";
  return `${f}${lang}\n${s}\n${f}`;
};
const isShort = (v) => v.length <= 100 && !v.includes("\n");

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
  const label = typeof input.description === "string" ? ` — ${input.description}` : "";
  const out = [`**Tool: ${b.name || "?"}**${label}`];
  if (toolChars <= 0) return out[0];
  for (const [k, v] of Object.entries(input)) {
    if (k === "description") continue;
    if (typeof v === "string") {
      if (isShort(v)) out.push(`- ${k}: ${v}`);
      else out.push(`${k}:\n${fence(clip(v, toolChars), k === "command" && b.name === "Bash" ? "bash" : "")}`);
    } else if (Array.isArray(v) && v.every((x) => typeof x === "string")) {
      out.push(`- ${k}: ${v.join(", ")}`);
    } else if (v !== null && v !== undefined) {
      out.push(`- ${k}: ${clip(JSON.stringify(v), 200)}`);
    }
  }
  return out.join("\n\n");
}

function toolResult(b, toolChars) {
  const parts = Array.isArray(b.content) ? b.content : typeof b.content === "string" ? [{ type: "text", text: b.content }] : [];
  const texts = parts.filter((p) => p?.type === "text").map((p) => p.text || "");
  const images = parts.filter((p) => p?.type === "image").length;
  const delivered = (b.file_deliveries || []).map((f) => f.path).filter(Boolean);
  const body = texts.join("\n");

  const notes = [];
  if (images) notes.push(`${images} image(s)`);
  if (delivered.length) notes.push(`delivered: ${delivered.join(", ")}`);
  const head = `**Result${b.name ? ` (${b.name})` : ""}${b.is_error ? " — error" : ""}**`;

  if (toolChars <= 0) {
    return [head, body ? `${body.length} chars` : "", ...notes].filter(Boolean).join(" · ");
  }
  const lines = [head + (notes.length ? ` · ${notes.join(" · ")}` : "")];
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

const kb = (n) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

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
    if (a?.file_name) out.push(a.file_name);
  }
  return out;
}
