# Capability Matrix / 能力矩阵

The open-source core ships with no built-in proprietary social platform source code. Platform adapters are distributed as hot-loadable plugin packages under `~/.hsocial/plugins/<id>/`. See [README.md](../README.md) · [简体中文](../README.zh-CN.md).

- Auto-generated from the platform registry via `npm run gen:capabilities`. Do not edit manually.

| Symbol | Meaning | Registry `status` | Behavior |
|---|---|---|---|
| ✓ | Full support | `implemented` | Runs normally |
| ◐ | Partial support (see `note`) | `implemented` | Runs with documented limits |
| ○ | Planned | `planned` | `NOT_IMPLEMENTED` (exit code 4) |
| — | Not applicable | unregistered | `UNSUPPORTED` (exit code 2) |

Built-in platforms: **none** (pure open-source core; install platform plugins from the official marketplace or local packages).

Run `hsocial platforms` after installing plugins to inspect the live capability matrix on your machine.
