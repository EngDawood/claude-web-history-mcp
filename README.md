# claude-web-history-mcp

Read-only MCP server that lets Claude Code search and read your **claude.ai**
conversations, across **several accounts** (e.g. one per Chrome profile).

Derived from [DestinyJazz/claude-web-history-mcp](https://github.com/DestinyJazz/claude-web-history-mcp)
(MIT, see `LICENSE`). Added: multiple accounts, cross-account title search, paged reads.

## Read this first

- It uses claude.ai's **undocumented** web endpoints. They can break any time.
- Anthropic's consumer terms prohibit automated access. This tool is read-only and uses no
  inference quota, but that is not an exemption; the risk is on your accounts. The official
  export (Settings) is the zero-risk alternative.
- A `sessionKey` equals your login. **Never paste it into a chat.** It is only typed into the
  hidden prompt of `setup.js`, and only ever sent to `claude.ai`.
- Cloudflare in front of claude.ai may reject script requests (HTTP 403). Run `node setup.js check`
  first to find out.
- Search covers conversation **titles** only (no full-text yet).

## Install

```bash
git clone <this repo> && cd claude-web-history-mcp
npm install
```

## Add accounts

Do this once per account. In the Chrome profile logged in to it: DevTools (F12) → Application →
Cookies → `https://claude.ai` → copy the value of `sessionKey`.

```bash
node setup.js add work
node setup.js add personal
node setup.js list
node setup.js check
```

Keys are stored in the OS keychain on macOS/Windows. On Linux the native keyring did not persist
across processes in testing, so keys go to `~/.claude-web-history/accounts.json` (mode 600).
Override with `CLAUDE_WEB_STORE=keychain|file`, and the folder with `CLAUDE_WEB_HISTORY_DIR`.

Keys expire (e.g. after you log out of that account). Re-run `node setup.js add <name>`.

## Register with Claude Code

```bash
node setup.js register    # prints the exact `claude mcp add ...` command
```

## Web UI (local)

```bash
npm run ui          # or: node ui.js --port 4777
```

Prints a local URL like `http://127.0.0.1:4777/<random-token>/`. Open it in any browser on the same
machine. Search titles across all accounts at once, filter by account (a dot shows whether each key
still works), open a chat to read it in full, copy it as markdown or download it.

It binds to `127.0.0.1` only, the URL contains a per-launch random token, and requests with a
non-loopback `Host` header are rejected. Keys never reach the page.

## Tools

| Tool | What it does |
|---|---|
| `list_web_accounts` | Configured account names |
| `list_web_conversations` | Recent chats, one account or merged from all |
| `search_web_conversations` | Title search across all accounts |
| `read_web_conversation` | Full transcript as markdown; finds the owning account itself; `offset` pages long ones |
| `save_web_conversation` | Write a transcript to a file |
| `debug_connection` | Per-account key check, optional raw path |

One expired account never hides results from the others; the failure is listed alongside.

## Test

```bash
npm test    # offline, fake claude.ai, no real keys
```
