# AGENTS.md — Development Guidelines

Core engineering rules for `honestTai-studio/hsocial`. Follow these before modifying code.

## 1. Architecture
- **Open-source core**: Pure CLI + 26-tool stdio MCP runtime (`src/`), hot-loading external platform plugins from `~/.hsocial/plugins/`. Desktop workbench lives in `desktop/`; headless Linux node & private relay templates live in `deploy/linux-node/`.
- **Unified CLI contract**: `hsocial <platform> <resource> <action> [args...] [options...]`, structured JSON/JSONL envelope output, local state & credentials stored under `~/.hsocial/` (`0700` dirs, `0600` files).
- **Platform-agnostic core**: Keep `src/` and `desktop/bridge/` free of hardcoded proprietary social platform internals. Platform-specific capture, health checks, and state merging belong in plugin `hooks`.

## 2. Read-Only Allowlist & Security Boundaries
- **Read-only action allowlist** / **只读动作白名单**：读取类（动作是 `get` `list` `search` `related` `media` `items` `replies` `categories` `suggest` `hot` `count` `history` `status` `price` `likes` `collects` `reposts` `followers` `following` `rank` `gifts` `products` `replays` `subtitles` `stats`）。All mutating, paired, and long-lived streaming actions (`add`, `delete`, `publish`, `download`, `upload`, `send`, `coin`, `triple`, `start`, `stop`, `revoke`, `read`, `listen`, etc.) are non-read-only; mutating/dangerous MCP tools require explicit `confirm: true`.
- **Zero secret leakage**: Never emit plaintext cookies, tokens, API keys, private keys, passwords, or proxy credentials to stdout, stderr, logs, error details, or MCP outputs.
- **Proxy precedence**: `--proxy > account > platform > global` in `config.toml`; falls back to system/environment proxy (`HTTP(S)_PROXY`) or direct connection.
- **Atomic file safety**: Cross-process credential writes, rotation locks, and circuit-breaker state must use `withFileTransaction` + `writeFileAtomic` + `O_NOFOLLOW`. Symlinks are forbidden.
- **Session isolation**: `browser_launch` captures are tagged `dedicated` (single-flight rotation allowed); `browser_connect` attached to desktop Chrome is tagged `shared_desktop` (never rotate sessions in ways that kick the user's primary Chrome).

## 3. Required Verification Commands
```bash
npm run gen:capabilities   # Sync docs/capabilities.md after registry changes
npm run typecheck          # Strict TypeScript check
npm run build              # Build dist/ and keep dist/cli/main.js executable
npm test                   # Full offline Vitest suite (including skill & golden contracts)
node scripts/smoke.mjs     # CLI + real stdio MCP handshake smoke test
```

For desktop changes, also run:
```bash
npm --prefix desktop run typecheck
npm --prefix desktop run build:ui
npm --prefix desktop test
node --test desktop/scripts/desktop.test.mjs
node desktop/scripts/pack-runtime.mjs --verify-only
```
