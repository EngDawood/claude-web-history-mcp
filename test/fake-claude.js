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
    const extra = c.uuid === "w1" ? [{
      sender: "assistant",
      content: [
        { type: "text", text: "SECRET-TEXT here" },
        { type: "tool_use", name: "artifacts", input: { command: "create", content: "SECRET-ARTIFACT-BODY" } },
        { type: "tool_result", content: [{ type: "text", text: "SECRET-RESULT" }] },
      ],
      attachments: [{ file_name: "SECRET-NAME.pdf", file_type: "pdf", extracted_content: "SECRET-FILE-TEXT" }],
    }] : [];
    return json({ ...c, chat_messages: [...extra, { sender: "human", text: "hi " + c.name }, { sender: "assistant", text: "Sure — here is a reply about " + c.name + ".\n\nSecond paragraph." }] });
  }
  return json({}, 404);
};

