<div align="center">

<img src="desktop/src-tauri/icons/128x128@2x.png" width="92" height="92" alt="hsocial logo" />

# hsocial

### Your Private Multi-Device AI Agent Command Center

**Orchestrate Claude Code, Codex, Antigravity, Gemini, Kimi Code, Qwen Code & OpenCode across Desktops, Linux Servers, and Mobile — with 4K/60fps Remote Desktop, Local Voice Input, Silent Computer Control, 26-Tool MCP, and Zero Cloud Lock-In.**

<p>
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p>
  <a href="https://hsocial.app"><img src="https://img.shields.io/badge/Website-hsocial.app-111827?style=for-the-badge&logo=googlechrome&logoColor=white" alt="Website" /></a>
  <a href="https://github.com/honestTai/hsocial/releases/latest"><img src="https://img.shields.io/github/v/release/honestTai/hsocial?style=for-the-badge&label=Latest%20Release&color=059669" alt="Latest Release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0-2563EB?style=for-the-badge" alt="AGPL-3.0 License" /></a>
  <a href="desktop/README.md"><img src="https://img.shields.io/badge/Desktop-Tauri%20v2%20%2B%20React%2019-06B6D4?style=for-the-badge&logo=tauri&logoColor=white" alt="Tauri v2" /></a>
  <a href="SECURITY.md"><img src="https://img.shields.io/badge/Crypto-Noise%20IK%20E2EE-7C3AED?style=for-the-badge" alt="Noise E2EE" /></a>
</p>

<p>
  <a href="#-sponsors">💖 Sponsors</a> ·
  <a href="#-latest-release--downloads">📦 Download v0.7.1</a> ·
  <a href="#-signature-features">✨ Features</a> ·
  <a href="#-why-hsocial">⚡ Comparison</a> ·
  <a href="#-quick-start">🚀 Quick Start</a> ·
  <a href="#-plugin-sdk--official-marketplace">🧩 Plugins</a> ·
  <a href="#-documentation">📚 Docs</a>
</p>

</div>

---

> ### 🏆 Premier Sponsor — [**HRouter**](https://hrouter.net) · Reliable AI Coding Model Router
>
> Power your **Claude Code**, **Codex**, **OpenCode**, and **hsocial** workflows with one unified, high-stability API gateway:
> - ✅ **100% Authentic Claude Fingerprint Verified** — Automated 24h verification for Claude Opus & Sonnet channels
> - ⚡ **Full Coding & Multimodal Lineup** — Claude Max (Claude Code), GPT Pro / Codex, DeepSeek, MiniMax, Gemini Image & GPT Image
> - 🚀 **30-Second One-Click Setup** — Seamless import into hsocial's built-in **Model Provider Switcher** or CC Switch → [**Get Started at hrouter.net**](https://hrouter.net/keys?connect=latest)

---

## ✨ Signature Features

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>🖥️ macOS &amp; Windows 4K / 60fps Hardware Remote Desktop &amp; Phone Mirroring</h3>
      Native <b>ScreenCaptureKit + VideoToolbox</b> on macOS and a standalone Rust host on Windows (<b>DXGI + GPU NV12 + Media Foundation H.264</b> hardware encoding with software fallback) with adaptive RTT bitrate control, multi-display switching, clipboard sync, cross-desktop &amp; iPhone touch control, plus <b>iPhone-to-Desktop screen mirroring</b> — all end-to-end encrypted over Noise with a per-device kill switch.
    </td>
    <td width="50%" valign="top">
      <h3>🎙️ Local Privacy-First Voice Input</h3>
      Speak complex coding or workflow prompts hands-free right into the composer. Powered natively on macOS by <b>AVAudioEngine + SFSpeechRecognizer</b> (live audio level waveform, pause/resume, smart CJK + English spacing &amp; punctuation) with automatic Web Speech fallback on Windows &amp; Linux. Zero voice data leaves your device.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>🤖 Silent Background Computer Control</h3>
      Let AI Agents open and operate macOS desktop apps via native <b>Accessibility + ScreenCaptureKit + Apple Vision</b> — clicks and typing go straight to the target window <b>without hijacking your mouse or foreground focus</b>. Password managers (1Password, Bitwarden, Keychain), OS auth prompts, and hsocial's own approval UI are hardcoded off-limits.
    </td>
    <td width="50%" valign="top">
      <h3>🧠 7+ AI Engines · Official Sign-In · Shared Memory &amp; Provider Switcher</h3>
      Run <b>Claude Code, Codex, Antigravity, Gemini, Kimi Code, Qwen Code, and OpenCode</b> with in-app official sign-in (local &amp; servers), per-agent default models and mid-run steering (including Codex), cross-agent local memory (refuses secrets), and machine-wide shared MCP servers. Switch 30+ API providers (including <b>HRouter</b>) or add any relay by URL + key, carrying default models when syncing to other devices.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>📱 Multi-Device Mesh · Cloud Assistants &amp; Live Hardware Telemetry</h3>
      Pair once and let your computers introduce your devices directly into a private <b>Noise IK / IKpsk1</b> mesh — LAN/Tailscale first, automatic fastest-relay selection &amp; failover across up to 4 self-hosted relays. Deploy a Linux server with HTTPS &amp; relay in one step, run 24/7 <b>server personal assistants</b> with Google official Workspace MCP sign-in, scheduled routines &amp; mail cards, and monitor live <b>CPU / memory / disk</b> right in the unified device sidebar.
    </td>
    <td width="50%" valign="top">
      <h3>🎨 Live Artifacts, Previews &amp; Encrypted File Transfer</h3>
      Render interactive <b>HTML dashboards, PDF, DOCX, XLSX, PPTX, CSV, SVG &amp; Markdown</b> side-by-side in <code>exports/</code> with customizable design rules. Transfer files up to 64 MiB over Noise with chunked resume &amp; SHA-256 verification, and share tracked Git diffs or exports per project.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>🌐 Embedded Browser, PTY Terminal &amp; Git Flow</h3>
      Toggle an integrated project PTY terminal (<code>Ctrl+`</code>) with one-click <code>Run</code> on shell code blocks and background task tracking. Inspect Git diffs &amp; switch worktree branches inline. Let Agents drive an isolated browser or your desktop Chrome with explicit per-site approvals.
    </td>
    <td width="50%" valign="top">
      <h3>🧩 Pure CLI, 26-Tool stdio MCP &amp; Plugin SDK</h3>
      Machine-readable JSON/JSONL CLI (<code>hsocial &lt;platform&gt; &lt;resource&gt; &lt;action&gt;</code>), strict read-only allowlist with explicit <code>confirm: true</code> write guards, Chrome CDP automation, and hot-loadable external plugins under <code>~/.hsocial/plugins/</code>.
    </td>
  </tr>
</table>

---

## ⚡ Why hsocial?

| Capability | **hsocial** | Single-Machine Terminal CLI | Cloud AI Coding SaaS |
| --- | :---: | :---: | :---: |
| **Multi-Engine (Claude Code + Codex + Gemini + 4 more)** | ✅ Unified UI + Handoff | ⚠️ Separate terminals | ❌ Locked to 1 vendor |
| **Zero Cloud Account / Zero Data Upload** | ✅ 100% Local + Noise E2EE | ✅ Local only | ❌ Cloud hosted |
| **Control Home/Office PC & Linux VPS from iPhone** | ✅ LAN / Tailscale / Self-Relay | ❌ No mobile / remote | ⚠️ Cloud-dependent |
| **4K/60fps Hardware Remote Desktop Built-In** | ✅ Native macOS &amp; Windows H.264 + Phone Mirroring | ❌ Requires 3rd-party tools | ❌ Not available |
| **Local Native Voice Dictation** | ✅ macOS Native + Web | ❌ Typing only | ⚠️ Cloud ASR |
| **Silent Background Desktop App Control** | ✅ Non-intrusive Window Lease | ❌ No GUI control | ❌ Browser/VM only |
| **One-Click Model Provider & Relay Switcher** | ✅ 30+ Presets + Remote Sync | ⚠️ Manual env / config edits | ❌ Locked |
| **Extensible 26-Tool MCP + Hot-Loadable Plugins** | ✅ Open Plugin SDK | ⚠️ Manual JSON wiring | ❌ Walled garden |

---

## 🏗️ Architecture

```mermaid
flowchart TB
    subgraph Clients["Your Devices (End-to-End Encrypted via Noise IK / IKpsk1)"]
        Desktop["🖥️ Desktop Workbench<br/>Tauri v2 + React 19<br/>Voice · Remote Desktop · Artifacts · Git"]
        Mobile["📱 Mobile Companion<br/>iOS Remote Control · Approvals · Transfers"]
    end

    Transport["🔐 LAN / Tailscale Direct (TCP 18642)<br/>or Self-Hosted Zero-Knowledge Relay (WSS)"]

    Desktop <--> Transport
    Mobile <--> Transport

    subgraph Hosts["Execution Hosts (Zero Cloud Accounts)"]
        MacHost["🍎 macOS / 🪟 Windows Node<br/>Bridge · PTY · Browser · Window Control · 4K H.264"]
        LinuxHost["🐧 Headless Linux VPS / NAS<br/>24×7 Daemon · Git · Scoped MCP · Optional Relay"]
    end

    Transport <--> MacHost
    Transport <--> LinuxHost

    subgraph Core["hsocial Open-Source Core Runtime"]
        Runtime["⚙️ CLI + 26-Tool stdio MCP + Chrome CDP + Plugin SDK"]
        Plugins["🧩 Hot-Loaded Plugins & Scoped MCP<br/>(~/.hsocial/plugins/ · Official Marketplace)"]
        Engines["🧠 AI Engines & Model Providers<br/>Claude Code · Codex · Antigravity · Gemini · Kimi · Qwen · OpenCode<br/>Powered by HRouter / Official / Local Ollama"]
    end

    MacHost --> Runtime
    LinuxHost --> Runtime
    Runtime --> Plugins
    Runtime --> Engines
```

---

## 📦 Latest Release & Downloads

**Current Release: [`v0.7.1`](CHANGELOG.md#071---2026-12-24)** — Fixes desktop auto-update restart on macOS & Windows and ships with the **native Rust Windows Remote Desktop host**, **24/7 server personal assistants & one-step VPS deployment**, **Google official Workspace MCP sign-in**, **multi-device mesh with auto-relay failover**, **live CPU/memory/disk device telemetry**, **iPhone screen mirroring**, **shared cross-agent memory**, and **redesigned bilingual macOS `.dmg` & Windows NSIS / WiX installers**.

| Platform | Artifact | Download |
| --- | --- | --- |
| **macOS (Apple Silicon)** | `hsocial_0.7.1_macos_aarch64.dmg` (Bilingual Retina Studio DMG) | [GitHub Releases](https://github.com/honestTai/hsocial/releases/latest) · [Official Website](https://hsocial.app/#download) |
| **macOS (Intel x64)** | `hsocial_0.7.1_macos_x64.dmg` (build from source) | [GitHub Releases](https://github.com/honestTai/hsocial/releases/latest) · [Official Website](https://hsocial.app/#download) |
| **Windows (x64)** | `hsocial_0.7.1_windows_x64-setup.exe` (Branded EN/ZH Setup) | [GitHub Releases](https://github.com/honestTai/hsocial/releases/latest) · [Official Website](https://hsocial.app/#download) |
| **iOS Companion (iPhone)** | TestFlight Public Beta (`0.2.0`) | [Join TestFlight Beta](https://testflight.apple.com/join/FnP6fz5z) · [Official Website](https://hsocial.app/#download) |
| **Linux Server / NAS** | Docker Compose / bare-metal `systemd` | [Headless Node Guide](deploy/linux-node/README.md) |
| **Core CLI & MCP** | Node.js `22 / 24 / 26` | Build from source (`npm ci && npm run build && npm link`) |

> All official desktop auto-update manifests are **Ed25519 cryptographically signed** and SHA-256 verified before installation. Full history in [CHANGELOG.md](CHANGELOG.md).

---

## 🚀 Quick Start

### Prerequisites

- **Node.js**: `^22.22.2 || ^24.15.0 || >=26.0.0`
- **Rust**: `>= 1.85` *(only required when compiling the native Tauri desktop app)*

### 1. Desktop Workbench (Fastest Way to Experience Everything)

```bash
git clone https://github.com/honestTai/hsocial.git
cd hsocial

# 1. Build the open-source core runtime
npm ci && npm run build

# 2. Launch the Desktop Workbench
cd desktop && npm ci
npm run workbench:web      # Browser workbench at http://127.0.0.1:18620
# or
npm run dev                # Native Tauri v2 desktop window
# or
npx tauri build            # Build native macOS (.app/.dmg) or Windows (.exe/.msi) installer
```

> 📖 Full desktop guide (4K Remote Desktop, Voice Input, macOS Computer Control, Shortcuts & Multi-Device Pairing): **[desktop/README.md](desktop/README.md)**

### 2. Core CLI & 26-Tool stdio MCP

```bash
# Link the CLI globally after `npm run build`
npm link
hsocial doctor

# Connect the 26-tool stdio MCP server to your AI client in one command
hsocial mcp install --agent claude   # Claude Code
hsocial mcp install --agent codex    # Codex CLI
hsocial mcp install --agent cursor   # Cursor
hsocial mcp install --agent kimi     # Kimi Code
hsocial mcp install --agent json     # Print standard JSON snippet
```

### 3. 24×7 Headless Linux Node & Self-Hosted Zero-Knowledge Relay

Turn any Linux VPS, home mini-PC, or NAS into a private remote execution host & optional zero-knowledge relay:

```bash
cd deploy/linux-node
docker compose up -d --build

# Generate QR code & 8-char pairing code
docker exec -it hsocial-node node /app/dist-linux/daemon.js pair
```

> 📖 Full Docker Compose & bare-metal `systemd` guide: **[deploy/linux-node/README.md](deploy/linux-node/README.md)**

---

## 🧩 Plugin SDK & Official Marketplace

The open-source core ships with **zero hardcoded proprietary social platform source code** — keeping the repository clean, auditable, and universally extensible:

- **One-Click Marketplace**: Browse and install official or community MCP servers and platform adapters from **hsocial Desktop → Marketplace**, scoped per Agent and per project.
- **Hot-Loadable Plugin Runtime**: Drop any compatible package into `~/.hsocial/plugins/<id>/` and both CLI and MCP pick up its commands, capture specs, and health hooks immediately — no core rebuild required.

```bash
hsocial platforms          # Inspect currently mounted plugins and capabilities
hsocial auth health        # Offline audit: expiry, session isolation & rate-limit cooldowns
hsocial doctor --auth      # Combined runtime + session health check
```

👉 Want to build your own adapter? Read **[docs/en/plugins.md](docs/en/plugins.md)** & **[CONTRIBUTING.md](CONTRIBUTING.md)**.

---

## 💖 Sponsors

hsocial is free, open-source software maintained independently with no cloud paywalls or license keys. Both **brands** and **individual developers** can apply for a sponsor slot — sponsorship directly supports ongoing desktop, mobile, Linux node, and MCP runtime development.

<table>
  <thead>
    <tr>
      <th width="22%">Sponsor</th>
      <th width="16%">Tier</th>
      <th>Description</th>
      <th width="18%">Link</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td align="center">
        <strong><a href="https://hrouter.net">⚡ HRouter</a></strong><br/>
        <sub>AI Coding Model Router</sub>
      </td>
      <td align="center">
        <img src="https://img.shields.io/badge/Premier-%231%20Sponsor-F59E0B?style=flat-square" alt="Premier Sponsor" />
      </td>
      <td>
        <strong>Reliable AI Coding Model Router</strong> — 24h automated 100% Claude Opus/Sonnet fingerprint verification, full support for <b>Claude Code (Claude Max)</b>, <b>Codex / GPT Pro</b>, <b>DeepSeek</b>, <b>MiniMax</b>, and <b>Gemini / GPT Image</b>. Works natively in hsocial's Model Provider Switcher in 30 seconds.
      </td>
      <td align="center">
        <a href="https://hrouter.net"><strong>hrouter.net ↗</strong></a><br/>
        <a href="https://hrouter.net/keys?connect=latest"><sub>Quick Connect</sub></a>
      </td>
    </tr>
    <tr>
      <td align="center">
        <strong>✨ Your Brand Here</strong>
      </td>
      <td align="center">
        <img src="https://img.shields.io/badge/Company-Open%20Slot-2563EB?style=flat-square" alt="Company Sponsor Slot" />
      </td>
      <td>
        Showcase your AI product, API router, cloud infrastructure, or developer tool across the GitHub README, official website (<code>hsocial.app</code>), and desktop release notes.
      </td>
      <td align="center">
        <a href="https://hsocial.app/#sponsor"><strong>Apply Online ↗</strong></a><br/>
        <a href="mailto:sponsor@hsocial.app"><sub>sponsor@hsocial.app</sub></a>
      </td>
    </tr>
    <tr>
      <td align="center">
        <strong>💚 Community Backers</strong>
      </td>
      <td align="center">
        <img src="https://img.shields.io/badge/Personal-Open%20Slot-16A34A?style=flat-square" alt="Personal Sponsor Slot" />
      </td>
      <td>
        Individual developers and teams supporting hsocial appear on the official thank-you wall at <code>hsocial.app</code>.
      </td>
      <td align="center">
        <a href="https://hsocial.app/#sponsor"><strong>Support hsocial ↗</strong></a>
      </td>
    </tr>
  </tbody>
</table>

### 📮 How to Apply for Sponsorship

- **Online Form (Recommended)**: Submit your application at **[hsocial.app/#sponsor](https://hsocial.app/#sponsor)** — triggers an instant notification to the maintainer via Resend and enters the official portal review queue for one-click publishing.
- **Direct Email**: Send an email to **[sponsor@hsocial.app](mailto:sponsor@hsocial.app)** with your **Brand / Name**, **Desired Tier** (`Premier` / `Company` / `Personal`), **One-line Tagline**, **Website URL**, and **Logo URL**.

---

## 📚 Documentation

| Topic | English | 简体中文 |
| --- | --- | --- |
| **Docs Hub** | [docs/README.md](docs/README.md) | [docs/zh-CN/README.md](docs/zh-CN/README.md) |
| **Desktop Workbench & Nodes** | [desktop/README.md](desktop/README.md) | [desktop/README.zh-CN.md](desktop/README.zh-CN.md) |
| **Linux Node & Private Relay** | [deploy/linux-node/README.md](deploy/linux-node/README.md) | [deploy/linux-node/README.zh-CN.md](deploy/linux-node/README.zh-CN.md) |
| **Google sign-in (Gmail, Calendar and more)** | [docs/en/google-sign-in.md](docs/en/google-sign-in.md) | [docs/zh-CN/google-sign-in.md](docs/zh-CN/google-sign-in.md) |
| **CLI Quick Start** | [docs/en/quick-start.md](docs/en/quick-start.md) | [docs/zh-CN/quick-start.md](docs/zh-CN/quick-start.md) |
| **MCP & Chrome CDP** | [docs/en/mcp.md](docs/en/mcp.md) | [docs/zh-CN/mcp.md](docs/zh-CN/mcp.md) |
| **Plugin SDK & Marketplace** | [docs/en/plugins.md](docs/en/plugins.md) | [docs/zh-CN/plugins.md](docs/zh-CN/plugins.md) |
| **Login, Isolation & Health** | [docs/en/login.md](docs/en/login.md) | [docs/zh-CN/login.md](docs/zh-CN/login.md) |
| **Configuration & Proxies** | [docs/en/configuration.md](docs/en/configuration.md) | [docs/zh-CN/configuration.md](docs/zh-CN/configuration.md) |
| **Output Formats & Exit Codes** | [docs/en/output.md](docs/en/output.md) | [docs/zh-CN/output.md](docs/zh-CN/output.md) |
| **Docker** | [docs/en/docker.md](docs/en/docker.md) | [docs/zh-CN/docker.md](docs/zh-CN/docker.md) |
| **FAQ** | [docs/en/faq.md](docs/en/faq.md) | [docs/zh-CN/faq.md](docs/zh-CN/faq.md) |
| **Capability Matrix (Auto)** | [docs/capabilities.md](docs/capabilities.md) | [docs/capabilities.md](docs/capabilities.md) |
| **Contributing & Security** | [CONTRIBUTING.md](CONTRIBUTING.md) · [SECURITY.md](SECURITY.md) | [贡献指南](docs/zh-CN/contributing.md) · [安全策略](docs/zh-CN/security.md) |

---

## 🤝 Contributing & Community

Contributions of all kinds — bug reports, desktop features, docs improvements, and community platform plugins — are warmly welcome!

- Read **[CONTRIBUTING.md](CONTRIBUTING.md)** for dev setup, verification commands, and plugin guidelines.
- Read **[SECURITY.md](SECURITY.md)** for our cryptographic trust model and private vulnerability reporting.
- ⭐ If **hsocial** saves you time across devices, please consider giving the repository a **Star**!

---

## 📄 License & Acknowledgments

Copyright © 2026 **honestTai-studio**.

Licensed under the **[GNU Affero General Public License v3.0 (AGPL-3.0)](LICENSE)**. Commercial use is permitted under AGPL-3.0 terms: if you distribute modified versions or offer a modified version over a network, you must provide the complete corresponding source code under the same license.

Third-party attributions (including model provider presets and card design inspired by [CC Switch](https://github.com/farion1231/cc-switch) under MIT) are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
