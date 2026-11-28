#!/usr/bin/env node
/**
 * Manage claude.ai accounts for the MCP server.
 *
 *   node setup.js add <name>      store a sessionKey for an account (hidden prompt)
 *   node setup.js list            show configured accounts
 *   node setup.js check [name]    verify keys against claude.ai
 *   node setup.js remove <name>   delete an account's key
 *   node setup.js register        print the `claude mcp add` command
 */

import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { platform } from "node:os";

import {
  writeKey,
  deleteKey,
  listAccounts,
  normalizeKey,
  looksLikeSessionKey,
  validateAccountName,
  keychainAvailable,
  keychainUnavailableReason,
  CONFIG_DIR,
} from "./credentials.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ENTRY = join(HERE, "index.js");

const c = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
};

const rl = createInterface({ input: process.stdin, output: process.stdout });
const ask = (q) => new Promise((res) => rl.question(q, res));

/** Read a line without echoing it to the terminal. */
function askHidden(prompt) {
  return new Promise((resolve) => {
    process.stdout.write(prompt);
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    if (stdin.isTTY) stdin.setRawMode(true);
    stdin.resume();

    let buf = "";
    const onData = (chunk) => {
      for (const ch of chunk.toString("utf8")) {
        if (ch === "\r" || ch === "\n") {
          stdin.removeListener("data", onData);
          if (stdin.isTTY) stdin.setRawMode(wasRaw);
          process.stdout.write("\n");
          return resolve(buf);
        }
        if (ch === "\u0003") {
          process.stdout.write("\n");
          process.exit(130);
        }
        if (ch === "\u007f" || ch === "\b") {
          buf = buf.slice(0, -1);
          continue;
        }
        buf += ch;
      }
    };
    stdin.on("data", onData);
  });
}

function printCookieInstructions(name) {
  console.log(`
${c.bold(`Session key for account "${name}"`)}

  1. In the Chrome profile logged in to THIS account, open ${c.bold("claude.ai")}.
  2. Press ${c.bold("F12")} → ${c.bold("Application")} → Cookies → https://claude.ai
  3. Copy the ${c.bold("Value")} of the row named ${c.bold("sessionKey")}
     (it looks like sk-ant-sid02-...).

${c.yellow("This key is equivalent to your claude.ai login.")} Paste it only here, never in a chat.
`);
}

function registrationCommand() {
  const path = platform() === "win32" ? ENTRY.replace(/\//g, "\\") : ENTRY;
  return `claude mcp add claude-web-history --transport stdio -s user -- node "${path}"`;
}

async function verify(names) {
  const { getOrgId, listConversations } = await import("./claude-web.js");
  let allOk = true;
  for (const name of names) {
    process.stdout.write(`  ${name}: `);
    try {
      const orgId = await getOrgId(name);
      const [sample] = await listConversations(name, { limit: 1 });
      console.log(
        c.green("OK") +
          c.dim(` org ${orgId}` + (sample ? ` · latest "${sample.name}"` : " · no chats"))
      );
    } catch (e) {
      allOk = false;
      console.log(c.red("FAILED ") + c.dim(e.message.split("\n")[0]));
    }
  }
  return allOk;
}

async function cmdAdd(name) {
  if (!name) {
    name = (await ask("Account name (e.g. work, personal): ")).trim();
  }
  validateAccountName(name);

  if (listAccounts().some((a) => a.name === name)) {
    const again = await ask(`Account "${name}" already exists. Replace its key? [y/N] `);
    if (!/^y/i.test(again.trim())) return;
  }

  printCookieInstructions(name);

  let key = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    key = normalizeKey(await askHidden("Paste the sessionKey (input hidden): "));
    if (!key) {
      console.log(c.red("Nothing entered.\n"));
      continue;
    }
    if (!looksLikeSessionKey(key)) {
      console.log(c.yellow("That doesn't look like a sessionKey (expected sk-ant-sidNN-...)."));
      if (!/^y/i.test((await ask("Use it anyway? [y/N] ")).trim())) {
        key = "";
        continue;
      }
    }
    break;
  }
  if (!key) {
    console.log(c.red("Giving up. Nothing was stored."));
    process.exitCode = 1;
    return;
  }

  const { source } = writeKey(name, key);
  console.log(
    c.green(`Stored "${name}" in the ${source === "keychain" ? "OS keychain" : `file ${CONFIG_DIR} (mode 600)`}.`)
  );
  process.stdout.write("Verifying against claude.ai...\n");
  const ok = await verify([name]);
  if (!ok) {
    console.log(
      c.yellow(`\nVerification failed — the key may be wrong or expired. Re-run: node setup.js add ${name}`)
    );
  }
}

async function main() {
  const [cmd = "list", arg] = process.argv.slice(2);

  if (!keychainAvailable()) {
    console.log(c.yellow("Note: ") + keychainUnavailableReason() + "\n");
  }

  switch (cmd) {
    case "add":
      await cmdAdd(arg);
      break;
    case "list": {
      const accounts = listAccounts();
      if (accounts.length === 0) {
        console.log(c.yellow("No accounts yet. Run: node setup.js add <name>"));
      } else {
        for (const a of accounts) console.log(`  ${c.bold(a.name)}  ${c.dim(`(key in ${a.source})`)}`);
      }
      break;
    }
    case "check": {
      const names = arg ? [arg] : listAccounts().map((a) => a.name);
      if (names.length === 0) {
        console.log(c.yellow("No accounts configured."));
        process.exitCode = 1;
        break;
      }
      process.exitCode = (await verify(names)) ? 0 : 1;
      break;
    }
    case "remove":
      if (!arg) throw new Error("Usage: node setup.js remove <name>");
      console.log(deleteKey(arg) ? c.green(`Removed "${arg}".`) : c.yellow(`No account "${arg}".`));
      break;
    case "register":
      console.log(`\n  ${c.bold(registrationCommand())}\n`);
      break;
    default:
      console.log("Usage: node setup.js <add [name] | list | check [name] | remove <name> | register>");
      process.exitCode = 1;
  }
}

main()
  .catch((e) => {
    console.error(c.red(`\nSetup failed: ${e.message}`));
    process.exitCode = 1;
  })
  .finally(() => rl.close());
