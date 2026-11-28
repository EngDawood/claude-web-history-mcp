import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.CLAUDE_WEB_HISTORY_DIR = mkdtempSync(join(tmpdir(), "cwh-ui-"));
delete process.env.CLAUDE_SESSION_KEY;
const { KEYS, FILE, BYTES } = await import("./fake-claude.js");
const { writeKey } = await import("../src/core/credentials.js");
const { createUi } = await import("../src/ui/server.js");
for (const [n, k] of Object.entries(KEYS)) writeKey(n, k);

const NEWKEY = "sk-ant-sid02-NEWKEYVALUE";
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
assert.equal(j.items.length, 3);                       // 2 work + 1 personal; dead account skipped
assert.equal(j.errors[0].account, "dead");

[st, j] = await getJson("api/conversation?uuid=p1");
assert.equal(j.convo.account, "personal");
assert.match(j.markdown, /# mcp server for chrome/);

[st] = await getJson("api/conversation?uuid=..%2Fx");
assert.equal(st, 400);

// a pasted chat link works the same as an id
[st, j] = await getJson("api/conversation?uuid=" + encodeURIComponent("https://claude.ai/chat/p1?artifact=zzz"));
assert.equal(j.convo.account, "personal");

// raw structure: field names only
[st, j] = await getJson("api/inspect?uuid=w1&account=work");
assert.equal(st, 200);
assert.ok(!JSON.stringify(j).includes("FILE-BODY"));
assert.ok(j.shape.chat_messages);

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

// ---- files: list and download ----
[st, j] = await getJson("api/files?uuid=w1&account=work");
assert.equal(st, 200);
assert.ok(j.files.some((f) => f.uuid === FILE.out && f.downloadable));

let r = await fetch(base + `api/file?uuid=w1&account=work&file=${FILE.doc}`);
assert.equal(r.status, 200);
assert.equal(await r.text(), BYTES.doc);
assert.match(r.headers.get("content-disposition"), /^attachment; filename\*=UTF-8''student-portfolio\.doc$/);

// active content is neutralised: forced download, no html type, sandboxed
r = await fetch(base + `api/file?uuid=w1&account=work&file=${FILE.html}`);
assert.equal(r.status, 200);
assert.equal(r.headers.get("content-type"), "application/octet-stream");
assert.equal(r.headers.get("content-security-policy"), "sandbox");
assert.match(r.headers.get("content-disposition"), /^attachment/);

r = await fetch(base + `api/file?uuid=w1&account=work&file=${FILE.gone}`);
assert.ok(!r.ok);
assert.match((await r.json()).error, /Could not download/);
assert.equal((await fetch(base + "api/file?uuid=w1&account=work")).status, 400);          // no file given
assert.equal((await fetch(base + "api/file?uuid=..%2Fx&file=" + FILE.doc)).status, 400);   // bad conversation ref

// ---- account management over POST/DELETE ----
const origin = `http://127.0.0.1:${port}`;
const send = (method, path, body, headers = {}) =>
  fetch(base + path, { method, headers: { "Content-Type": "application/json", Origin: origin, ...headers },
                       body: body === undefined ? undefined : JSON.stringify(body) });

// cross-site / missing Origin is refused, and nothing is stored
assert.equal((await send("POST", "api/accounts", { name: "x", key: NEWKEY }, { Origin: "http://evil.example" })).status, 403);
assert.equal((await fetch(base + "api/accounts", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 403);
// wrong content type, bad name, reserved name, junk key
assert.equal((await send("POST", "api/accounts", { name: "x", key: NEWKEY }, { "Content-Type": "text/plain" })).status, 415);
assert.equal((await send("POST", "api/accounts", { name: "bad name!", key: NEWKEY })).status, 400);
assert.equal((await send("POST", "api/accounts", { name: "env", key: NEWKEY })).status, 400);
assert.equal((await send("POST", "api/accounts", { name: "x", key: "not-a-key" })).status, 400);
assert.equal((await send("POST", "api/accounts", { name: "x", key: "k".repeat(9000) })).status, 413);

// add: saved even though the fake rejects this key; result says so; key never echoed
let res = await send("POST", "api/accounts", { name: "fresh", key: NEWKEY });
j = await res.json();
assert.equal(res.status, 200);
assert.equal(j.health.ok, false);
assert.equal(j.replaced, false);
assert.ok(!JSON.stringify(j).includes("NEWKEYVALUE"));
assert.ok((await getJson("api/accounts"))[1].some((a) => a.name === "fresh"));

// replace with a working key: now healthy
res = await send("POST", "api/accounts", { name: "fresh", key: KEYS.personal });
j = await res.json();
assert.equal(j.replaced, true);
assert.equal(j.health.ok, true);

// remove; env cannot be removed; unknown -> 404
assert.equal((await send("DELETE", "api/accounts?name=fresh")).status, 200);
assert.equal((await send("DELETE", "api/accounts?name=fresh")).status, 404);
assert.equal((await send("DELETE", "api/accounts?name=env")).status, 400);

ui.server.close();
console.log("ui tests passed");
