# Login, Session Isolation & Health Checks

**English** · [简体中文](../zh-CN/login.md)

## Multi-Account Storage

All credentials live strictly on your local machine under `~/.hsocial/auth/<platform>/<endpoint>/`:

- Directories use mode `0700`; credential JSON files use mode `0600`.
- Every write runs inside a cross-process file transaction (`withFileTransaction`) using atomic replace (`writeFileAtomic`) and `O_NOFOLLOW` symlink rejection.
- Account names match `^[a-z0-9][a-z0-9_-]{0,31}$` (`guest` is reserved).

## Authenticating an Account

Depending on what an installed platform plugin supports:

```bash
# Interactive login (browser / QR / cookie depending on plugin defaults)
hsocial <platform> auth login

# Import cookies via stdin (avoid passing secrets in shell arguments!)
pbpaste | hsocial <platform> auth login --method cookie --cookie -

# Add a second account with automatic UID-based slot reconciliation
hsocial <platform> auth login --auto-bind

# Switch active default account or log out
hsocial <platform> auth list
hsocial <platform> auth use <account>
hsocial <platform> auth logout -a <account>
```

> **Never pass raw cookies or tokens in CLI flags** — shell history and process listings may retain them. Prefer browser capture or `--cookie -` over stdin.

## Preventing Session Kicking (`dedicated` vs `shared_desktop`)

hsocial tracks how each credential was acquired:

- **`dedicated`** (captured from an isolated browser profile via `browser_launch`): Independent session; single-flight token/session rotation is safe.
- **`shared_desktop`** (captured from your live Chrome via `browser_connect`): Shared with your personal desktop browser; hsocial avoids proactive session rotations that could invalidate your main browser login.

If you run high-frequency automation or multiple accounts on the same platform, use `dedicated` isolated profiles.

## Health Checks & Circuit Breakers

```bash
# Offline audit: expiry, missing fields, isolation mode, and active risk cooldowns
hsocial auth health

# Include live online verification against the platform
hsocial auth health --verify

# Combined runtime + session audit
hsocial doctor --auth
```

When a platform responds with HTTP `429` or `RISK_CONTROL` (e.g., CAPTCHA), hsocial records a cooldown circuit breaker under `~/.hsocial/` and short-circuits further requests until cooldown expires, preventing repeated bans.
