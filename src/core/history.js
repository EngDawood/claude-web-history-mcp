/**
 * History module: the one place that knows how several claude.ai accounts are
 * queried together. Adapters (MCP server, web UI, setup CLI) call these five
 * functions and only format the results.
 *
 *   list(...)    -> { items, errors }          merged across accounts, newest first
 *   search(...)  -> { items, scanned, errors } title search across accounts
 *   read(...)    -> { convo, markdown }        one full conversation
 *   health(...)  -> [{ name, source, ok, org, latest, error }]
 *   raw(...)     -> parsed JSON                debugging passthrough
 *
 * Fan-out calls never throw for one bad account: that account's failure comes
 * back in `errors` and the others still return. Configuration mistakes (no
 * accounts, unknown account name) throw.
 */

import { listAccounts } from "./credentials.js";
import {
  listConversations,
  getConversation,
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
 * One full conversation. With an explicit account only that one is asked;
 * otherwise each account is tried until one has it.
 */
export async function read(uuid, { account, includeTimestamps = false } = {}) {
  const accounts = resolveAccounts(account);
  const problems = [];
  for (const acc of accounts) {
    try {
      const convo = await getConversation(acc, uuid);
      return { convo, markdown: toMarkdown(convo, { includeTimestamps }) };
    } catch (e) {
      const notMine = e instanceof HttpError && (e.status === 404 || e.status === 400);
      if (accounts.length === 1 || !notMine) problems.push(e.message);
    }
  }
  throw new Error(
    `Conversation ${uuid} not found in ${accounts.join(", ")}.` +
      (problems.length ? `\n${problems.join("\n")}` : "")
  );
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
