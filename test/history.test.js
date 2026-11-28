// History module tests: cross the same interface the adapters use. Offline (fake claude.ai).
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.CLAUDE_WEB_HISTORY_DIR = mkdtempSync(join(tmpdir(), "cwh-"));
delete process.env.CLAUDE_SESSION_KEY;
const { KEYS } = await import("./fake-claude.js");
const { writeKey, deleteKey } = await import("../src/core/credentials.js");
const history = await import("../src/core/history.js");

// no accounts yet: configuration mistake throws
await assert.rejects(() => history.list(), /No accounts configured/);

for (const [n, k] of Object.entries(KEYS)) writeKey(n, k);

// list: merged newest-first; the dead account is reported, not thrown
let r = await history.list();
assert.deepEqual(r.items.map((i) => i.uuid), ["p1", "w2", "w1", "w3"]);
assert.deepEqual(r.errors.map((e) => e.account), ["dead"]);

// list honours limit/offset per account
r = await history.list({ account: "work", limit: 1, offset: 1 });
assert.deepEqual(r.items.map((i) => i.uuid), ["w2"]);

// unknown account throws
await assert.rejects(() => history.list({ account: "ghost" }), /Unknown account "ghost"/);

// search: across accounts, Arabic works, one dead account does not hide the rest
let s = await history.search({ query: "MCP" });
assert.deepEqual(s.items.map((i) => i.uuid), ["p1", "w2"]);
assert.equal(s.errors[0].account, "dead");
assert.equal(s.scanned, 4);
s = await history.search({ query: "قاعدة", account: "work" });
assert.deepEqual(s.items.map((i) => i.uuid), ["w3"]);

// read: finds the owning account without being told; markdown carries the account
let c = await history.read("p1");
assert.equal(c.convo.account, "personal");
assert.match(c.markdown, /account `personal`/);
c = await history.read("w1", { account: "work", includeTimestamps: true });
assert.equal(c.convo.account, "work");
await assert.rejects(() => history.read("nope"), /not found/);

// health: per account, no key material in the result
const h = await history.health();
assert.equal(h.find((x) => x.name === "work").ok, true);
assert.equal(h.find((x) => x.name === "work").org, "org-w");
assert.equal(h.find((x) => x.name === "dead").ok, false);
assert.ok(!JSON.stringify(h).includes("KEY"));

// replacing a key must not serve the old org from cache
writeKey("work", KEYS.personal);
assert.equal((await history.health({ account: "work" }))[0].org, "org-p");

deleteKey("dead");
assert.equal((await history.health()).length, 2);
console.log("history tests passed");
