/**
 * Thin client for claude.ai's internal (undocumented) conversation endpoints,
 * with support for several accounts.
 *
 * These are NOT a public API — they're the same ones the web UI calls. They can
 * change without notice. If something breaks, the EP block below is where to look.
 */

import { createHash } from "node:crypto";
import { readKey, redact } from "./credentials.js";

const BASE = process.env.CLAUDE_WEB_BASE || "https://claude.ai";

// ---- endpoint shapes (edit here if Anthropic changes them) -------------------
const EP = {
  organizations: () => `/api/organizations`,
  conversations: (orgId, limit, offset) =>
    `/api/organizations/${orgId}/chat_conversations?limit=${limit}&offset=${offset}`,
  conversation: (orgId, uuid) =>
    `/api/organizations/${orgId}/chat_conversations/${uuid}?tree=True&rendering_mode=messages&render_all_tools=true`,
};
// -----------------------------------------------------------------------------

/** Hard guard: this server must never talk to anywhere but claude.ai. */
const ALLOWED_HOSTS = new Set(["claude.ai", "www.claude.ai"]);

export class SessionExpiredError extends Error {
  constructor(msg, account) {
    super(msg);
    this.name = "SessionExpiredError";
    this.account = account;
  }
}

export class HttpError extends Error {
  constructor(msg, status) {
    super(msg);
    this.name = "HttpError";
    this.status = status;
  }
}

function requireKey(account) {
  const found = readKey(account);
  if (!found) {
    throw new SessionExpiredError(
      `No session key stored for account "${account}". ` +
        `Run \`npm run setup -- add ${account}\`.`,
      account
    );
  }
  return found.key;
}

async function api(account, path) {
  const url = new URL(`${BASE}${path}`);
  if (!ALLOWED_HOSTS.has(url.hostname)) {
    throw new Error(
      `Refusing to send credentials to ${url.hostname}. Only claude.ai is allowed.`
    );
  }

  const res = await fetch(url, {
    headers: {
      Cookie: `sessionKey=${requireKey(account)}`,
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent":
        process.env.CLAUDE_WEB_UA ||
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
          "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      Referer: `${BASE}/chats`,
      Origin: BASE,
    },
    redirect: "manual",
  });

  const body = redact(await res.text());
  const fix = `Run \`npm run setup -- add ${account}\` with a fresh key.`;

  if (res.status >= 300 && res.status < 400) {
    throw new SessionExpiredError(
      `[${account}] claude.ai redirected to a login page — session key expired. ${fix}`,
      account
    );
  }

  if (res.status === 401 || res.status === 403) {
    throw new SessionExpiredError(
      `[${account}] claude.ai rejected the session key (HTTP ${res.status}). ` +
        `It has most likely expired (or Cloudflare blocked the request). ${fix}`,
      account
    );
  }

  if (!res.ok) {
    let hint = "";
    if (res.status === 404) {
      hint =
        "\nThe endpoint may have moved. Open claude.ai with DevTools > Network, " +
        "click through your chat list, and compare against the EP block in claude-web.js.";
    } else if (res.status === 429) {
      hint = "\nRate limited — wait a bit before retrying.";
    }
    throw new HttpError(
      `[${account}] claude.ai returned ${res.status} for ${path}${hint}\n${body.slice(0, 400)}`,
      res.status
    );
  }

  try {
    return JSON.parse(body);
  } catch {
    throw new SessionExpiredError(
      `[${account}] Expected JSON but got something else — almost always an HTML ` +
        `login page, meaning the session is invalid. ${fix}`,
      account
    );
  }
}

// Keyed by account + a fingerprint of its key, so replacing a key never serves a stale org.
const orgCache = new Map();
const cacheKey = (account) =>
  `${account}:${createHash("sha256").update(readKey(account)?.key ?? "").digest("hex").slice(0, 16)}`;

/** Resolve the organization UUID for an account (cached). */
export async function getOrgId(account) {
  if (account === "env" && process.env.CLAUDE_ORG_ID) return process.env.CLAUDE_ORG_ID;
  const ck = cacheKey(account);
  if (orgCache.has(ck)) return orgCache.get(ck);

  const orgs = await api(account, EP.organizations());
  if (!Array.isArray(orgs) || orgs.length === 0) {
    throw new Error(`[${account}] No organizations returned for this session.`);
  }
  const chatOrg =
    orgs.find((o) =>
      (o.capabilities || []).some((c) => c === "chat" || c === "claude_pro")
    ) || orgs[0];
  orgCache.set(ck, chatOrg.uuid);
  return chatOrg.uuid;
}

/** List conversations for ONE account, newest first. */
export async function listConversations(account, { limit = 30, offset = 0 } = {}) {
  const orgId = await getOrgId(account);
  const data = await api(account, EP.conversations(orgId, limit, offset));
  const rows = Array.isArray(data) ? data : data.conversations || [];
  return rows.map((c) => ({
    account,
    uuid: c.uuid,
    name: c.name || "(untitled)",
    updated_at: c.updated_at,
    created_at: c.created_at,
    project: c.project?.name || c.project_uuid || null,
    model: c.model || null,
  }));
}

/** Fetch a single conversation (with all messages) from one account. */
export async function getConversationRaw(account, uuid) {
  const orgId = await getOrgId(account);
  return api(account, EP.conversation(orgId, uuid));
}

export async function getConversation(account, uuid) {
  const data = await getConversationRaw(account, uuid);

  const messages = (data.chat_messages || []).map((m) => {
    // Newer payloads put text in content[] blocks; older ones in .text
    let text = "";
    if (Array.isArray(m.content)) {
      text = m.content
        .map((block) => {
          if (block.type === "text") return block.text || "";
          if (block.type === "thinking") return null;
          if (block.type === "tool_use") return `\n[tool_use: ${block.name}]\n`;
          if (block.type === "tool_result") return `\n[tool_result]\n`;
          return null;
        })
        .filter(Boolean)
        .join("\n");
    }
    if (!text) text = m.text || "";

    return {
      sender: m.sender === "human" ? "Human" : "Assistant",
      text,
      created_at: m.created_at,
      attachments: (m.attachments || []).map((a) => a.file_name).filter(Boolean),
    };
  });

  return {
    account,
    uuid: data.uuid,
    name: data.name || "(untitled)",
    created_at: data.created_at,
    updated_at: data.updated_at,
    model: data.model || null,
    messages,
  };
}

/** Render a conversation as markdown suitable for dropping into context. */
export function toMarkdown(convo, { includeTimestamps = false } = {}) {
  const head = [
    `# ${convo.name}`,
    ``,
    `> claude.ai conversation \`${convo.uuid}\` · account \`${convo.account}\``,
    `> last updated ${convo.updated_at}${convo.model ? ` · model ${convo.model}` : ""}`,
    ``,
    `---`,
    ``,
  ].join("\n");

  const body = convo.messages
    .map((m) => {
      const stamp = includeTimestamps && m.created_at ? ` _(${m.created_at})_` : "";
      const files = m.attachments.length
        ? `\n\n_attachments: ${m.attachments.join(", ")}_`
        : "";
      return `## ${m.sender}${stamp}\n\n${m.text}${files}`;
    })
    .join("\n\n---\n\n");

  return head + body + "\n";
}

/** Raw passthrough for debugging when an endpoint shape changes. */
export async function rawGet(account, path) {
  return api(account, path);
}
