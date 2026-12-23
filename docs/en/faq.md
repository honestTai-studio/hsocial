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
Core CLI, MCP, Desktop Workbench, Git, Terminal, Browser automation, Artifacts, File Transfer, and Headless Linux Execution Nodes work cross-platform. Native **macOS Computer Control** and **Remote Desktop streaming** currently target macOS only (requiring Accessibility and Screen Recording permissions).
