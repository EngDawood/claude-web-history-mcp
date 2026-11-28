#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { writeFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import {
  listConversations,
  searchConversations,
  findConversation,
  forAccounts,
  resolveAccounts,
  toMarkdown,
  getOrgId,
  rawGet,
} from "./claude-web.js";
import { listAccounts, keychainAvailable, redact } from "./credentials.js";

const server = new McpServer({
  name: "claude-web-history",
  version: "0.3.0",
});

const ok = (text) => ({ content: [{ type: "text", text: redact(text) }] });

const fail = (e) => ({
  content: [{ type: "text", text: redact(`Error: ${e.message}`) }],
  isError: true,
});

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
      "Add accounts from a terminal with `node setup.js add <name>`.",
    inputSchema: {},
  },
  async () => {
    const accounts = listAccounts();
    if (accounts.length === 0) {
      return ok("No accounts configured. Run `node setup.js add <name>` in a terminal.");
    }
    return ok(accounts.map((a) => `- ${a.name}  (key in ${a.source})`).join("\n"));
  }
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
  async ({ account, limit, offset }) => {
    try {
      const accounts = resolveAccounts(account);
      const { results, errors } = await forAccounts(accounts, (a) =>
        listConversations(a, { limit, offset })
      );
      const rows = results
        .flat()
        .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
      if (rows.length === 0) return ok("No conversations found." + errorBlock(errors));
      return ok(
        `Found ${rows.length} conversation(s):\n\n${rows.map(fmtRow).join("\n")}` +
          errorBlock(errors)
      );
    } catch (e) {
      return fail(e);
    }
  }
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
  async ({ query, account, max_scan }) => {
    try {
      const { hits, scanned, errors } = await searchConversations({
        query,
        account,
        maxScan: max_scan,
      });
      const head = `Scanned ${scanned} conversation title(s); ${hits.length} match(es).`;
      if (hits.length === 0) return ok(head + errorBlock(errors));
      return ok(`${head}\n\n${hits.map(fmtRow).join("\n")}` + errorBlock(errors));
    } catch (e) {
      return fail(e);
    }
  }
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
      uuid: z.string().describe("Conversation uuid from list/search"),
      account: accountArg,
      include_timestamps: z.boolean().default(false),
      max_chars: z.number().int().min(1000).default(60000)
        .describe("Truncate very long transcripts to keep context manageable"),
      offset: z.number().int().min(0).default(0)
        .describe("Start reading at this character (to page through a long transcript)"),
    },
  },
  async ({ uuid, account, include_timestamps, max_chars, offset }) => {
    try {
      const convo = await findConversation(uuid, account);
      const md = toMarkdown(convo, { includeTimestamps: include_timestamps });
      const end = offset + max_chars;
      let out = md.slice(offset, end);
      if (end < md.length) {
        out +=
          `\n\n_[truncated: showing chars ${offset}-${end} of ${md.length}; ` +
          `${convo.messages.length} messages total. Call again with offset=${end}]_\n`;
      }
      return ok(out);
    } catch (e) {
      return fail(e);
    }
  }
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
      uuid: z.string().describe("Conversation uuid"),
      account: accountArg,
      path: z.string().describe("Destination file path, e.g. ./docs/context/design-chat.md"),
      include_timestamps: z.boolean().default(false),
    },
  },
  async ({ uuid, account, path, include_timestamps }) => {
    try {
      const convo = await findConversation(uuid, account);
      const md = toMarkdown(convo, { includeTimestamps: include_timestamps });
      const abs = resolve(process.cwd(), path);
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, md, "utf8");
      return ok(
        `Saved "${convo.name}" (${convo.messages.length} messages, account ${convo.account}) to ${abs}`
      );
    } catch (e) {
      return fail(e);
    }
  }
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
  async ({ account, raw_path }) => {
    try {
      if (raw_path) {
        const [acc] = resolveAccounts(account);
        const data = await rawGet(acc, raw_path);
        return ok("```json\n" + JSON.stringify(data, null, 2).slice(0, 4000) + "\n```");
      }
      const accounts = resolveAccounts(account);
      const lines = [];
      for (const acc of accounts) {
        try {
          const orgId = await getOrgId(acc);
          const [sample] = await listConversations(acc, { limit: 1 });
          lines.push(
            `✓ ${acc}: org ${orgId}` +
              (sample ? ` · latest "${sample.name}" (${sample.updated_at})` : " · no conversations")
          );
        } catch (e) {
          lines.push(`✗ ${acc}: ${e.message.split("\n")[0]}`);
        }
      }
      if (!keychainAvailable()) lines.push("(OS keychain unavailable — using the 600-mode file)");
      return ok(lines.join("\n"));
    } catch (e) {
      return fail(e);
    }
  }
);

await server.connect(new StdioServerTransport());
