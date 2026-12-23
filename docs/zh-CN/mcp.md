# MCP 服务与 Chrome CDP

[English](../en/mcp.md) · **简体中文**

hsocial 内置 **26 工具 stdio MCP 服务**，让主流 AI 编程与自动化 Agent 可以安全查询能力、执行平台命令、做只读会话体检以及通过 Chrome CDP 操控浏览器。

## 一键接入主流 AI 客户端

```bash
hsocial mcp install --agent claude   # Claude Code
hsocial mcp install --agent codex    # Codex CLI
hsocial mcp install --agent cursor   # Cursor
hsocial mcp install --agent kimi     # Kimi Code
hsocial mcp install --agent json     # 导出标准 JSON 配置片段
```

直接以 stdio 模式启动服务：

```bash
hsocial mcp serve
```

> **stdout 纯净约定**：MCP 模式下 stdout 严格只输出 JSON-RPC 协议帧，所有日志与诊断信息均写往 stderr。

## 安全机制与只读白名单

- **只读白名单**：标准读取动作（`get`、`list`、`search`、`related`、`media`、`items`、`replies`、`categories`、`suggest`、`hot`、`count`、`history`、`status`、`price`、`likes`、`collects`、`reposts`、`followers`、`following`、`rank`、`gifts`、`products`、`replays`、`subtitles`、`stats`）可直接执行。
- **写操作显式确认**：所有写入、删除、上传、下载与长连接监听动作（如 `publish`、`delete`、`send`、`download`、`upload`、`listen`）在 MCP 中默认拦截，必须显式传入 `confirm: true`。
- **预演模式（Dry-run）**：写操作前支持通过 `--dry-run`（或 MCP 预演参数）检查脱敏后的调用意图。
- **自动脱敏**：Cookie、Token、私钥与代理账密绝不会出现在 MCP 返回值或日志中。

## Chrome CDP 自动化与采集

MCP 服务内置 Chrome CDP 工具组，支持两种清晰隔离的连接模式：

| 模式 | 工具 / 命令 | 隔离标记 | 适用场景 |
| --- | --- | --- | --- |
| **独立隔离浏览器** | `browser_launch` | `dedicated` | 自动化采集、多号矩阵、独立持久化登录态 |
| **直连桌面 Chrome** | `browser_connect`（`autoConnect`） | `shared_desktop` | 复用正在使用的 Chrome 144+ 登录态，不主动轮换反踢主浏览器 |

### 连接你正在使用的 Chrome（Chrome 144+）

1. 在 Chrome 地址栏打开 `chrome://inspect/#remote-debugging` 开启远程调试，或启动 Chrome 时附带 `--remote-debugging-port=9222`。
2. hsocial 会安全解析 `DevToolsActivePort`（拒绝符号链接），在后台隔离标签页中采集凭证。
3. 标记为 `shared_desktop` 的凭证不会触发激进会话轮换，确保桌面主 Chrome 保持在线。

可通过 CLI 查看当前活跃浏览器会话：

```bash
hsocial browser sessions
```
