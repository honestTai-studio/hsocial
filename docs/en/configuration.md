# Configuration & Proxies

**English** · [简体中文](../zh-CN/configuration.md)

hsocial stores user configuration in `~/.hsocial/config.toml` (override the home directory with `HSOCIAL_HOME`).

## Managing Settings via CLI

```bash
hsocial config path
hsocial config list
hsocial config get proxy
hsocial config set timeout 30
hsocial config set proxy http://127.0.0.1:7890
hsocial config unset proxy
```

## Supported Keys

| Key | Description | Example |
| --- | --- | --- |
| `proxy` | Global HTTP/HTTPS/SOCKS5 proxy URL | `http://127.0.0.1:7890` |
| `timeout` | Default HTTP request timeout in seconds (positive integer) | `30` |
| `<platform>.proxy` | Per-platform proxy override | `x.proxy = "socks5://127.0.0.1:1080"` |
| `<platform>.<account>.proxy` | Per-account proxy override | `x.work.proxy = "http://..."` |
| `<platform>.browser` | Custom absolute path to a local Chromium/Chrome executable | `/Applications/Google Chrome.app/...` |

## Proxy Precedence

Proxy resolution follows strict precedence from most specific to fallback:

1. `--proxy <url>` CLI flag
2. Per-account config (`<platform>.<account>.proxy`)
3. Per-platform config (`<platform>.proxy`)
4. Global config (`proxy` in `config.toml`)
5. Environment / OS system proxy (`HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`)
6. Direct connection (when no proxy is configured)

> Proxy credentials (`user:pass@host`) are automatically redacted as `***@host` in logs, errors, and CLI output.

## Key Environment Variables

| Variable | Description |
| --- | --- |
| `HSOCIAL_HOME` | Override data directory (default: `~/.hsocial`) |
| `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` | Standard proxy environment variables |
| `HSOCIAL_BRIDGE_PORT` | Override desktop Bridge port in development (default: `18621`) |
