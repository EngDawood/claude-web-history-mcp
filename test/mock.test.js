// Offline test: fakes claude.ai via a patched fetch (no network, no real keys).
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.CLAUDE_WEB_HISTORY_DIR = mkdtempSync(join(tmpdir(), "cwh-"));
delete process.env.CLAUDE_SESSION_KEY;

import { KEYS } from "./fake-claude.js";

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
