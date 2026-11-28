import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.CLAUDE_WEB_HISTORY_DIR = mkdtempSync(join(tmpdir(), "cwh-ui-"));
delete process.env.CLAUDE_SESSION_KEY;
const { KEYS } = await import("./fake-claude.js");
const { writeKey } = await import("../credentials.js");
const { createUi } = await import("../ui.js");
for (const [n, k] of Object.entries(KEYS)) writeKey(n, k);

const ui = createUi({ port: 0 });
const base = await ui.listen();
const port = new URL(base).port;
const getJson = async (p) => { const r = await fetch(base + p); return [r.status, await r.json()]; };

let [st, j] = await getJson("api/accounts");
assert.deepEqual(j.map((a) => a.name).sort(), ["dead", "personal", "work"]);

[st, j] = await getJson("api/search?q=mcp");
assert.deepEqual(j.items.map((i) => i.uuid), ["p1", "w2"]);
assert.equal(j.errors[0].account, "dead");

[st, j] = await getJson("api/search?q=" + encodeURIComponent("قاعدة") + "&account=work");
assert.deepEqual(j.items.map((i) => i.uuid), ["w3"]);

[st, j] = await getJson("api/conversations?limit=2");
assert.equal(j.items.length, 4);                       // fake ignores limit: 3 work + 1 personal, dead account skipped
assert.equal(j.errors[0].account, "dead");

[st, j] = await getJson("api/conversation?uuid=p1");
assert.equal(j.convo.account, "personal");
assert.match(j.markdown, /# mcp server for chrome/);

[st] = await getJson("api/conversation?uuid=..%2Fx");
assert.equal(st, 400);

[st, j] = await getJson("api/status");
assert.equal(j.find((s) => s.name === "work").ok, true);
assert.equal(j.find((s) => s.name === "dead").ok, false);
assert.ok(!JSON.stringify(j).includes("DEADKEY"));     // never leak keys

// guards: wrong token path, wrong Host header (DNS rebinding)
assert.equal((await fetch(`http://127.0.0.1:${port}/api/accounts`)).status, 404);
const code = await new Promise((resolve) => {
  http.get({ host: "127.0.0.1", port, path: new URL(base).pathname + "api/accounts", headers: { Host: "evil.example" } },
    (r) => { r.resume(); resolve(r.statusCode); });
});
assert.equal(code, 403);
const html = await (await fetch(base)).text();
assert.match(html, /<title>Claude History<\/title>/);

ui.server.close();
console.log("ui tests passed");
