// Offline test: fakes claude.ai via a patched fetch (no network, no real keys).
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.CLAUDE_WEB_HISTORY_DIR = mkdtempSync(join(tmpdir(), "cwh-"));
delete process.env.CLAUDE_SESSION_KEY;

const KEYS = { work: "sk-ant-sid02-WORKKEY", personal: "sk-ant-sid02-PERSKEY", dead: "sk-ant-sid02-DEADKEY" };
const DATA = {
  [KEYS.work]: { org: "org-w", chats: [
    { uuid: "w1", name: "Quarterly report", updated_at: "2026-11-01" },
    { uuid: "w2", name: "MCP design", updated_at: "2026-11-03" } ] },
  [KEYS.personal]: { org: "org-p", chats: [
    { uuid: "p1", name: "mcp server for chrome", updated_at: "2026-11-05" } ] },
};
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s });

globalThis.fetch = async (url, { headers }) => {
  assert.equal(new URL(url).hostname, "claude.ai");
  const key = /sessionKey=([^;]+)/.exec(headers.Cookie)[1];
  const d = DATA[key];
  if (!d) return json({ error: "no" }, 403);
  const p = new URL(url).pathname;
  if (p === "/api/organizations") return json([{ uuid: d.org, capabilities: ["chat"] }]);
  const m = /chat_conversations(?:\/(.+))?$/.exec(p);
  if (m && p.includes(d.org)) {
    if (!m[1]) return json(d.chats);
    const c = d.chats.find((x) => x.uuid === m[1]);
    if (!c) return json({}, 404);
    return json({ ...c, chat_messages: [{ sender: "human", text: "hi " + c.name }] });
  }
  return json({}, 404);
};

const cred = await import("../credentials.js");
const web = await import("../claude-web.js");

for (const [n, k] of Object.entries(KEYS)) cred.writeKey(n, k);
assert.deepEqual(cred.listAccounts().map((a) => a.name).sort(), ["dead", "personal", "work"]);

// search across accounts, one dead account must not break the rest
const s = await web.searchConversations({ query: "MCP" });
assert.deepEqual(s.hits.map((h) => h.uuid), ["p1", "w2"]);         // newest first, both accounts
assert.equal(s.errors.length, 1);
assert.equal(s.errors[0].account, "dead");

// read without naming the account: found in the right one
const c1 = await web.findConversation("p1");
assert.equal(c1.account, "personal");
assert.match(web.toMarkdown(c1), /account `personal`/);
const c2 = await web.findConversation("w1", "work");
assert.equal(c2.account, "work");
await assert.rejects(() => web.findConversation("nope"), /not found/);
await assert.rejects(() => web.findConversation("w1", "ghost"), /Unknown account/);

// removal
assert.equal(cred.deleteKey("dead"), true);
assert.equal(cred.listAccounts().length, 2);
console.log("all tests passed; key storage:", cred.listAccounts().map((a) => `${a.name}=${a.source}`).join(", "));
