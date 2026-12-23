# MCP Server & Chrome CDP

**English** · [简体中文](../zh-CN/mcp.md)

hsocial exposes a **26-tool stdio MCP server** so AI coding and automation Agents can inspect capabilities, run platform commands, audit sessions, and drive Chrome over CDP with strict safety guards.

## One-Command Installation

```bash
hsocial mcp install --agent claude   # Claude Code
hsocial mcp install --agent codex    # Codex CLI
hsocial mcp install --agent cursor   # Cursor
hsocial mcp install --agent kimi     # Kimi Code
hsocial mcp install --agent json     # Output standard JSON config
```

Run the server directly over stdio:

```bash
hsocial mcp serve
```

> **Stdout cleanliness**: In MCP mode, stdout is strictly reserved for JSON-RPC frames. All diagnostics and progress logs go to stderr.

## Safety & Read-Only Enforcement

- **Read-only allowlist**: Standard read actions (`get`, `list`, `search`, `related`, `media`, `items`, `replies`, `categories`, `suggest`, `hot`, `count`, `history`, `status`, `price`, `likes`, `collects`, `reposts`, `followers`, `following`, `rank`, `gifts`, `products`, `replays`, `subtitles`, `stats`) can execute directly.
- **Explicit confirmation for writes**: Mutating, paired, and streaming actions (`publish`, `delete`, `send`, `download`, `upload`, `listen`, etc.) are blocked in MCP unless the caller passes `confirm: true`.
- **Dry-run preview**: Use `--dry-run` (or dry-run parameters in MCP) to inspect sanitized request intent before executing write operations.
- **Automatic redaction**: Cookies, tokens, private keys, and proxy credentials are always stripped from MCP responses.

## Chrome CDP Automation

The MCP server includes Chrome CDP tools covering two connection modes:

| Mode | Tool / Command | Session Tag | Best For |
| --- | --- | --- | --- |
| **Isolated Browser** | `browser_launch` | `dedicated` | Dedicated automation profiles with independent login sessions |
| **Desktop Chrome Attach** | `browser_connect` (`autoConnect`) | `shared_desktop` | Reading or capturing from your existing Chrome 144+ profile without kicking your session |

### Connecting to Your Existing Chrome (Chrome 144+)

1. Open `chrome://inspect/#remote-debugging` in Chrome and enable remote debugging, **or** launch Chrome with `--remote-debugging-port=9222`.
2. hsocial parses `DevToolsActivePort` safely (rejecting symlinks) and opens an isolated background tab when capturing credentials.
3. Sessions captured via `shared_desktop` are never rotated aggressively so your primary browser stays logged in.

Inspect active browser sessions via CLI:

```bash
hsocial browser sessions
```
