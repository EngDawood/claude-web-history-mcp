// Fake claude.ai: patches global fetch so no network or real keys are needed.
import assert from "node:assert/strict";

export const KEYS = { work: "sk-ant-sid02-WORKKEY", personal: "sk-ant-sid02-PERSKEY", dead: "sk-ant-sid02-DEADKEY" };
const DATA = {
  [KEYS.work]: { org: "org-w", chats: [
    { uuid: "w1", name: "Quarterly report", updated_at: "2026-11-01" },
    { uuid: "w2", name: "MCP design", updated_at: "2026-11-03" },
    { uuid: "w3", name: "تصميم قاعدة بيانات للمشروع", updated_at: "2026-10-20" } ] },
  [KEYS.personal]: { org: "org-p", chats: [
    { uuid: "p1", name: "mcp server for chrome", updated_at: "2026-11-05" } ] },
};
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s });

const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const { headers = {} } = init;
  if (new URL(url).hostname !== "claude.ai") return realFetch(url, init);
  const key = /sessionKey=([^;]+)/.exec(headers.Cookie)[1];
  const d = DATA[key];
  if (!d) return json({ error: "no" }, 403);
  const p = new URL(url).pathname;
  if (p === "/api/organizations") return json([{ uuid: d.org, capabilities: ["chat"] }]);
  const m = /chat_conversations(?:\/(.+))?$/.exec(p);
  if (m && p.includes(d.org)) {
    if (!m[1]) {
      const u = new URL(url);
      const limit = Number(u.searchParams.get("limit") ?? 1000);
      const offset = Number(u.searchParams.get("offset") ?? 0);
      return json(d.chats.slice(offset, offset + limit));
    }
    const c = d.chats.find((x) => x.uuid === m[1]);
    if (!c) return json({}, 404);
    // w1 mirrors the shape of a real payload: files[], thinking summaries, Bash tool_use/tool_result.
    const extra = c.uuid === "w1" ? [
      { sender: "human", text: "", content: [{ type: "text", text: "what does this need?" }],
        attachments: [],
        files: [{ file_kind: "blob", file_name: "student-portfolio.doc", file_uuid: "f1", size_bytes: 20480, download_source: "code_exec", preview_url: "/api/6c456814-e0d8-47cc-9af8-41d5adff8003/files/a4e0c4f6-53cb-4ac4-bd86-da64d04ba59b/preview?v=3" },
                { file_kind: "document", file_name: "brief.pdf", file_uuid: "f2", size_bytes: 3 * 1024 * 1024, document_asset: { url: "u", page_count: 7 } }] },
      { sender: "assistant", text: "", attachments: [], files: [], content: [
        { type: "thinking", thinking: "", summaries: [{ summary: "Analyzing requirements from the document" }] },
        { type: "text", text: "I will read the file." },
        { type: "tool_use", name: "Bash", input: { description: "Convert the .doc to text and print it", command: "antiword student-portfolio.doc\necho done" } },
        { type: "tool_result", name: "Bash", is_error: false,
          content: [{ type: "text", text: "FILE-BODY: Student Achievement Portfolio. " + "x".repeat(300) }, { type: "image", file_uuid: "i1" }],
          file_deliveries: [{ file_uuid: "d1", path: "/mnt/user-data/outputs/تقرير-final.docx" }] },
        { type: "tool_use", name: "artifacts", input: { command: "create", title: "Plan", content: "ARTIFACT-BODY line1\nline2" } },
      ] },
    ] : [];
    const settings = { enabled_web_search: true, enabled_mcp_tools: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`connector-${i}:tool_${i}`, true])) };
    return json({ ...c, settings, chat_messages: [...extra, { sender: "human", text: "hi " + c.name }, { sender: "assistant", text: "Sure — here is a reply about " + c.name + ".\n\nSecond paragraph." }] });
  }
  return json({}, 404);
};

