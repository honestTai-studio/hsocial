<div align="center">

# 🖥️ hsocial Desktop Workbench & Execution Nodes

**Tauri v2 · React 19 · Node.js Bridge · 4K/60fps Remote Desktop · Local Voice Input · Silent Computer Control**

**English** · [简体中文](README.zh-CN.md) · [← Back to Root README](../README.md)

</div>

---

The hsocial desktop application connects your macOS/Windows computers, headless Linux servers, and mobile devices into one private, **Noise IK / IKpsk1** end-to-end encrypted AI Agent workbench — with zero cloud accounts and zero hosted relays.

> 🏆 **Premier Sponsor**: [**HRouter**](https://hrouter.net) — Reliable AI Coding Model Router (Claude Max / Codex / DeepSeek / Gemini). Configure in 30 seconds under **Settings → Model Providers**. Interested in sponsoring? Apply at [hsocial.app/#sponsor](https://hsocial.app/#sponsor) or email [sponsor@hsocial.app](mailto:sponsor@hsocial.app).

---

## ✨ Highlight Features

### 🖥️ 4K / 60fps Hardware Remote Desktop (macOS)
- **Native Hardware Pipeline**: Powered by Apple **ScreenCaptureKit + VideoToolbox H.264** (`native/RemoteDesktop.swift`), delivering sharp low-latency streaming up to **4K (`3840px`) / 60 fps**.
- **Adaptive Network Rate Control**: Automatically scales bitrate between LAN (`12–40 Mbps`, up to `60 Mbps` in Sharp mode) and relay/4G/5G (`1.2–20 Mbps`) using real-time RTT & frame-acknowledgment congestion control.
- **Desktop & iPhone Control**: Switch between multiple displays, sync clipboards, send full shortcuts from another computer, or use touch gestures on iPhone (single-finger cursor, tap click, two-finger right-click/scroll/zoom, long-press drag).
- **Zero-Trust Guardrails**: Disabled by default per paired device (`Allow Remote Control`), displays an always-visible control banner on the host, and disconnects immediately when revoked.

### 🎙️ Local Privacy-First Voice Input
- **macOS Native Engine**: Uses Apple `AVAudioEngine` + `SFSpeechRecognizer` (`native/VoiceInput.swift`) with real-time audio level waveform visualization, pause/resume controls, and smart CJK + English spacing & punctuation.
- **Cross-Platform Seamless Fallback**: Automatically falls back to Web Speech API + Web Audio `AnalyserNode` on Windows and Linux without spawning native helpers.
- **100% Local**: Voice sessions stay strictly on your local machine — nothing is uploaded to any hsocial server.

### 🤖 Silent Background Computer Control (macOS)
- **Non-Intrusive Window Automation**: Driven by native macOS **Accessibility + ScreenCaptureKit + Apple Vision** (`native/WorkspaceControl.swift`). Sends clicks and text straight to the target app window **without taking over your cursor or foreground focus** (even when windows are behind other apps).
- **Hidden Windows Keep Working**: macOS lets an app stop drawing once nothing of its window can be seen. A completely covered window is therefore moved just far enough for a 2-pixel edge to show, and put back when the Agent is done. Your cursor and keyboard are only borrowed if you choose **When idle** in Settings → Computer control.
- **Fewer Round Trips**: Every step returns a picture together with the words recognised in it and where they are, so Agents that receive pictures only as files can go on without opening them. Clicking a field, typing and sending run as one batch; if the click changed nothing on screen, the text is only sent once it shows up in that field. Recognition stays on your Mac, the words go to the Agent like the picture does, and they are left out of the conversation hsocial stores.
- **Automatic Restoration & Hardcoded Safety Vault**: Restores focus/cursor cleanly if brief borrowing is needed, halts immediately on user takeover, and permanently blocks password managers (`1Password`, `Bitwarden`, `KeePassXC`, Apple Keychain/Passwords), macOS security/auth prompts, and hsocial's own approval UI.

### 🧠 Multi-Agent Sessions & Model Provider Switcher
- **7+ AI Engines**: Run **Claude Code, Codex, Antigravity, Gemini, Kimi Code, Qwen Code, and OpenCode** on whichever paired host has them installed. Models, reasoning effort tiers, and permissions are discovered live per host, with cross-agent context handoff.
- **One-Click Model Provider Switcher**: Switch third-party API providers per Agent under **Settings** across 30+ presets (including [**HRouter**](https://hrouter.net), Anthropic, OpenAI, DeepSeek, Kimi, Zhipu, MiniMax, Qwen, OpenRouter, Ollama, LM Studio, vLLM), import presets from CC Switch, and push encrypted configs remotely to paired computers or Linux nodes (requires `full` grant). API keys stay `0600` on disk and are never returned to the frontend.

### 🛠️ Coding, Browser, Artifacts & Encrypted File Transfer
- **Git & Branches**: Open local or remote repos without copying code, inspect working-tree and staged diffs, switch/create worktree branches, and optionally share tracked Git diffs per project.
- **Integrated Project Terminal**: Toggle with ``Ctrl + ` ``. Interactive PTY rooted in the project directory, one-click `Run` button on shell code blocks, and live background task panel.
- **Embedded Browser**: Let Agents inspect local dev servers or external web apps inside an isolated profile or your desktop Chrome, with explicit confirmation before site access, navigation switches, or screenshot sharing.
- **Artifacts & Multi-Format Preview**: Live side-by-side preview of interactive HTML dashboards, PDF, DOCX, XLSX, PPTX, CSV, SVG, Markdown, and images inside `exports/` with customizable design guidelines.
- **Encrypted File Transfer**: Send files up to 64 MiB per file (512 MiB / 256 items inbox cap per host) over the Noise channel with chunked resume and SHA-256 verification.
- **Marketplace & Scoped MCP**: Install official or third-party MCP servers and hot-loadable platform plugins scoped per Agent and project.

---

## 🗺️ Codebase Map

| Module | Responsibility |
| --- | --- |
| `src/App.tsx`, `src/views/NewSessionView.tsx`, `src/views/SessionView.tsx` | Host/project selection, prompt composer, voice sky overlay, streaming sessions & approvals |
| `bridge/server.mjs`, `bridge/daemon.mjs` | Desktop Bridge and headless Linux execution node JSON-RPC servers |
| `bridge/mobile-link.mjs`, `bridge/peer-mesh.mjs` | Noise IK/IKpsk1 pairing, LAN/Tailscale/relay transport, grants & multi-device sync |
| `bridge/remote-desktop.mjs`, `bridge/stream-mux.mjs`, `native/RemoteDesktop.swift` | 4K/60fps hardware H.264 capture, adaptive RTT bitrate control & input replay |
| `bridge/voice-input.mjs`, `native/VoiceInput.swift`, `src/components/VoiceSkyOverlay.tsx` | Local macOS native speech recognition & cross-platform Web Speech dictation |
| `bridge/workspace-tools.mjs`, `bridge/workspace-{terminals,browser,computer}.mjs`, `native/WorkspaceControl.swift` | Project PTY terminals, embedded browser automation & silent macOS window control |
| `bridge/execution-context.mjs`, `bridge/acp-host.mjs` | Workspace isolation, permission enforcement, retries & Agent adapters |
| `bridge/file-transfers.mjs`, `bridge/file-preview.mjs`, `src-tauri/src/downloads.rs` | Chunked Noise file transfers, SHA-256 checks, multi-format previews & native save |
| `bridge/bot-manager.mjs`, `bridge/agent-collab-mcp.mjs` | Persistent assistants (run on servers only), background tasks & `workbench_agents` cross-host MCP |
| `bridge/bot-routines.mjs`, `bridge/google-{auth,connect,mcp}.mjs`, `bridge/mcp-hub.mjs` | Assistant routines, Google sign-in & official MCP servers, MCP servers shared by everything on one machine |
| `bridge/workbench-manager.mjs`, `bridge/provider-switch.mjs` | Projects, Marketplace plugins/MCP, skills & model provider switching |

---

## 🚀 Development & Building

### Prerequisites
- **Node.js**: `^22.22.2 || ^24.15.0 || >=26.0.0`
- **Rust**: `>= 1.85` & Cargo (for native Tauri builds)

### 1. Build Core CLI First

```bash
# From the repository root
npm ci
npm run build
```

### 2. Run in Development

```bash
cd desktop
npm ci

# Option A: Browser-based workbench (Bridge: 18621, Vite: 18620, isolated ~/.hsocial-workbench-web/)
npm run workbench:web

# Option B: Standard dev web preview
npm run dev:web

# Option C: Native Tauri desktop development window
npm run dev
```

### 3. Build Production Installers

```bash
# From desktop/
npm run build:ui       # Frontend production build
npm run pack:runtime   # Package standalone Node runtime + Bridge into src-tauri/runtime/
npx tauri build        # Build native installer (.app/.dmg on macOS, NSIS/MSI on Windows)
```

For an isolated macOS development bundle (uses `~/.hsocial-workbench/` alongside your production `~/.hsocial/`):

```bash
npm --prefix desktop run build:workbench
# Or ad-hoc signed preview without an Apple Development certificate:
npm --prefix desktop run build:workbench:adhoc
```

---

## 🐧 Headless Linux Execution Node

Run the Bridge headless on any Linux server or NAS without a GUI:

```bash
node desktop/bridge/daemon.mjs start --name studio-server

# In another terminal: register projects & pair devices
node desktop/bridge/daemon.mjs projects add /path/to/repo --name Studio
node desktop/bridge/daemon.mjs projects exports prj_example on
node desktop/bridge/daemon.mjs projects review prj_example on
node desktop/bridge/daemon.mjs pair
node desktop/bridge/daemon.mjs requests
node desktop/bridge/daemon.mjs approve <6-digit-code> --grant confirm_writes
```

For Docker Compose, `systemd`, and running your own zero-knowledge WebSocket relay, see [deploy/linux-node/README.md](../deploy/linux-node/README.md).

---

## ⌨️ Keyboard Shortcuts

| Shortcut | Action |
| --- | --- |
| `⌘N` / `Ctrl+N` | New session |
| `⌘J` / `Ctrl+J` | Toggle right panel (Files, Git Changes, Preview) |
| ``Ctrl + ` `` | Toggle integrated project terminal |
| `⌘B` or `⌘\` | Toggle left sidebar |
| `⌘K` / `Ctrl+K` | Global search & command palette |
| `⌘,` / `Ctrl+,` | Open Settings |
| `Shift + Tab` | Cycle Agent permission modes |
| `Alt + E` | Cycle model reasoning effort tiers |
| `Enter` / `Shift + Enter` | Send message / insert newline (IME-safe) |

---

## ✅ Verification & Tests

```bash
cd desktop
npm run typecheck
npm run build:ui
npm test
node --test scripts/desktop.test.mjs
node --test scripts/peer-mesh.test.mjs
node scripts/pack-runtime.mjs --verify-only
cargo test --locked --manifest-path src-tauri/Cargo.toml
```
