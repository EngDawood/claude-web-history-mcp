#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { writeFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import * as history from "../core/history.js";
import { uniquePath } from "../core/files.js";
import { listAccounts, keychainAvailable, redact } from "../core/credentials.js";

const server = new McpServer({
  name: "claude-web-history",
  version: "0.4.0",
});

const ok = (text) => ({ content: [{ type: "text", text: redact(text) }] });

/** Adapter helper: run a handler, turn a thrown error into an MCP error result. */
const run = (handler) => async (args) => {
  try {
    return await handler(args);
  } catch (e) {
    return {
      content: [{ type: "text", text: redact(`Error: ${e.message}`) }],
      isError: true,
    };
  }
};

const accountArg = z
  .string()
  .optional()
  .describe("Account name (see list_web_accounts). Omit to use all accounts.");

const errorBlock = (errors) =>
  errors.length
    ? `\n\n⚠ Some accounts failed:\n` +
      errors.map((e) => `- ${e.account}: ${e.message.split("\n")[0]}`).join("\n")
    : "";

const fmtRow = (r) =>
  `- **${r.name}**\n  account: \`${r.account}\`  ·  uuid: \`${r.uuid}\`  ·  updated: ${r.updated_at}` +
  (r.project ? `  ·  project: ${r.project}` : "");

/* ------------------------------------------------------------ accounts ---- */
server.registerTool(
  "list_web_accounts",
  {
    title: "List configured claude.ai accounts",
    description:
      "List the claude.ai accounts this server can read (names only, never keys). " +
      "Add accounts with `npm run setup -- add <name>` or in the web UI (`npm run ui`).",
    inputSchema: {},
  },
  run(async () => {
    const accounts = listAccounts();
    if (accounts.length === 0) {
      return ok("No accounts configured. Run `npm run setup -- add <name>` in a terminal.");
    }
    return ok(accounts.map((a) => `- ${a.name}  (key in ${a.source})`).join("\n"));
  })
);

/* ---------------------------------------------------------------- list ---- */
server.registerTool(
  "list_web_conversations",
  {
    title: "List claude.ai conversations",
    description:
      "List recent conversations (newest first) from one claude.ai account, or " +
      "merged from all accounts when `account` is omitted. Use " +
      "read_web_conversation to pull one in.",
    inputSchema: {
      account: accountArg,
      limit: z.number().int().min(1).max(100).default(30)
        .describe("How many conversations per account"),
      offset: z.number().int().min(0).default(0).describe("Pagination offset"),
    },
  },
  run(async ({ account, limit, offset }) => {
    const { items, errors } = await history.list({ account, limit, offset });
    if (items.length === 0) return ok("No conversations found." + errorBlock(errors));
    return ok(
      `Found ${items.length} conversation(s):\n\n${items.map(fmtRow).join("\n")}` +
        errorBlock(errors)
    );
  })
);

/* -------------------------------------------------------------- search ---- */
server.registerTool(
  "search_web_conversations",
  {
    title: "Search claude.ai conversation titles",
    description:
      "Case-insensitive search over conversation TITLES across all configured " +
      "accounts (or one). Titles only — it does not search message text. " +
      "Scans the most recent `max_scan` conversations per account.",
    inputSchema: {
      query: z.string().min(1).describe("Text to look for in titles"),
      account: accountArg,
      max_scan: z.number().int().min(20).max(2000).default(300)
        .describe("Max conversations to scan per account (newest first)"),
    },
  },
  run(async ({ query, account, max_scan }) => {
    const { items, scanned, errors } = await history.search({
      query,
      account,
      maxScan: max_scan,
    });
    const head = `Scanned ${scanned} conversation title(s); ${items.length} match(es).`;
    if (items.length === 0) return ok(head + errorBlock(errors));
    return ok(`${head}\n\n${items.map(fmtRow).join("\n")}` + errorBlock(errors));
  })
);

/* ---------------------------------------------------------------- read ---- */
server.registerTool(
  "read_web_conversation",
  {
    title: "Read a claude.ai conversation",
    description:
      "Fetch the full transcript of one claude.ai conversation as markdown. " +
      "If `account` is omitted, every account is tried until one owns the uuid.",
    inputSchema: {
      uuid: z.string().describe("Conversation uuid from list/search, or a full claude.ai/chat/... link"),
      account: accountArg,
      include_timestamps: z.boolean().default(false),
      tool_chars: z.number().int().min(0).default(8000)
        .describe("Max chars kept per tool input/output (scripts, command output). 0 = one line per tool call"),
      max_chars: z.number().int().min(1000).default(60000)
        .describe("Truncate very long transcripts to keep context manageable"),
      offset: z.number().int().min(0).default(0)
        .describe("Start reading at this character (to page through a long transcript)"),
    },
  },
  run(async ({ uuid, account, include_timestamps, tool_chars, max_chars, offset }) => {
    const { convo, markdown } = await history.read(uuid, {
      account,
      includeTimestamps: include_timestamps,
      toolChars: tool_chars,
    });
    const end = offset + max_chars;
    let out = markdown.slice(offset, end);
    if (end < markdown.length) {
      out +=
        `\n\n_[truncated: showing chars ${offset}-${end} of ${markdown.length}; ` +
        `${convo.messages.length} messages total. Call again with offset=${end}]_\n`;
    }
    return ok(out);
  })
);

/* ---------------------------------------------------------------- save ---- */
server.registerTool(
  "save_web_conversation",
  {
    title: "Save a claude.ai conversation to a file",
    description:
      "Fetch a claude.ai conversation and write it to disk as markdown — useful for " +
      "parking it in the repo (e.g. docs/context/) so it persists across sessions.",
    inputSchema: {
      uuid: z.string().describe("Conversation uuid or a full claude.ai/chat/... link"),
      account: accountArg,
      path: z.string().describe("Destination file path, e.g. ./docs/context/design-chat.md"),
      include_timestamps: z.boolean().default(false),
    },
  },
  run(async ({ uuid, account, path, include_timestamps }) => {
    const { convo, markdown } = await history.read(uuid, {
      account,
      includeTimestamps: include_timestamps,
    });
    const abs = resolve(process.cwd(), path);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, markdown, "utf8");
    return ok(
      `Saved "${convo.name}" (${convo.messages.length} messages, account ${convo.account}) to ${abs}`
    );
  })
);

/* --------------------------------------------------------------- files ---- */
const fmtSize = (n) => (typeof n === "number" ? (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`) : "");

server.registerTool(
  "list_web_files",
  {
    title: "List the files of a claude.ai conversation",
    description:
      "List the files in a conversation: what you uploaded and what Claude produced (docx, code, images...). " +
      "Use save_web_file to download one.",
    inputSchema: {
      uuid: z.string().describe("Conversation uuid or a full claude.ai/chat/... link"),
      account: accountArg,
    },
  },
  run(async ({ uuid, account }) => {
    const r = await history.files(uuid, { account });
    if (r.files.length === 0) return ok(`No files in "${r.name}" (account ${r.account}).`);
    const lines = r.files.map(
      (f) =>
        `- **${f.name || "(unnamed)"}** · ${[f.kind, fmtSize(f.size), f.origin].filter(Boolean).join(" · ")}` +
        (f.downloadable ? `\n  id: \`${f.uuid}\`` : "\n  (no download id; exists only in the chat text)")
    );
    return ok(`${r.files.length} file(s) in "${r.name}" (account ${r.account}):\n\n${lines.join("\n")}`);
  })
);

server.registerTool(
  "save_web_file",
  {
    title: "Download a conversation's file to disk",
    description:
      "Download one file from a claude.ai conversation (an upload, or something Claude produced) and save it " +
      "under `dir`. `file` is its id from list_web_files, or part of its name. Never overwrites: a number is added.",
    inputSchema: {
      uuid: z.string().describe("Conversation uuid or a full claude.ai/chat/... link"),
      file: z.string().describe("File id or (part of) its name"),
      dir: z.string().default("./claude-files").describe("Folder to save into"),
      account: accountArg,
    },
  },
  run(async ({ uuid, file, dir, account }) => {
    const f = await history.getFile(uuid, file, { account });
    const folder = resolve(process.cwd(), dir);
    await mkdir(folder, { recursive: true });
    const target = uniquePath(folder, f.name);
    await writeFile(target, f.data);
    return ok(`Saved ${f.data.length} bytes to ${target}\n(account ${f.account}, via ${f.via}, ${f.contentType})`);
  })
);

/* ------------------------------------------------------------- inspect ---- */
server.registerTool(
  "inspect_web_conversation",
  {
    title: "Inspect a conversation's raw structure",
    description:
      "Show the field names, types and sizes of a conversation's raw payload (attachments, " +
      "artifacts, tool blocks...) WITHOUT any message text. Use it to see what data exists " +
      "before asking for more of it.",
    inputSchema: {
      uuid: z.string().describe("Conversation uuid or a full claude.ai/chat/... link"),
      account: accountArg,
    },
  },
  run(async ({ uuid, account }) => {
    const { account: acc, shape } = await history.inspect(uuid, { account });
    return ok(`account: ${acc}\n\n\`\`\`json\n${JSON.stringify(shape, null, 2)}\n\`\`\``);
  })
);

/* --------------------------------------------------------------- debug ---- */
server.registerTool(
  "debug_connection",
  {
    title: "Debug the claude.ai connection",
    description:
      "Check whether each account's session key works and which org id resolves. " +
      "Optionally hit a raw API path (needs `account`) to inspect its shape when an endpoint changes.",
    inputSchema: {
      account: accountArg,
      raw_path: z.string().optional()
        .describe("Optional raw path, e.g. /api/organizations"),
    },
  },
  run(async ({ account, raw_path }) => {
    if (raw_path) {
      const data = await history.raw(account, raw_path);
      return ok("```json\n" + JSON.stringify(data, null, 2).slice(0, 4000) + "\n```");
    }
    const lines = (await history.health({ account })).map((h) =>
      h.ok
        ? `✓ ${h.name}: org ${h.org}` + (h.latest ? ` · latest "${h.latest}"` : " · no conversations")
        : `✗ ${h.name}: ${h.error}`
    );
    if (!keychainAvailable()) lines.push("(OS keychain not in use — keys are in the 600-mode file)");
    return ok(lines.join("\n"));
  })
);

await server.connect(new StdioServerTransport());
