# hsocial 文档中心

[English](../README.md) · **简体中文**

## 使用与开发指南

| 文档 | 说明 |
| --- | --- |
| [CLI 快速上手](quick-start.md) | 从源码安装 CLI、运行 `hsocial doctor` 与执行首批命令 |
| [MCP 与 Chrome CDP](mcp.md) | 将 26 工具 stdio MCP 接入 Claude Code / Codex / Cursor / Kimi Code 并使用 Chrome 自动化 |
| [插件 SDK 与官方市场](plugins.md) | 安装官方市场插件或开发自己的热加载平台适配器 |
| [Google 登录](google-sign-in.md) | 让助理通过 Google 官方 MCP 使用 Gmail、日历、云端硬盘等 |
| [登录、会话隔离与健康体检](login.md) | 管理多账号凭证、防止与桌面浏览器互踢以及离线/在线体检 |
| [配置与网络代理](configuration.md) | `config.toml`、代理优先级、超时与自定义 Chromium 路径 |
| [输出格式、翻页与退出码](output.md) | 解析 JSON/JSONL 信封、游标翻页、导出 CSV/JSON 与错误处理 |
| [Docker 运行指南](docker.md) | 非 root 容器化运行核心 CLI 与持久化目录挂载 |
| [常见问题](faq.md) | 关于平台插件、隐私安全、代理、Chrome 连接与风控的常见解答 |

## 参考资料

- [能力矩阵（自动生成）](../capabilities.md)
- [桌面工作台与执行节点](../../desktop/README.zh-CN.md)
- [Linux 无头节点与自建中继](../../deploy/linux-node/README.zh-CN.md)
- [Shell 与 Node.js 脚本示例](../examples/)
- [贡献指南](contributing.md) · [安全策略](security.md)
