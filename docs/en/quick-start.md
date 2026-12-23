# Quick Start

**English** · [简体中文](../zh-CN/quick-start.md)

## Requirements

- **Node.js**: `^22.22.2 || ^24.15.0 || >=26.0.0`
- **OS**: macOS, Windows, or Linux

## Install from Source

```bash
git clone https://github.com/honestTai-studio/hsocial.git
cd hsocial
npm ci
npm run build
npm link
```

Verify your runtime environment:

```bash
hsocial version
hsocial doctor
```

A healthy core installation reports green checks for `node`, `home` (`~/.hsocial/`), `vm`, and `http`.

## Command Grammar

Every platform command follows a uniform four-part grammar:

```bash
hsocial <platform> <resource> <action> [args...] [options...]
```

Built-in global commands work with or without installed plugins:

```bash
hsocial platforms                 # List loaded platform plugins and commands
hsocial auth list                 # List saved accounts across platforms
hsocial auth health               # Offline health check (expiry, isolation, cooldowns)
hsocial doctor --auth             # Combined environment + credential audit
hsocial config list               # Inspect ~/.hsocial/config.toml
hsocial mcp install --agent json  # Print stdio MCP server config
```

## Four-Level Help

Inspect available commands at any level without making network calls:

```bash
hsocial --help
hsocial <platform> --help
hsocial <platform> <resource> --help
hsocial <platform> <resource> <action> --help
```

## Installing Platform Plugins

The open-source core ships with **0 built-in social platforms**. To add social or community adapters:

1. Open the desktop app → **Marketplace** and install the plugins or MCP servers you need, **or**
2. Extract a compatible plugin package into `~/.hsocial/plugins/<id>/` (see [Plugin SDK & Marketplace](plugins.md)).

Once installed, run `hsocial platforms` to verify it is mounted, then authenticate with `hsocial <platform> auth login`.
