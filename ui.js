#!/usr/bin/env node
/**
 * Local web UI: search and browse every configured claude.ai account.
 *
 *   node ui.js [--port 4777]
 *
 * Safety: binds to 127.0.0.1 only, serves everything under a random per-launch
 * token path, and rejects requests whose Host header is not loopback (blocks
 * DNS-rebinding). Keys never leave the server process; the page only sees
 * titles and transcripts.
 */

import http from "node:http";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

import {
  listConversations,
  searchConversations,
  findConversation,
  forAccounts,
  resolveAccounts,
  toMarkdown,
  getOrgId,
} from "./claude-web.js";
import { listAccounts, redact } from "./credentials.js";

const HERE = dirname(fileURLToPath(import.meta.url));

const send = (res, status, body, type = "application/json; charset=utf-8") => {
  res.writeHead(status, {
    "Content-Type": type,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy":
      "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
  });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
};

const clampInt = (v, def, min, max) => {
  const n = Number.parseInt(v ?? "", 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
};

async function status() {
  const names = listAccounts();
  return Promise.all(
    names.map(async ({ name, source }) => {
      try {
        const org = await getOrgId(name);
        const [latest] = await listConversations(name, { limit: 1 });
        return { name, source, ok: true, org, latest: latest?.name ?? null };
      } catch (e) {
        return { name, source, ok: false, error: redact(e.message.split("\n")[0]) };
      }
    })
  );
}

async function route(path, q) {
  const account = q.get("account") || undefined;

  if (path === "/api/accounts") return listAccounts();
  if (path === "/api/status") return status();

  if (path === "/api/conversations") {
    const limit = clampInt(q.get("limit"), 30, 1, 100);
    const offset = clampInt(q.get("offset"), 0, 0, 100000);
    const { results, errors } = await forAccounts(resolveAccounts(account), (a) =>
      listConversations(a, { limit, offset })
    );
    const items = results
      .flat()
      .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
    return { items, errors };
  }

  if (path === "/api/search") {
    const query = (q.get("q") || "").trim();
    if (!query) throw Object.assign(new Error("Empty query"), { status: 400 });
    const { hits, scanned, errors } = await searchConversations({
      query,
      account,
      maxScan: clampInt(q.get("max_scan"), 300, 20, 2000),
    });
    return { items: hits, scanned, errors };
  }

  if (path === "/api/conversation") {
    const uuid = q.get("uuid") || "";
    if (!/^[\w-]{1,64}$/.test(uuid)) {
      throw Object.assign(new Error("Bad uuid"), { status: 400 });
    }
    const convo = await findConversation(uuid, account);
    return { convo, markdown: toMarkdown(convo) };
  }

  throw Object.assign(new Error("Not found"), { status: 404 });
}

export function createUi({ port = 4777, token = randomBytes(16).toString("hex") } = {}) {
  const prefix = `/${token}`;

  const server = http.createServer(async (req, res) => {
    try {
      const host = (req.headers.host || "").toLowerCase();
      const okHosts = [`127.0.0.1:${server.address().port}`, `localhost:${server.address().port}`];
      if (!okHosts.includes(host)) return send(res, 403, { error: "bad host" });
      if (req.method !== "GET") return send(res, 405, { error: "GET only" });

      const url = new URL(req.url, `http://${host}`);
      if (!url.pathname.startsWith(prefix + "/") && url.pathname !== prefix) {
        return send(res, 404, { error: "not found" });
      }
      const sub = url.pathname.slice(prefix.length) || "/";

      if (sub === "/") {
        const html = await readFile(join(HERE, "ui.html"), "utf8");
        return send(res, 200, html, "text/html; charset=utf-8");
      }
      return send(res, 200, await route(sub, url.searchParams));
    } catch (e) {
      send(res, e.status || 500, { error: redact(e.message) });
    }
  });

  return {
    server,
    token,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () =>
          resolve(`http://127.0.0.1:${server.address().port}${prefix}/`)
        );
      }),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const i = process.argv.indexOf("--port");
  const port = i > -1 ? clampInt(process.argv[i + 1], 4777, 0, 65535) : 4777;
  const ui = createUi({ port });
  try {
    const url = await ui.listen();
    console.log(`\nclaude.ai history UI (local only):\n\n  ${url}\n\nCtrl+C to stop.`);
    if (listAccounts().length === 0) {
      console.log("\nNo accounts yet. Run: node setup.js add <name>");
    }
  } catch (e) {
    console.error(`Could not start: ${e.message}`);
    process.exit(1);
  }
}
