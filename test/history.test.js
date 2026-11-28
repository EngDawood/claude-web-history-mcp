// History module tests: cross the same interface the adapters use. Offline (fake claude.ai).
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.CLAUDE_WEB_HISTORY_DIR = mkdtempSync(join(tmpdir(), "cwh-"));
delete process.env.CLAUDE_SESSION_KEY;
const { KEYS, ORG, FILE, BYTES } = await import("./fake-claude.js");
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

// chat links: bare id, full link (artifact query must not be mistaken for the id), no scheme
const { parseConversationId, inspect } = history;
assert.equal(parseConversationId("p1"), "p1");
assert.equal(parseConversationId("https://claude.ai/chat/6c456814-e0d8-47cc-9af8-41d5adff8003"), "6c456814-e0d8-47cc-9af8-41d5adff8003");
assert.equal(parseConversationId("https://claude.ai/chat/a4e0c4f6-53cb-4ac4-bd86-da64d04ba59b?artifact=2ebac7ee-0196-4606-90a8-9b1d089f31f6"), "a4e0c4f6-53cb-4ac4-bd86-da64d04ba59b");
assert.equal(parseConversationId("claude.ai/chat/abc-123"), "abc-123");
assert.throws(() => parseConversationId("https://evil.example/x y"), /Not a conversation id/);
assert.throws(() => parseConversationId("../../etc"), /Not a conversation id/);
c = await history.read("https://claude.ai/chat/p1?artifact=zzz");
assert.equal(c.convo.account, "personal");

// inspect: structure only, never message text, file names, tool scripts or file bodies
const i = await inspect("https://claude.ai/chat/w1", { account: "work" });
const dump = JSON.stringify(i.shape);
assert.equal(i.account, "work");
for (const secret of ["FILE-BODY", "student-portfolio", "ARTIFACT-BODY", "ATTACHED-TEXT", "antiword", "Quarterly report", "connector-7", "tool_7", "app.js", "report.docx", "page.html", "تقرير", ORG.work, FILE.doc]) {
  assert.ok(!dump.includes(secret), `inspect must not leak "${secret}"`);
}
assert.match(dump, /tool_use/);
assert.match(dump, /"name":"\\"Bash\\"\|\\"create_file\\"\|\\"present_files\\""/);  // tool names shown on tool_use blocks
assert.match(dump, /summaries/);
assert.match(dump, /file_kind/);
assert.match(dump, /extracted_content/);                      // attachment text field is visible, text is not
assert.match(dump, /_map_with_keys":40/);
assert.ok(dump.includes("/api/{uuid}/files/{uuid}/document_pdf"), "URL fields show their pattern");
assert.ok(dump.includes("/mnt/user-data/outputs/{name}.docx"), "file paths show directory + extension only");
await assert.rejects(() => inspect("nope"), /not found/);

// read: the whole conversation, built from the real block shapes
const full = (await history.read("w1", { account: "work" })).markdown;
assert.match(full, /what does this need\?/);
assert.match(full, /student-portfolio\.doc \(blob, 20 KB\)/);                // files[]
assert.match(full, /brief\.pdf \(document, 3\.0 MB, 7 pages\)/);
assert.match(full, /attachment \(pdf, 5 KB\)/);                               // legacy attachment with an empty name
assert.match(full, /\*\*Attached file text: attachment\*\*[\s\S]*ATTACHED-TEXT: the brief says X\./);
assert.match(full, /Thinking: Analyzing requirements from the document/);
assert.match(full, /\*\*Tool: Bash\*\* — Convert the \.doc to text and print it/);
assert.match(full, /```bash\nantiword student-portfolio\.doc\necho done\n```/);
assert.match(full, /FILE-BODY: Student Achievement Portfolio/);               // tool output = the file's text
assert.match(full, /- 1 image\(s\)/);
assert.match(full, /- file: report\.docx \(application\/vnd\.openxmlformats/);  // local_resource
assert.match(full, /- delivered: \/mnt\/user-data\/outputs\/تقرير-final\.docx/);
assert.match(full, /\*\*Tool: create_file\*\* — Creating file/);              // `message` is the label when there is no description
assert.match(full, /ARTIFACT-BODY line1\n/);
assert.ok(full.includes("y".repeat(15000)), "file bodies get a larger cap than tool chatter");
assert.match(full, /- filepaths: \/mnt\/user-data\/outputs\/app\.js/);
assert.match(full, /- source: A useful page <https:\/\/example\.com\/a>/);      // knowledge
assert.ok(!full.includes("Gone"), "missing knowledge entries are skipped");

// toolChars caps bodies; 0 means one line per tool call
const capped = (await history.read("w1", { account: "work", toolChars: 20 })).markdown;
assert.match(capped, /truncated \d+ chars/);
const brief = (await history.read("w1", { account: "work", toolChars: 0 })).markdown;
assert.match(brief, /\*\*Tool: Bash\*\* — Convert the \.doc/);
assert.ok(!brief.includes("antiword") && !brief.includes("FILE-BODY") && !brief.includes("ARTIFACT-BODY") && !brief.includes("ATTACHED-TEXT"));
assert.match(brief, /\*\*Result \(Bash\)\*\* · \d+ chars · 3 items/);

// files: uploads and what Claude produced, merged by file id
const fl = await history.files("w1", { account: "work" });
const byName = Object.fromEntries(fl.files.map((f) => [f.name, f]));
assert.equal(byName["student-portfolio.doc"].origin, "upload");
assert.equal(byName["student-portfolio.doc"].downloadable, true);
assert.equal(byName["تقرير-final.docx"]?.uuid ?? byName["report.docx"].uuid, FILE.out);
assert.equal(fl.files.filter((f) => f.uuid === FILE.out).length, 1, "same file id is listed once");

// getFile: content endpoint first, then the fallback variant; errors say what was tried
let f = await history.getFile("w1", FILE.doc, { account: "work" });
assert.equal(f.data.toString(), BYTES.doc);
assert.equal(f.via, "/api/organizations/{uuid}/files/{uuid}/contents");
f = await history.getFile("https://claude.ai/chat/w1", "brief.pdf");          // by name, account found automatically
assert.equal(f.data.toString(), BYTES.pdf);
assert.equal(f.via, "/api/{uuid}/files/{uuid}/document_pdf");                 // /contents was 404, fell back
f = await history.getFile("w1", "report.docx");
assert.equal(f.data.toString(), BYTES.out);
await assert.rejects(() => history.getFile("w1", FILE.gone), /Could not download[\s\S]*contents: .*404/);
await assert.rejects(() => history.getFile("w1", "nothing-like-this"), /No file matching/);

// file names and paths: never escape the target folder, never overwrite
const { safeName, uniquePath } = await import("../src/core/files.js");
assert.equal(safeName("../../etc/passwd"), "_.._etc_passwd");
assert.equal(safeName("a/b\\c:d?.docx"), "a_b_c_d_.docx");
assert.equal(safeName(""), "file");
assert.equal(safeName("تقرير.docx"), "تقرير.docx");
assert.equal(uniquePath("/out", "a.js", () => false), "/out/a.js");
const taken = new Set(["/out/a.js", "/out/a-1.js"]);
assert.equal(uniquePath("/out", "a.js", (p) => taken.has(p)), "/out/a-2.js");

// health: per account, no key material in the result
const h = await history.health();
assert.equal(h.find((x) => x.name === "work").ok, true);
assert.equal(h.find((x) => x.name === "work").org, ORG.work);
assert.equal(h.find((x) => x.name === "dead").ok, false);
assert.ok(!JSON.stringify(h).includes("KEY"));

// replacing a key must not serve the old org from cache
writeKey("work", KEYS.personal);
assert.equal((await history.health({ account: "work" }))[0].org, ORG.personal);

deleteKey("dead");
assert.equal((await history.health()).length, 2);
console.log("history tests passed");
