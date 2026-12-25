# Frequently Asked Questions

**English** · [简体中文](../zh-CN/faq.md)

### Why does `hsocial platforms` show 0 platforms right after installing?
The open-source repository intentionally contains **only the core runtime** (CLI, 26-tool stdio MCP server, Chrome CDP automation, Plugin SDK, and Desktop/Linux workbench) and no bundled proprietary social platform source code. Install platform plugins via the Desktop **Marketplace** or drop compatible plugin packages into `~/.hsocial/plugins/<id>/` (see [Plugin SDK & Marketplace](plugins.md)).

### Do I need an account or license key to use hsocial?
**No.** hsocial has no cloud account system, no license/activation keys, and no hosted relay dependency. Everything runs locally on your machines and pairs directly over LAN, Tailscale, or your own self-hosted relay.

### Is my code, prompt history, or API key sent to any hsocial server?
**No.** Prompts, project files, credentials, and provider API keys remain strictly on your own devices. Paired hosts communicate over **Noise IK / IKpsk1** end-to-end encryption. Even if you deploy a self-hosted WebSocket relay, the relay only sees encrypted ciphertext and connection metadata.

### Does hsocial work behind a proxy?
Yes. Configure a global, per-platform, or per-account proxy via `hsocial config set proxy <url>`, pass `--proxy`, or rely on standard `HTTP_PROXY` / `HTTPS_PROXY` environment variables. See [Configuration & Proxies](configuration.md).

### Why did an MCP tool call fail with `CONFIRM_REQUIRED`?
Write, destructive, and long-running stream commands are guarded by the read-only allowlist. Pass `confirm: true` after reviewing the target and content, or run a dry-run preview first.

### Why did a command stop with exit code `5` (`RISK_CONTROL`)?
The upstream platform returned a rate-limit (`429`) or anti-bot challenge. hsocial automatically opens a local cooldown circuit breaker to protect your account. Run `hsocial auth health` to inspect active cooldowns and wait before retrying.

### Does Computer Control / Remote Desktop work on Windows or Linux?
- **Cross-platform**: Core CLI, 26-tool MCP, Desktop Workbench, Git, Terminal, Embedded Browser, Artifacts, Encrypted File Transfer, Device Mesh, and Headless Linux Execution Nodes work across macOS, Windows, and Linux.
- **4K / 60fps Hardware Remote Desktop**: Supported as a host on **both macOS** (`ScreenCaptureKit + VideoToolbox`) and **Windows** (standalone native Rust host using `DXGI + GPU NV12 + Media Foundation H.264` with automatic software fallback), controllable from macOS, Windows, and iPhone — plus view-only **iPhone-to-Desktop screen mirroring**.
- **Silent Background Computer Control**: Currently **macOS only** (uses native Accessibility, ScreenCaptureKit, and Apple Vision permissions).

### Why does macOS Gatekeeper or Windows SmartScreen warn on first launch?
Open-source builds without an EV code-signing certificate or Apple notarization ticket may trigger OS first-run warnings even though releases are built directly from this repository and accompanied by `SHA256SUMS.txt` and Ed25519-signed update manifests:
- **Windows**: Click **More info → Run anyway** on the SmartScreen prompt.
- **macOS**: If Gatekeeper blocks opening, go to **System Settings → Privacy & Security** and click **Open Anyway** (or verify `SHA256SUMS.txt` and run `xattr -dr com.apple.quarantine /Applications/hsocial.app`).

### Why does Google sign-in say it is not configured?
Google requires every distribution to register its own Desktop OAuth client (and restricted Gmail/Drive scopes require Google verification for public apps). To enable Google Workspace MCP in your own install or build, follow [Google sign-in](google-sign-in.md).
