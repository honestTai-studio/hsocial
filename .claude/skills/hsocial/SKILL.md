---
name: hsocial
description: 使用 hsocial CLI（honestTai-studio/hsocial）统一管理与操作通过官方插件市场按需安装的社交与扩展平台插件：覆盖搜索、详情、评论、用户、推荐流、媒体下载、发布互动、直播弹幕并输出标准 JSON。每当需要查询、采集、导出、监听或操作已安装平台账号与内容时使用。
---

# hsocial Agent 操作指南

**hsocial**（`honestTai-studio/hsocial`）是一套开源跨平台个人 Agent 工作台、纯 CLI 与 26 工具 stdio MCP 运行时。开源核心不含内置闭源平台源码，社交与扩展平台适配器均通过官方插件市场（`~/.hsocial/plugins/`）按需热加载安装。

`stdout` 严格只输出结构化 JSON（或 JSONL），进度提示、日志与登录引导全部输出到 `stderr`。

## 环境预检

动手前先确认命令可用并查询当前已加载的平台插件：

```bash
hsocial version
hsocial doctor
hsocial platforms
```

如果当前对话已接入 `hsocial` MCP 服务（`hsocial mcp`），可直接调用 `hsocial_platforms`、`hsocial_run`、`browser_launch`、`browser_capture_session` 完成全流程自动化（包括打开 Chrome 引导用户登录并自动采集 Cookie 与真实设备指纹到 `~/.hsocial/`）。

## 按需查阅文档

本文件是总览与行为约束，实际执行任务时只需打开对应的 1–2 个文档，无需通读全部文件：

| 任务场景 | 对应文档 |
|---|---|
| 搜索、翻页、采集导出、媒体下载、跨平台汇总 | [workflows/collect.md](workflows/collect.md) |
| 发布、编辑、评论、点赞收藏、关注、删除等写操作 | [workflows/write.md](workflows/write.md) |
| 直播弹幕监听、私信收发与值守 | [workflows/live-msg.md](workflows/live-msg.md) |
| 报错排查（未登录、风控、不支持、网络与代理） | [workflows/errors.md](workflows/errors.md) |
| 查阅全局命令、标准词表、选项与输出结构 | [reference/commands.md](reference/commands.md) |

## 扩展平台插件

社交与扩展平台均未硬编码进开源核心。用户可在桌面端「市场」一键安装（写入 `~/.hsocial/plugins/<id>/` 后 CLI 与 MCP 自动热加载），执行 `hsocial platforms` 可随时查看当前已激活的全部平台、命令状态与参数定义。

## 命令语法

```bash
hsocial <platform> <resource> <action> [参数...] [选项...]
```

- **统一词表**：所有平台共用规范资源与动作名——视频、推文一律称 `item`，搜索称 `search`，收藏夹称 `folder`，私信称 `msg`。使用平台原生称呼会返回 `UNSUPPORTED`，并在 `error.hint` 中提示规范命令。
- **灵活参数**：位置参数可直接传 ID、完整 URL（含分享短链）或平台自然标识；用户参数支持 `me`。
- **边界规则**：以 `-` 开头的位置参数必须放在 `--` 之后；选项可放在命令行的任意位置。

## 调用前先查能力

执行前先用内置元数据查询：

```bash
hsocial platforms <platform>             # 输出 JSON：各命令的 status（implemented / planned）、auth 与 note
hsocial <platform> item search --help    # 查看精确参数、支持选项、合法筛选值、登录要求与输出类型
```

## 输出信封与退出码

默认模式（`-o json`）下，`stdout` 只输出一个完整 JSON 信封；流式模式（`-o jsonl`）下，`stdout` 每行输出一条 `data` 对象，汇总信封（含 `page` 与 `error`）打印在 `stderr` 最后一行。

```json
{
  "ok": true,
  "platform": "demo",
  "resource": "item",
  "action": "get",
  "account": "default",
  "data": {},
  "page": null,
  "error": null
}
```

命令失败时 `ok` 为 `false`，`error` 结构为 `{ code, message, hint, detail }`。**第一时间读取 `error.hint`**。

| 退出码 | 错误码 | 含义与首要动作 |
|---|---|---|
| `0` | — | 执行成功 |
| `2` | `USAGE` / `UNSUPPORTED` / `CONFIRM_REQUIRED` | 参数错误 / 平台不支持 / 危险操作缺少 `-y` |
| `3` | `AUTH_REQUIRED` / `AUTH_EXPIRED` | 未登录或登录失效，交由用户本人完成登录 |
| `4` | `NOT_IMPLEMENTED` | 命令规划中，不要重试 |
| `5` | `RISK_CONTROL` | 触发平台风控，立即停止，禁止循环重试 |
