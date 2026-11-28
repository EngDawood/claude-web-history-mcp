#!/usr/bin/env node
/**
 * Local web UI: search, browse and manage every configured claude.ai account.
 *
 *   node ui.js [--port 4777]
 *
 * Safety: binds to 127.0.0.1 only, serves everything under a random per-launch
 * token path, rejects non-loopback Host headers (DNS rebinding) and requires a
 * same-origin Origin on state-changing requests. A key pasted into the add form
 * goes server-side once and is never sent back to the page.
 */

import http from "node:http";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

import * as history from "../core/history.js";
import {
  listAccounts,
  writeKey,
  deleteKey,
  normalizeKey,
  looksLikeSessionKey,
  validateAccountName,
  redact,
} from "../core/credentials.js";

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

// Active content must never run from this origin: force a download and a sandbox.
const RISKY_TYPE = /^(text\/html|application\/xhtml|image\/svg|text\/xml|application\/xml)/i;

async function sendFile(res, q) {
  const ref = q.get("uuid") || "";
  try {
    history.parseConversationId(ref);
  } catch (e) {
    throw bad(e.message);
  }
  const file = q.get("file") || "";
  if (!file) throw bad("Missing file");
  const f = await history.getFile(ref, file, { account: q.get("account") || undefined });
  res.writeHead(200, {
    "Content-Type": RISKY_TYPE.test(f.contentType) ? "application/octet-stream" : f.contentType,
    "Content-Length": f.data.length,
    "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox",
    "Cache-Control": "no-store",
  });
  res.end(f.data);
}

const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

/** Read a small JSON body (accounts only; a key is ~150 bytes). */
function readJson(req, max = 8192) {
  return new Promise((resolve, reject) => {
    if (!/^application\/json\b/i.test(req.headers["content-type"] || "")) {
      return reject(bad("Content-Type must be application/json", 415));
    }
    let size = 0;
    let tooBig = false;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (tooBig) return; // keep draining so the client gets a clean 413, not a reset
      if (size > max) {
        tooBig = true;
        chunks.length = 0;
        reject(bad("Body too large", 413));
      } else chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        reject(bad("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

async function route(method, path, q, req) {
  const account = q.get("account") || undefined;

  if (method === "POST" && path === "/api/accounts") {
    const { name, key: pasted } = await readJson(req);
    try {
      validateAccountName(name);
    } catch (e) {
      throw bad(e.message);
    }
    if (name === "env") throw bad('"env" is reserved for CLAUDE_SESSION_KEY.');
    const key = normalizeKey(pasted);
    if (!looksLikeSessionKey(key)) {
      throw bad("That doesn't look like a sessionKey (expected sk-ant-sidNN-...).");
    }
    const replaced = listAccounts().some((a) => a.name === name);
    const { source } = writeKey(name, key);
    // Saved even if the check fails (same as the CLI); the result says which.
    const [health] = await history.health({ account: name });
    return { name, replaced, source, health };
  }

  if (method === "DELETE" && path === "/api/accounts") {
    const name = q.get("name") || "";
    if (name === "env") throw bad('"env" comes from CLAUDE_SESSION_KEY and cannot be removed here.');
    if (!deleteKey(name)) throw bad(`No account "${name}".`, 404);
    return { removed: name };
  }

  if (method !== "GET") throw bad("Method not allowed", 405);

  if (path === "/api/accounts") return listAccounts();
  if (path === "/api/status") return history.health();

  if (path === "/api/conversations") {
    return history.list({
      account,
      limit: clampInt(q.get("limit"), 30, 1, 100),
      offset: clampInt(q.get("offset"), 0, 0, 100000),
    });
  }

  if (path === "/api/search") {
    const query = (q.get("q") || "").trim();
    if (!query) throw bad("Empty query");
    return history.search({
      query,
      account,
      maxScan: clampInt(q.get("max_scan"), 300, 20, 2000),
    });
  }

  if (path === "/api/conversation" || path === "/api/inspect" || path === "/api/files") {
    const ref = q.get("uuid") || "";
    try {
      history.parseConversationId(ref);
    } catch (e) {
      throw bad(e.message);
    }
    if (path === "/api/inspect") return history.inspect(ref, { account });
    if (path === "/api/files") return history.files(ref, { account });
    return history.read(ref, { account });
  }

  throw bad("Not found", 404);
}

export function createUi({ port = 4777, token = randomBytes(16).toString("hex") } = {}) {
  const prefix = `/${token}`;

  const server = http.createServer(async (req, res) => {
    try {
      const host = (req.headers.host || "").toLowerCase();
      const okHosts = [`127.0.0.1:${server.address().port}`, `localhost:${server.address().port}`];
      if (!okHosts.includes(host)) return send(res, 403, { error: "bad host" });
      if (req.method !== "GET") {
        // State-changing request: must come from this page's own origin.
        const origin = req.headers.origin;
        if (origin !== `http://${host}` || !okHosts.includes(host)) {
          return send(res, 403, { error: "bad origin" });
        }
      }

      const url = new URL(req.url, `http://${host}`);
      if (!url.pathname.startsWith(prefix + "/") && url.pathname !== prefix) {
        return send(res, 404, { error: "not found" });
      }
      const sub = url.pathname.slice(prefix.length) || "/";

      if (sub === "/api/file") return await sendFile(res, url.searchParams);

      if (sub === "/") {
        const html = await readFile(join(HERE, "index.html"), "utf8");
        return send(res, 200, html, "text/html; charset=utf-8");
      }
      return send(res, 200, await route(req.method, sub, url.searchParams, req));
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
      console.log("\nNo accounts yet. Run: npm run setup -- add <name>");
    }
  } catch (e) {
    console.error(`Could not start: ${e.message}`);
    process.exit(1);
  }
}
