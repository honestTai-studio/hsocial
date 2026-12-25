# 常见问题（FAQ）

[English](../en/faq.md) · **简体中文**

### 为什么刚装好执行 `hsocial platforms` 显示 0 个平台？
开源仓库刻意**只包含核心运行时**（CLI、26 工具 stdio MCP 服务、Chrome CDP 自动化、插件 SDK 以及桌面/Linux 工作台），不内置任何闭源社交平台源码。你可以在桌面端「**市场**」按需安装平台插件，或手动将兼容插件解压至 `~/.hsocial/plugins/<id>/`（见 [插件 SDK 与官方市场](plugins.md)）。

### 使用 hsocial 需要注册账号或购买卡密吗？
**不需要。** hsocial 没有云端账号体系、没有卡密/激活码限制，也不依赖官方托管中继。所有服务运行在你自己的设备上，支持局域网、Tailscale 或自建中继互联。

### 我的代码、对话记录和 API Key 会上传到官方服务器吗？
**不会。** 代码、提示词、凭证与模型 API Key 全部保存在你自己的设备本地。已配对设备之间采用 **Noise IK / IKpsk1** 端到端加密通信；即使使用自建 WebSocket 中继，中继也只能盲转密文，看不到任何对话与文件内容。

### 如何配置网络代理？
支持通过 `hsocial config set proxy <地址>` 配置全局、单平台或单账号代理，也可通过命令行 `--proxy` 或标准环境变量 `HTTP_PROXY` / `HTTPS_PROXY` 生效，详见 [配置与网络代理](configuration.md)。

### 为什么调用 MCP 工具返回 `CONFIRM_REQUIRED`？
写入、删除与长连接动作受只读白名单门禁保护。请在核对目标与内容后显式传入 `confirm: true`，或先使用预演模式检查参数。

### 为什么命令返回退出码 `5`（`RISK_CONTROL`）？
上游平台触发了频率限制（HTTP `429`）或人机验证。hsocial 已在本地自动开启冷却熔断保护账号，可执行 `hsocial auth health` 查看冷却剩余时间，稍后再试。

### 电脑控制与远程桌面支持 Windows / Linux 吗？
- **全平台支持**：核心 CLI、26 工具 MCP、桌面工作台、Git、终端、内置浏览器、Artifact 预览、加密文件互传、设备 Mesh 与 Linux 无头节点均跨平台可用。
- **4K / 60fps 硬件远程桌面**：现已同时支持 **macOS**（`ScreenCaptureKit + VideoToolbox`）与 **Windows**（独立 Rust 原生被控端：`DXGI + GPU NV12 + Media Foundation H.264` 硬件编码与自动软编回落）作为被控主机，可从 Mac、Windows 和 iPhone 互控，同时支持 **iPhone 投屏到电脑**（只看不可触控）。
- **后台静默电脑操控**：目前仅支持 **macOS**（依赖系统「辅助功能」与「录屏与系统录音」权限）。

### 为什么首次安装时 Windows SmartScreen 或 macOS 提示安全拦截？
独立开源构建若尚未附带商业 EV 签名证书或 Apple 公证票据，浏览器下载后可能触发系统首次运行警告。你可以在 GitHub Releases 核对 `SHA256SUMS.txt` 与 Ed25519 签名更新清单确认安装包未被篡改：
- **Windows**：在 SmartScreen 蓝色弹窗中点击「**更多信息 → 仍要运行**」。
- **macOS**：若系统拦截打开，可在「**系统设置 → 隐私与安全性**」底部点击「**仍要打开**」（或在核对 `SHA256SUMS.txt` 后执行 `xattr -dr com.apple.quarantine /Applications/hsocial.app`）。

### 为什么点击 Google 登录提示「尚未配置」？
Google 要求每个分发方注册自己的 Desktop OAuth 客户端（且 Gmail / Drive 读取属于受限权限，面向公众开放需通过 Google 审核）。你可以按 [Google 登录指南](google-sign-in.md) 几分钟内填入自己的客户端凭证启用完整 Google Workspace MCP。
