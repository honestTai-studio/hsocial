# Output Formats, Paging & Exit Codes

**English** · [简体中文](../zh-CN/output.md)

Every non-help CLI command emits machine-readable JSON on stdout so shells, scripts, and AI Agents can parse results deterministically.

## JSON Envelope (`-o json`, Default)

```json
{
  "ok": true,
  "platform": "demo",
  "endpoint": "web",
  "account": "default",
  "resource": "item",
  "action": "search",
  "data": [],
  "page": {
    "cursor": "next_page_token",
    "has_more": true
  },
  "error": null
}
```

When stdout is a TTY, output is pretty-printed; when piped, it is compact single-line JSON.

## Streaming JSONL (`-o jsonl`)

For large lists or live event streams (`live listen`, `msg listen`), pass `-o jsonl`:
- **stdout**: One JSON object per line (individual items or events).
- **stderr**: Progress logs plus a final summary envelope containing `page.cursor` / `error`.

## Exporting to Files

Use `--export <path>` (supports `.json`, `.jsonl`, `.csv`) or pipe JSONL into tools like `jq`. See ready-to-run shell and Node.js examples in [docs/examples/](../examples/).

## Pagination Flags

| Flag | Description |
| --- | --- |
| `--limit <N>` | Maximum items to fetch across automatic page requests |
| `--cursor=<token>` | Resume from an opaque cursor returned in `page.cursor` (use `=` in case tokens start with `-`) |
| `--all` | Fetch until `page.has_more` is `false` (use carefully with rate limits) |

## Exit Codes

| Code | Error Code(s) | Meaning | Retryable? |
| --- | --- | --- | --- |
| `0` | — | Success | — |
| `1` | `ERROR` | Unclassified / local runtime error | No |
| `2` | `USAGE`, `UNSUPPORTED`, `CONFIRM_REQUIRED` | Bad arguments, unsupported capability, or missing confirmation | No |
| `3` | `AUTH_REQUIRED`, `AUTH_EXPIRED` | Missing or expired credentials — re-authenticate | No |
| `4` | `NOT_IMPLEMENTED` | Capability declared as `planned` | No |
| `5` | `RISK_CONTROL` | Platform anti-bot / rate limit / CAPTCHA triggered | After cooldown |
| `6` | `NETWORK` | Network, TLS, DNS, or proxy error | Yes |
| `7` | `UPSTREAM` | Platform business error (raw details in `error.detail`) | Depends |
