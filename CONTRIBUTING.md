# Contributing to hsocial

**English** · [简体中文](docs/zh-CN/contributing.md)

Thank you for considering contributing to **hsocial**! Whether you are fixing a bug, improving documentation, building a desktop workbench feature, or creating a community platform plugin, we appreciate your help.

## Repository Layout

- `src/` — Open-source core CLI, 26-tool stdio MCP runtime, Chrome CDP manager, credential vault, and Plugin SDK (`src/core/plugin-sdk.ts`)
- `desktop/` — Tauri v2 + React 19 desktop workbench, Node Bridge (`desktop/bridge/`), and macOS native helpers (`desktop/native/`)
- `deploy/linux-node/` — Headless Linux execution node & self-hosted zero-knowledge WebSocket relay templates
- `docs/` — Bilingual user & developer documentation (`docs/en/` and `docs/zh-CN/`)
- `tests/` — Offline Vitest unit, contract, and golden-fixture tests (zero network calls)

## Development Setup

Requirements: Node.js `^22.22.2 || ^24.15.0 || >=26.0.0` (and Rust `>= 1.85` for native desktop builds).

```bash
npm ci
npm run build
npm test
```

For the desktop workbench:

```bash
cd desktop
npm ci
npm run workbench:web   # Browser preview at http://127.0.0.1:18620
npm run dev             # Native Tauri desktop window
```

## Verification Checklist Before Opening a PR

### Core (`src/`, `tests/`, `docs/`)

```bash
npm run gen:capabilities   # Required whenever registry/capabilities change
npm run typecheck          # Strict TypeScript check
npm run build              # Compile dist/ and preserve dist/cli/main.js executable bit
npm test                   # Full offline Vitest suite
node scripts/smoke.mjs     # CLI + real stdio MCP handshake smoke check
```

### Desktop (`desktop/`)

```bash
cd desktop
npm run typecheck
npm run build:ui
npm test
node --test scripts/desktop.test.mjs
node scripts/pack-runtime.mjs --verify-only
cargo test --locked --manifest-path src-tauri/Cargo.toml
```

## Core Architecture & Security Rules

Please read [AGENTS.md](AGENTS.md) and [SECURITY.md](SECURITY.md) before changing core or bridge code:

1. **Keep the open-source core platform-agnostic**: Do not hardcode proprietary social platform internals, selectors, or reverse-engineered signing logic into `src/` or `desktop/bridge/`. Implement platform integrations as hot-loadable plugins under `~/.hsocial/plugins/` (see [docs/en/plugins.md](docs/en/plugins.md)).
2. **Respect the read-only allowlist**: Only standard read actions (`get`, `list`, `search`, `related`, `media`, `items`, `replies`, `categories`, `suggest`, `hot`, `count`, `history`, `status`, `price`, `likes`, `collects`, `reposts`, `followers`, `following`, `rank`, `gifts`, `products`, `replays`, `subtitles`, `stats`) are read-only. Mutating or streaming MCP actions must require explicit `confirm: true`.
3. **Never leak secrets**: Never print plaintext cookies, tokens, API keys, passwords, private keys, or proxy credentials to stdout, stderr, logs, errors, or MCP responses.
4. **Safe file I/O**: All credential, lock, and state writes under `~/.hsocial/` must use `withFileTransaction` + `writeFileAtomic` with `O_NOFOLLOW` (no symlinks).
5. **Keep docs synchronized**: When adding user-facing features or CLI options, update both `docs/en/` and `docs/zh-CN/` (and mirror `.claude/skills/hsocial/` ↔ `.agents/skills/hsocial/` if changing Agent skills).

## Pull Request Guidelines

- Keep PRs focused on one clear change.
- Include offline tests covering new behavior or bug fixes.
- Ensure all checks in the verification checklist pass locally.
- By submitting a PR, you agree that your contributions will be licensed under the project's [GNU AGPL-3.0](LICENSE) license.
