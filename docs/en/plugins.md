# Plugin SDK & Marketplace

**English** · [简体中文](../zh-CN/plugins.md)

The hsocial open-source core is completely **platform-agnostic**. Platform adapters are installed at runtime under `~/.hsocial/plugins/<id>/` and discovered dynamically by the CLI, stdio MCP server, and desktop Bridge.

## Installing Plugins

### Via Desktop Marketplace
Open **hsocial Desktop → Marketplace** to browse and install official or community MCP servers and platform plugins with one click.

### Manual Local Installation
Extract any valid plugin archive into `~/.hsocial/plugins/<platform-id>/`:

```bash
mkdir -p ~/.hsocial/plugins/my-platform
tar -xzf my-platform-1.0.0.tgz -C ~/.hsocial/plugins/my-platform
hsocial platforms
```

To uninstall a plugin, remove its directory under `~/.hsocial/plugins/` (or click Uninstall in the Marketplace).

## Plugin Package Structure

Each plugin directory contains:

```text
~/.hsocial/plugins/<id>/
├── manifest.json     # Metadata: id, name, version, entry, sdkVersion
└── plugin.mjs        # ESM entrypoint exporting a Platform definition
```

### Example `manifest.json`

```json
{
  "id": "demo",
  "name": "Demo Platform",
  "version": "1.0.0",
  "entry": "plugin.mjs",
  "sdkVersion": "1"
}
```

### Host Core SDK (`Symbol.for('hsocial.pluginSdk')`)

Before importing external plugins, hsocial installs a frozen host SDK on `globalThis[Symbol.for('hsocial.pluginSdk')]` (`src/core/plugin-sdk.ts`). Plugins reuse the host's singletons for:

- `registry` (`definePlatform`, types, vocab)
- `auth-store` (transactional credential vault)
- `http` / `cookies` / `fingerprint` / `guard` / `session-lock`
- `errors` (`HsocialError`), `schemas`, `normalize`, `options`, `log`, `files`, `paths`

### Dynamic Platform Hooks

Platforms can opt into core capabilities purely through declarative `hooks` on their `PlatformDecl`:

| Hook | Purpose |
| --- | --- |
| `hooks.capture.spec` | Declare `loginUrl`, `domains`, `requiredCookies`, and `loginHint` so `hsocial browser` and Desktop Account Modal support one-click capture automatically |
| `hooks.capture.enrichCredential` | Enrich captured credentials with site-specific tokens or origin storage |
| `hooks.capture.verifyScope` | Verify a captured sub-site scope (e.g., creator studio) |
| `hooks.health` | Report safe boolean session checks, extra device metadata, or skip online verify |
| `hooks.mergeState` | Resolve concurrent CAS credential updates monotonically |
| `hooks.sensitiveGuard` | Apply stricter cross-account rate-limit guards when required |

See `src/core/registry.ts` and `tests/plugin-loader.test.ts` for exact TypeScript interfaces and working test fixtures.
