/**
 * History module: the one place that knows how several claude.ai accounts are
 * queried together. Adapters (MCP server, web UI, setup CLI) call these
 * functions and only format the results.
 *
 *   list(...)    -> { items, errors }          merged across accounts, newest first
 *   search(...)  -> { items, scanned, errors } title search across accounts
 *   read(...)    -> { convo, markdown }        one full conversation (id or chat link)
 *   inspect(...) -> { account, shape }         payload field names/types, no text
 *   files(...)   -> { files }                  uploads and files Claude produced
 *   getFile(...) -> { name, contentType, data } one file's bytes
 *   health(...)  -> [{ name, source, ok, org, latest, error }]
 *   raw(...)     -> parsed JSON                debugging passthrough
 *
 * Fan-out calls never throw for one bad account: that account's failure comes
 * back in `errors` and the others still return. Configuration mistakes (no
 * accounts, unknown account name) throw.
 */

import { listAccounts } from "./credentials.js";
import { describeShape } from "./shape.js";
import { collectFiles, downloadCandidates, safeName } from "./files.js";
import {
  listConversations,
  getConversation,
  getConversationRaw,
  getBinary,
  getOrgId,
  toMarkdown,
  rawGet,
  HttpError,
  SessionExpiredError,
} from "./claude-web.js";

const byNewest = (a, b) => String(b.updated_at).localeCompare(String(a.updated_at));
const firstLine = (e) => (e?.message || String(e)).split("\n")[0];

/** Which accounts a call applies to: the named one, or all. */
function resolveAccounts(account) {
  const all = listAccounts().map((a) => a.name);
  if (all.length === 0) {
    throw new SessionExpiredError(
      "No accounts configured. Run `npm run setup -- add <name>` to add one."
    );
  }
  if (!account) return all;
  if (!all.includes(account)) {
    throw new Error(`Unknown account "${account}". Configured: ${all.join(", ")}`);
  }
  return [account];
}

/** Run fn(account) for each account in parallel, keeping failures separate. */
async function fanOut(accounts, fn) {
  const settled = await Promise.allSettled(accounts.map((a) => fn(a)));
  const results = [];
  const errors = [];
  settled.forEach((s, i) => {
    if (s.status === "fulfilled") results.push(s.value);
    else errors.push({ account: accounts[i], message: s.reason?.message || String(s.reason) });
  });
  return { results, errors };
}

/** Recent conversations, merged across accounts (or one), newest first. */
export async function list({ account, limit = 30, offset = 0 } = {}) {
  const { results, errors } = await fanOut(resolveAccounts(account), (a) =>
    listConversations(a, { limit, offset })
  );
  return { items: results.flat().sort(byNewest), errors };
}

/**
 * Case-insensitive title search. Pages through each account's list (newest
 * first) up to `maxScan` conversations. Titles only; no message-body search.
 */
export async function search({ query, account, maxScan = 300 }) {
  const needle = query.toLowerCase();
  const PAGE = 100;

  const { results, errors } = await fanOut(resolveAccounts(account), async (acc) => {
    const hits = [];
    let scanned = 0;
    for (let offset = 0; offset < maxScan; offset += PAGE) {
      const rows = await listConversations(acc, { limit: PAGE, offset });
      scanned += rows.length;
      for (const r of rows) if (r.name.toLowerCase().includes(needle)) hits.push(r);
      if (rows.length < PAGE) break;
    }
    return { hits, scanned };
  });

  return {
    items: results.flatMap((r) => r.hits).sort(byNewest),
    scanned: results.reduce((n, r) => n + r.scanned, 0),
    errors,
  };
}

/**
 * A conversation id from a bare id or a claude.ai chat link
 * (https://claude.ai/chat/<id>?artifact=...). Anything else throws.
 */
export function parseConversationId(input) {
  const s = String(input ?? "").trim();
  try {
    const u = new URL(/^claude\.ai\//i.test(s) ? `https://${s}` : s);
    const m = /\/chat\/([\w-]+)/.exec(u.pathname);
    if (m) return m[1];
  } catch {
    /* not a URL */
  }
  if (/^[\w-]{1,64}$/.test(s)) return s;
  throw new Error(`Not a conversation id or claude.ai chat link: "${s.slice(0, 80)}"`);
}

/**
 * Run fn(account, id) against the account that owns the conversation. With an
 * explicit account only that one is asked; otherwise each is tried in turn.
 */
async function fromOwner(ref, account, fn) {
  const id = parseConversationId(ref);
  const accounts = resolveAccounts(account);
  const problems = [];
  let real = null; // a failure that is not "this account doesn't have it" and not a dead key
  for (const acc of accounts) {
    try {
      return await fn(acc, id);
    } catch (e) {
      if (accounts.length === 1) throw e;
      const notMine = e instanceof HttpError && (e.status === 404 || e.status === 400);
      if (!notMine) {
        problems.push(e.message);
        if (!(e instanceof SessionExpiredError)) real ??= e;
      }
    }
  }
  if (real) throw real;
  throw new Error(
    `Conversation ${id} not found in ${accounts.join(", ")}.` +
      (problems.length ? `\n${problems.join("\n")}` : "")
  );
}

/** One full conversation (id or chat link), from whichever account owns it. */
export async function read(ref, { account, includeTimestamps = false, toolChars } = {}) {
  return fromOwner(ref, account, async (acc, id) => {
    const convo = await getConversation(acc, id, { toolChars });
    return { convo, markdown: toMarkdown(convo, { includeTimestamps }) };
  });
}

/**
 * Field names, types and sizes of the raw conversation payload, no message
 * text. Safe to share when an endpoint's shape needs to be looked at.
 */
export async function inspect(ref, { account } = {}) {
  return fromOwner(ref, account, async (acc, id) => ({
    account: acc,
    shape: describeShape(await getConversationRaw(acc, id)),
  }));
}

/** Every file in a conversation (uploads and what Claude produced). */
export async function files(ref, { account } = {}) {
  return fromOwner(ref, account, async (acc, id) => {
    const data = await getConversationRaw(acc, id);
    return { account: acc, conversation: id, name: data.name || "", files: collectFiles(data) };
  });
}

/**
 * Download one file of a conversation. `file` is a file uuid, or a (part of a) name.
 * Tries claude.ai's content endpoint first, then the rendered variants; reports which worked.
 */
export async function getFile(ref, file, { account } = {}) {
  return fromOwner(ref, account, async (acc, id) => {
    const list = collectFiles(await getConversationRaw(acc, id));
    const q = String(file || "").toLowerCase();
    const hit =
      list.find((f) => f.uuid && f.uuid.toLowerCase() === q) ||
      list.find((f) => f.names.some((n) => n.toLowerCase() === q)) ||
      list.find((f) => f.names.some((n) => n.toLowerCase().includes(q)));
    if (!hit) throw new Error(`No file matching "${file}" in this conversation (${list.length} file(s)).`);
    if (!hit.downloadable) throw new Error(`"${hit.name}" has no downloadable file id (it only exists inside the chat text).`);

    const org = await getOrgId(acc);
    const tried = [];
    for (const path of downloadCandidates(hit, org)) {
      try {
        const { data, contentType } = await getBinary(acc, path);
        return { account: acc, name: safeName(hit.name), contentType, data, via: path.replace(/[0-9a-f-]{36}/gi, "{uuid}") };
      } catch (e) {
        if (e instanceof SessionExpiredError) throw e;
        tried.push(`${path.replace(/[0-9a-f-]{36}/gi, "{uuid}")}: ${firstLine(e)}`);
      }
    }
    throw new Error(`Could not download "${hit.name}". Tried:\n${tried.join("\n")}`);
  });
}

/** Is each account's key alive? One cheap probe per account. */
export async function health({ account } = {}) {
  const sources = new Map(listAccounts().map((a) => [a.name, a.source]));
  return Promise.all(
    resolveAccounts(account).map(async (name) => {
      const source = sources.get(name);
      try {
        const org = await getOrgId(name);
        const [latest] = await listConversations(name, { limit: 1 });
        return { name, source, ok: true, org, latest: latest?.name ?? null };
      } catch (e) {
        return { name, source, ok: false, error: firstLine(e) };
      }
    })
  );
}

/** Raw GET against claude.ai for one account, for when an endpoint changes. */
export async function raw(account, path) {
  const [acc] = resolveAccounts(account);
  return rawGet(acc, path);
}
