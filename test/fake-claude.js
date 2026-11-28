// Fake claude.ai: patches global fetch so no network or real keys are needed.
// The w1 conversation mirrors real payload shapes (see `inspect`): files[], attachments[] with
// extracted text, thinking summaries, Bash/create_file tool calls, local_resource, knowledge.
export const KEYS = { work: "sk-ant-sid02-WORKKEY", personal: "sk-ant-sid02-PERSKEY", dead: "sk-ant-sid02-DEADKEY" };
export const ORG = { work: "11111111-1111-4111-8111-111111111111", personal: "22222222-2222-4222-8222-222222222222" };
export const FILE = {
  doc: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",   // upload (blob): served by /contents
  pdf: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",   // upload (document): /contents is 404, only /document_pdf works
  out: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",   // produced by Claude: served by /contents
  html: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",  // served as text/html (must never run from the UI origin)
  gone: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",  // not served at all
};
export const BYTES = { doc: "DOC-BYTES", pdf: "%PDF-fake", out: "DOCX-BYTES", html: "<script>alert(1)</script>" };

const DATA = {
  [KEYS.work]: { org: ORG.work, chats: [
    { uuid: "w1", name: "Quarterly report", updated_at: "2026-11-01" },
    { uuid: "w2", name: "MCP design", updated_at: "2026-11-03" },
    { uuid: "w3", name: "تصميم قاعدة بيانات للمشروع", updated_at: "2026-10-20" } ] },
  [KEYS.personal]: { org: ORG.personal, chats: [
    { uuid: "p1", name: "mcp server for chrome", updated_at: "2026-11-05" } ] },
};
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s });

const OFFICE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

function w1Messages() {
  return [
    { sender: "human", text: "", content: [{ type: "text", text: "what does this need?" }],
      attachments: [{ id: "a1", file_name: "", file_size: 5000, file_type: "pdf", extracted_content: "ATTACHED-TEXT: the brief says X." }],
      files: [
        { file_kind: "blob", file_name: "student-portfolio.doc", file_uuid: FILE.doc, size_bytes: 20480 },
        { file_kind: "document", file_name: "brief.pdf", file_uuid: FILE.pdf, size_bytes: 3 * 1024 * 1024, document_asset: { url: `/api/${ORG.work}/files/${FILE.pdf}/document_pdf`, page_count: 7 } },
        { file_kind: "blob", file_name: "page.html", file_uuid: FILE.html, size_bytes: 30 },
        { file_kind: "blob", file_name: "lost.bin", file_uuid: FILE.gone, size_bytes: 1 },
      ] },
    { sender: "assistant", text: "", attachments: [], files: [], content: [
      { type: "thinking", thinking: "", summaries: [{ summary: "Analyzing requirements from the document" }] },
      { type: "text", text: "I will read the file." },
      { type: "tool_use", name: "Bash", input: { description: "Convert the .doc to text and print it", command: "antiword student-portfolio.doc\necho done" } },
      { type: "tool_result", name: "Bash", is_error: false,
        content: [
          { type: "text", text: "FILE-BODY: Student Achievement Portfolio. " + "x".repeat(300) },
          { type: "image", file_uuid: "i1" },
          { type: "local_resource", file_path: "/mnt/user-data/outputs/report.docx", name: "report.docx", mime_type: OFFICE, uuid: FILE.out },
        ],
        file_deliveries: [{ file_uuid: FILE.out, path: "/mnt/user-data/outputs/تقرير-final.docx" }] },
      { type: "tool_use", name: "create_file", message: "Creating file", input: { path: "/mnt/user-data/outputs/app.js", file_text: "ARTIFACT-BODY line1\n" + "y".repeat(20000) } },
      { type: "tool_use", name: "present_files", input: { filepaths: ["/mnt/user-data/outputs/app.js"] } },
      { type: "tool_result", name: "web_search", content: [
        { type: "knowledge", title: "A useful page", url: "https://example.com/a", metadata: { site_domain: "example.com" } },
        { type: "knowledge", title: "Gone", url: "https://example.com/b", is_missing: true },
      ] },
    ] },
  ];
}

const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const { headers = {} } = init;
  if (new URL(url).hostname !== "claude.ai") return realFetch(url, init);
  const key = /sessionKey=([^;]+)/.exec(headers.Cookie)[1];
  const d = DATA[key];
  if (!d) return json({ error: "no" }, 403);
  const p = new URL(url).pathname;
  if (p === "/api/organizations") return json([{ uuid: d.org, capabilities: ["chat"] }]);

  // file endpoints: /api/organizations/{org}/files/{id}/contents and /api/{org}/files/{id}/{variant}
  const fm = /^\/api\/(?:organizations\/)?([0-9a-f-]{36})\/files\/([0-9a-f-]{36})\/(\w+)$/.exec(p);
  if (fm) {
    const [, org, id, variant] = fm;
    if (org !== d.org) return json({}, 404);
    const name = Object.keys(FILE).find((k) => FILE[k] === id);
    const served = (name === "doc" || name === "out" || name === "html") ? variant === "contents"
                 : name === "pdf" ? variant === "document_pdf" : false;
    if (!served) return json({ error: "not found" }, 404);
    return new Response(Buffer.from(BYTES[name]), { status: 200, headers: { "content-type": name === "html" ? "text/html" : "application/octet-stream" } });
  }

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
    const extra = c.uuid === "w1" ? w1Messages() : [];
    const settings = { enabled_web_search: true, enabled_mcp_tools: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`connector-${i}:tool_${i}`, true])) };
    return json({ ...c, settings, chat_messages: [...extra, { sender: "human", text: "hi " + c.name }, { sender: "assistant", text: "Sure — here is a reply about " + c.name + ".\n\nSecond paragraph." }] });
  }
  return json({}, 404);
};
