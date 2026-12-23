# Security Policy

**English** · [简体中文](docs/zh-CN/security.md)

## Security Architecture & Boundaries

hsocial is designed for personal, local-first AI Agent orchestration without central cloud accounts:

- **End-to-End Encrypted Device Mesh**: Paired desktops, headless Linux nodes, and mobile clients communicate over **Noise IK / IKpsk1**. Self-hosted WebSocket relays blindly forward encrypted ciphertext and cannot read session content, credentials, or files (relays only observe connection metadata such as host IDs and online timestamps, plus short-lived 5-minute TTL pairing tokens when 8-char pairing codes are used).
- **Explicit Pairing & Least-Privilege Grants**: Pairing requires out-of-band verification of a 6-digit Noise handshake confirmation code. Each paired device receives an explicit grant (`readonly`, `confirm_writes`, or `full`; mobile devices are capped at `confirm_writes`). Remote desktop control is disabled by default per device and revocable immediately.
- **Local Credential Vault**: Credentials and provider keys are stored exclusively on the execution host under `~/.hsocial/` with strict permissions (`0700` directories, `0600` files), `O_NOFOLLOW` symlink rejection, and atomic transaction locks. Secrets are redacted from stdout, stderr, logs, and MCP tool responses.
- **Session Isolation**: Browser capture distinguishes between `dedicated` isolated profiles and `shared_desktop` Chrome connections so hsocial never rotates or invalidates your primary desktop browser session.
- **MCP Safety Controls**: Read-only actions are strictly allowlisted. Write, destructive, and streaming MCP actions require explicit `confirm: true`.

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues.**

If you discover a vulnerability in hsocial (including credential leaks, symlink/path traversal issues, Noise handshake/relay weaknesses, or MCP permission bypasses):

1. Use **GitHub Private Vulnerability Reporting** under this repository's **Security → Advisories** tab, or contact the maintainers directly via the contact channels listed on `https://hsocial.app`.
2. Provide a clear description, affected version/commit, reproduction steps, and potential impact.
3. We aim to acknowledge reports within **72 hours** and work with you on a coordinated fix and disclosure timeline.

## Supported Versions

Security fixes are applied to the latest release line on the default branch.
