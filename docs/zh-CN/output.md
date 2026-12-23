# 输出格式、翻页与退出码

[English](../en/output.md) · **简体中文**

除帮助信息（`--help`）外，hsocial 所有 CLI 命令都在 stdout 输出标准 JSON，方便脚本、管道与 AI Agent 确定性解析。

## JSON 信封（`-o json`，默认）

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

当 stdout 连接终端时自动缩进格式化；重定向或管道传输时自动输出紧凑单行 JSON。

## 流式 JSONL（`-o jsonl`）

适用于大列表采集和实时事件流（如 `live listen`、`msg listen`）：
- **stdout**：每行一个独立 JSON 对象（单条内容或单个实时事件）。
- **stderr**：进度日志以及结束时的一行汇总信封（含 `page.cursor` / `error`）。

## 文件导出与脚本示例

可通过 `--export <路径>` 直接导出为 `.json`、`.jsonl` 或 `.csv`，也可结合 `jq` 管道处理。完整可直接运行的 Shell 与 Node.js 示例脚本见 [docs/examples/](../examples/)。

## 翻页参数

| 参数 | 说明 |
| --- | --- |
| `--limit <N>` | 自动翻页并最多拉取 `N` 条 |
| `--cursor=<游标>` | 从上一次 `page.cursor` 返回的不透明游标续翻（建议用 `=` 避免以 `-` 开头的游标被误解析） |
| `--all` | 持续翻页直至 `page.has_more` 为 `false`（请注意平台频率限制） |

## 退出码约定

| 退出码 | 错误码 | 含义 | 是否可稍后重试 |
| --- | --- | --- | --- |
| `0` | — | 成功 | — |
| `1` | `ERROR` | 未分类或本地运行时错误 | 否 |
| `2` | `USAGE`、`UNSUPPORTED`、`CONFIRM_REQUIRED` | 参数错误、平台不支持或缺少写确认 | 否 |
| `3` | `AUTH_REQUIRED`、`AUTH_EXPIRED` | 未登录或登录态失效，需重新认证 | 否 |
| `4` | `NOT_IMPLEMENTED` | 注册表标记为 `planned` 的规划能力 | 否 |
| `5` | `RISK_CONTROL` | 触发平台风控 / 频控 / 人机验证 | 冷却后可重试 |
| `6` | `NETWORK` | 网络、TLS、DNS 或代理异常 | 是 |
| `7` | `UPSTREAM` | 上游平台业务报错（原始信息见 `error.detail`） | 视具体原因 |
