/**
 * Credential storage for one or more claude.ai accounts.
 *
 * Each account has a short name (e.g. "work", "personal") and its own
 * sessionKey cookie value.
 *
 * Where keys live:
 *   1. CLAUDE_SESSION_KEY env var  -> exposed as the account "env"
 *   2. OS keychain (default)       -> one entry per account name
 *   3. Fallback file (mode 600)    -> only when the keychain cannot load
 *
 * The keychain cannot be enumerated, so account NAMES (never keys) are kept in
 * a small index file next to the fallback file.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { readFileSync, writeFileSync, mkdirSync, chmodSync, existsSync } from "node:fs";

const SERVICE = "claude-web-history-mcp";

export const CONFIG_DIR =
  process.env.CLAUDE_WEB_HISTORY_DIR || join(homedir(), ".claude-web-history");
const ACCOUNTS_FILE = join(CONFIG_DIR, "accounts.json");

let Entry = null;
let keyringError = null;

try {
  ({ Entry } = await import("@napi-rs/keyring"));
} catch (e) {
  keyringError = e;
}

/**
 * macOS Keychain and Windows Credential Manager persist. On Linux the native
 * backend is the kernel keyring, which loses entries across logins/processes
 * (observed in testing), so Linux defaults to the 600-mode file.
 * Override with CLAUDE_WEB_STORE=keychain|file.
 */
function preferKeychain() {
  const o = process.env.CLAUDE_WEB_STORE;
  if (o === "file") return false;
  if (o === "keychain") return true;
  return process.platform !== "linux";
}

export const keychainAvailable = () => Entry !== null && preferKeychain();

export function keychainUnavailableReason() {
  if (Entry && preferKeychain()) return null;
  const why = Entry
    ? "not used by default on Linux (the native backend is not persistent)"
    : `unavailable (${keyringError?.message || "unknown"})`;
  return `OS keychain ${why}. Keys are stored in ${ACCOUNTS_FILE} (mode 600) instead.`;
}

/* ------------------------------------------------------------ index file -- */

function loadIndex() {
  try {
    const j = JSON.parse(readFileSync(ACCOUNTS_FILE, "utf8"));
    return {
      accounts: Array.isArray(j.accounts) ? j.accounts : [],
      keys: j.keys && typeof j.keys === "object" ? j.keys : {},
    };
  } catch {
    return { accounts: [], keys: {} };
  }
}

function saveIndex(idx) {
  mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(ACCOUNTS_FILE, JSON.stringify(idx, null, 2), { mode: 0o600 });
  try {
    chmodSync(ACCOUNTS_FILE, 0o600);
  } catch {
    /* best effort (Windows) */
  }
}

export function validateAccountName(name) {
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(name || "")) {
    throw new Error(
      `Invalid account name "${name}". Use 1-32 letters, digits, "_" or "-".`
    );
  }
  return name;
}

/* ----------------------------------------------------------- key helpers -- */

/** Normalize whatever the user pasted into a bare key value. */
export function normalizeKey(raw) {
  let k = (raw || "").trim();
  if (k.startsWith("sessionKey=")) k = k.slice("sessionKey=".length);
  k = k.replace(/^["']|["']$/g, "").trim();
  const m = k.match(/sessionKey=([^;\s]+)/);
  if (m) k = m[1];
  return k;
}

export function looksLikeSessionKey(k) {
  return /^sk-ant-sid\d{2}-/.test(k);
}

/* ------------------------------------------------------------- accounts --- */

/** All configured accounts: [{ name, source }] */
export function listAccounts() {
  const out = [];
  const env = process.env.CLAUDE_SESSION_KEY;
  if (env && env.trim()) out.push({ name: "env", source: "env" });

  const idx = loadIndex();
  for (const name of idx.accounts) {
    if (name === "env") continue;
    out.push({
      name,
      source: Object.prototype.hasOwnProperty.call(idx.keys, name) ? "file" : "keychain",
    });
  }
  return out;
}

/** Read one account's key, or null. */
export function readKey(name) {
  if (name === "env") {
    const fromEnv = process.env.CLAUDE_SESSION_KEY;
    return fromEnv && fromEnv.trim()
      ? { key: normalizeKey(fromEnv), source: "env" }
      : null;
  }
  const idx = loadIndex();
  if (!idx.accounts.includes(name)) return null;
  if (idx.keys[name]) return { key: idx.keys[name], source: "file" };
  if (!Entry) return null;
  try {
    const stored = new Entry(SERVICE, name).getPassword();
    if (stored) return { key: stored, source: "keychain" };
  } catch {
    /* normal miss */
  }
  return null;
}

/** Add or replace an account's key. */
export function writeKey(name, rawKey) {
  validateAccountName(name);
  if (name === "env") throw new Error('"env" is reserved for CLAUDE_SESSION_KEY.');
  const key = normalizeKey(rawKey);
  if (!key) throw new Error("Empty session key.");

  const idx = loadIndex();
  if (!idx.accounts.includes(name)) idx.accounts.push(name);
  delete idx.keys[name];

  let source = "file";
  if (Entry && preferKeychain()) {
    try {
      const e = new Entry(SERVICE, name);
      e.setPassword(key);
      if (e.getPassword() === key) source = "keychain";
    } catch {
      /* fall back to file */
    }
  }
  if (source === "file") idx.keys[name] = key;

  saveIndex(idx);
  return { key, source };
}

export function deleteKey(name) {
  const idx = loadIndex();
  const had = idx.accounts.includes(name);
  idx.accounts = idx.accounts.filter((n) => n !== name);
  delete idx.keys[name];
  if (Entry) {
    try {
      new Entry(SERVICE, name).deleteCredential();
    } catch {
      /* already gone */
    }
  }
  if (had || existsSync(ACCOUNTS_FILE)) saveIndex(idx);
  return had;
}

/** Never let a credential reach a log line or an error message. */
export function redact(text) {
  if (typeof text !== "string") return text;
  return text.replace(/sk-ant-sid\d{2}-[A-Za-z0-9_\-]+/g, "sk-ant-sid**-[REDACTED]");
}
