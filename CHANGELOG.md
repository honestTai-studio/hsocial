# Changelog

All notable changes to **hsocial** are documented in this file.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.6.0] - 2026-12-23

First public open-source release of **hsocial** (AGPL-3.0).

### Added
- **Pure Open-Source Core & Hot-Loadable Plugin Architecture**: Decoupled social platform adapters into external marketplace packages (`~/.hsocial/plugins/<id>/`). Core provides the unified CLI, 26-tool stdio MCP runtime, generic Chrome CDP capture framework, and frozen Plugin SDK (`src/core/plugin-sdk.ts`).
- **4K / 60fps Hardware Remote Desktop (macOS)**: Native Apple `ScreenCaptureKit + VideoToolbox` H.264 streaming with adaptive RTT congestion/bitrate control (up to 60 Mbps on LAN, smooth scaling on 4G/5G), multi-display switching, clipboard sync, desktop & iPhone touch/gesture control, and per-device Noise E2EE kill switch.
- **Local Privacy-First Voice Input**: Native macOS `AVAudioEngine + SFSpeechRecognizer` speech dictation with live audio level waveform, pause/resume, and smart CJK + English spacing/punctuation, plus seamless Web Speech API fallback on Windows & Linux.
- **Silent Background Computer Control (macOS)**: Native `Accessibility + ScreenCaptureKit + Apple Vision` window-targeted automation that never steals your mouse or foreground focus, with hardcoded exclusion of password managers, macOS security dialogs, and hsocial's own approval UI. Every step returns the recognised words with their positions next to the picture, and clicking a field, typing and sending run as one batch that checks where the text landed before it sends.
- **Model Provider Switcher**: Manage and switch 30+ third-party API providers per Agent (Claude Code, Codex, Kimi Code, Gemini, Qwen Code, OpenCode), import presets from CC Switch, and push encrypted configs to paired desktops and headless Linux nodes (credited under MIT in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)).
- **Integrated Workspace Tools**: Built-in project PTY terminal (`Ctrl+\``) with one-click `Run` on shell blocks, embedded isolated/Chrome browser stage, interactive Artifact & multi-format document preview (`HTML`, `PDF`, `DOCX`, `XLSX`, `PPTX`, `CSV`, `SVG`, `Markdown`), macOS Dynamic Island status, selection-to-reply, and 1d–30d usage telemetry.
- **Bilingual Documentation & Community Templates**: Complete English and Simplified Chinese documentation (`README.md`, `README.zh-CN.md`, `desktop/README.md`, `deploy/linux-node/README.md`, `docs/en/*`, `docs/zh-CN/*`), `CONTRIBUTING.md`, `SECURITY.md`, and GitHub Issue/PR templates.

### Changed
- **Decentralized Zero-Cloud Architecture**: Removed cloud account systems, license/CDK gating, and hosted official relay dependencies. All paired devices communicate directly over LAN/Tailscale or optional self-hosted zero-knowledge WebSocket relays using Noise IK / IKpsk1.
- **Clean Open-Source Build Pipeline**: Removed frontend code obfuscation from the open-source desktop Vite build, pruned unused legacy dependencies, and added `macos_arm64` to `.github/workflows/desktop-release.yml`.

### Fixed
- **Antigravity Session Start**: One slow MCP server no longer holds up every new session for the full 7 seconds. The session starts once the other servers are ready; tools of a late server are available from the next message on.

## [0.5.0] - 2026-12-21

### Added
- Multi-device peer mesh, headless Linux execution node (`deploy/linux-node/`), persistent personal assistants, cross-device task delegation (`workbench_agents` MCP), encrypted file transfer, and bilingual Chinese/English desktop UI.

## [0.4.0] - 2026-12-16

### Added
- Side-by-side multi-format document preview (`PDF`, `DOCX`, `XLSX`, `HTML`), multi-account UID auto-reconciliation, Chrome `autoConnect` background capture, and native macOS/Windows installers.
