<div align="center">

# 🖥️ hsocial 桌面工作台与无头执行节点

**Tauri v2 · React 19 · Node.js Bridge · 4K/60fps 硬件远程桌面 · 本地语音输入 · 后台静默电脑操控**

[English](README.md) · **简体中文** · [← 返回主文档](../README.zh-CN.md)

</div>

---

hsocial 桌面客户端将你的 macOS / Windows 电脑、Linux 无头服务器与移动端连成一套私密的 **Noise IK / IKpsk1** 端到端加密个人 AI Agent 工作台 —— 零云端账号、零官方托管中继。

> 🏆 **首席赞助商**：[**HRouter**](https://hrouter.net/?s=hsocial_github-readme) · 可靠的 AI 编程模型路由（Claude Max / Codex / DeepSeek / Gemini）。在桌面端「**设置 → 模型供应商**」30 秒一键配置接入。赞助合作欢迎在线提交 [hsocial.app/#sponsor](https://hsocial.app/#sponsor) 或发邮件至 [sponsor@hsocial.app](mailto:sponsor@hsocial.app)。

---

## ✨ 核心特色功能

### 🖥️ 4K / 60fps 硬件级远程桌面（macOS & Windows）与手机投屏
- **macOS 原生管线**：基于 Apple **ScreenCaptureKit + VideoToolbox 硬件 H.264** 编码（`native/RemoteDesktop.swift`），提供最高 **4K（`3840px`）/ 60 fps** 低延迟画面传输。
- **Windows 原生 Rust 被控端**：独立静态链接程序（`native/remote-desktop-win/`），基于 **DXGI Desktop Duplication + GPU NV12 转换 + Media Foundation H.264 High**（硬件编码优先、自动软编回落）与 `SendInput` 键鼠文本及剪贴板同步，适配 Per-Monitor DPI v2，免额外安装运行库。
- **实时网络码率自适应**：依据实时 RTT 与帧确认拥塞反馈，自动在局域网（`12–40 Mbps`，超清档最高 `60 Mbps`）与跨网/中继/4G/5G（`1.2–20 Mbps`）间平滑调节画质与帧窗。
- **全端操控与 iPhone 投屏**：支持 Mac / Windows 电脑互控、iPhone 手势遥控电脑，也支持在 iPhone 端通过「投屏到…」将手机画面实时投射到电脑窗口（只看不可触控）。
- **零信任安全边界**：按已配对设备独立开关「允许遥控」（默认关闭），服务器永远不可反控你的个人电脑；被控端顶部常驻控制状态栏，随时一键断开。

### 🎙️ 本地隐私优先 · 实时语音输入
- **macOS 原生引擎**：调用系统级 `AVAudioEngine` + `SFSpeechRecognizer`（`native/VoiceInput.swift`），支持实时声波音量反馈、暂停/恢复以及中英混排自动空格与标点拼接。
- **跨平台无缝回落**：Windows 与 Linux 自动切换至 Web Speech API + Web Audio `AnalyserNode`，无需额外配置本地模型。
- **100% 本地识别**：语音数据绝不上传至任何 hsocial 服务器。

### 🤖 后台静默电脑操控（macOS）
- **不抢键鼠的窗口级自动化**：基于原生 **Accessibility + ScreenCaptureKit + Apple Vision**（`native/WorkspaceControl.swift`），点击与键盘输入直接投递至目标软件窗口 —— **不占用你的鼠标、键盘与前台焦点**，窗口被遮挡也能照常执行。
- **被完全挡住也能用**：窗口一点都看不见时，macOS 会让软件停止刷新画面。这时只把它挪开一点、露出 2 像素的边，Agent 用完再放回原位。只有在「设置 → 电脑控制」里选了「等我停手再切换」，才会短暂借用你的鼠标和键盘。
- **更少的来回**：每一步都会返回画面，以及画面里识别出的文字和位置，只能以文件形式收到截图的 Agent 不用再打开图片就能继续。点输入框、输入、发送可以一次完成；如果点击后画面没有变化，会先确认文字出现在这个输入框里，再发送。识别在本机完成，文字和截图一样会交给 Agent，但不会写进 hsocial 保存的会话记录。
- **自动还原与硬编码安全保险箱**：必要时短暂借用后自动还原焦点与鼠标，用户接管立即停止；系统级硬编码禁止操作密码管理器（`1Password`、`Bitwarden`、`KeePassXC`、Apple 钥匙串/密码）、系统安全授权弹窗以及 hsocial 自身审批弹窗。

### 🧠 多 Agent 会话、云端个人助理、共享记忆与设备 Mesh
- **7+ 主流 AI 引擎 & 官方登录**：统一调度 **Claude Code、Codex、Antigravity、Gemini、Kimi Code、Qwen Code 和 OpenCode**，支持在设置页直接调起官方登录（含远端服务器）、按智能体指定默认启动模型及运行中插话引导（支持引导 Codex）、同机共享 MCP（自动去重）与跨智能体本地共享记忆（自动拒写密钥）。
- **云端常驻个人助理 & 一键部署服务器**：填地址和密码即可一键在 Linux 服务器部署同版本无头节点、自建中继、HTTPS 与自动配对。个人助理常驻服务器 7×24 运行，支持一键登录 Google 官方 Workspace MCP（Gmail / Calendar / Drive / Docs / Sheets / Slides / Tasks / Contacts / Chat）、定时任务与发信卡片确认。
- **全设备 Mesh & 实时硬件监控**：一次配对自动互相引荐直连所有设备，最多 4 个自建中继自动择优与故障切换；左侧侧边栏统一列出所有设备会话并实时显示各设备的 **CPU / 内存 / 磁盘** 占用（悬停查看完整硬件规格）；用量页按设备优先展示剩余配额。
- **一键模型供应商切换**：在「**设置**」中按智能体管理 30+ 供应商预设（原生适配 [**HRouter**](https://hrouter.net/?s=hsocial_github-readme)、Anthropic、OpenAI、DeepSeek、Kimi、智谱、MiniMax、千问、OpenRouter、Ollama、LM Studio、vLLM 等），支持中转地址 + Key 一键接入、CC Switch 导入，以及跨设备复制时同步保留默认主模型。API Key 以 `0600` 权限落盘本机，绝不回传前端。

### 🛠️ 编程、内置浏览器、Artifact 预览与加密文件互传
- **Git 差异审查与分支管理**：直接操作本机或远端仓库（不复制代码），查看工作区与暂存区差异、切换或新建工作树分支，并可按项目开启 Git 差异共享。
- **内置项目终端**：按 ``Ctrl + ` `` 唤起，自动定位项目目录；回复内 Shell 代码块带一键「运行」按钮，输入框上方实时列出后台运行任务。
- **内置浏览器**：Agent 可在独立隔离档案或本机 Chrome 中调试本地服务与操作网页，首次访问站点、跨站切换与截图分享前明确确认，随时手动接管。
- **Artifact 与多格式文档预览**：会话卡片显示生成进度，点击可全屏等待或查看成品。按 Esc 或点击「返回对话」继续聊天。图片附件和回复中引用的本地图片直接显示在消息里。右侧栏仍可查看交互式 HTML 看板、PDF、DOCX、XLSX、PPTX、CSV、SVG 和 Markdown。
- **加密文件互传**：复用 Noise 加密通道分块传输（单文件上限 64 MiB，单主机收件箱上限 512 MiB / 256 条），支持断点续传与 SHA-256 完整性校验。
- **官方市场与作用域 MCP**：在「市场」按需安装官方/第三方 MCP 服务与热加载平台插件，按 Agent 与项目精确限定生效范围。

---

## 🗺️ 核心模块导航

| 模块 | 职责 |
| --- | --- |
| `src/App.tsx`、`src/views/NewSessionView.tsx`、`src/views/SessionView.tsx` | 主机与项目选择、任务编排、语音输入浮层、流式会话与审批交互 |
| `bridge/server.mjs`、`bridge/daemon.mjs` | 桌面端 Bridge 与 Linux 无头节点 JSON-RPC 服务 |
| `bridge/mobile-link.mjs`、`bridge/peer-mesh.mjs` | Noise IK/IKpsk1 配对、局域网/Tailscale/中继传输、权限与跨端同步 |
| `bridge/remote-desktop.mjs`、`bridge/stream-mux.mjs`、`native/RemoteDesktop.swift`、`native/remote-desktop-win/` | macOS & Windows 4K/60fps 硬件 H.264 采集、自适应 RTT 码率控制与键鼠输入回放 |
| `bridge/system-stats.mjs`、`src/lib/device-stats.ts` | 跨平台设备 CPU、内存、磁盘与硬件规格实时采集展示 |
| `scripts/gen-installer-assets.mjs`、`src-tauri/installer/` | 双语 macOS Retina DMG 与 Windows NSIS/WiX 安装包素材生成与本地化配置 |
| `bridge/voice-input.mjs`、`native/VoiceInput.swift`、`src/components/VoiceSkyOverlay.tsx` | macOS 原生语音识别与跨平台 Web Speech 听写 |
| `bridge/workspace-tools.mjs`、`bridge/workspace-{terminals,browser,computer}.mjs`、`native/WorkspaceControl.swift` | 项目 PTY 终端、内置浏览器自动化与 macOS 后台窗口静默控制 |
| `bridge/execution-context.mjs`、`bridge/acp-host.mjs` | 工作区隔离、权限校验、重试机制与各 Agent 适配器 |
| `bridge/file-transfers.mjs`、`bridge/file-preview.mjs`、`src-tauri/src/downloads.rs` | 分块加密文件传输、SHA-256 校验、多格式预览与原生保存 |
| `bridge/bot-manager.mjs`、`bridge/agent-collab-mcp.mjs` | 常驻助理（只在服务器上运行）、后台任务与 `workbench_agents` 跨机协作 MCP |
| `bridge/bot-routines.mjs`、`bridge/google-{auth,connect,mcp}.mjs`、`bridge/mcp-hub.mjs` | 助理定时任务、Google 登录与官方 MCP、同一台机器上共用的 MCP |
| `bridge/workbench-manager.mjs`、`bridge/provider-switch.mjs` | 项目管理、市场插件/MCP、技能与模型供应商切换 |

---

## 🚀 本地开发与构建

### 环境要求
- **Node.js**：`^22.22.2 || ^24.15.0 || >=26.0.0`
- **Rust**：`>= 1.85` 与 Cargo（编译原生 Tauri 桌面客户端时需要）

### 1. 先构建根目录核心 CLI

```bash
# 在仓库根目录执行
npm ci
npm run build
```

### 2. 启动开发预览

```bash
cd desktop
npm ci

# 方式 A：独立网页工作台（Bridge: 18621，Vite: 18620，独立数据目录 ~/.hsocial-workbench-web/）
npm run workbench:web

# 方式 B：标准浏览器开发预览
npm run dev:web

# 方式 C：原生 Tauri 桌面开发窗口
npm run dev
```

### 3. 构建生产安装包

```bash
# 在 desktop/ 目录执行
npm run gen:installer  # 按当前版本号重新生成 macOS DMG 与 Windows NSIS/WiX 品牌安装包素材
npm run build:ui       # 构建前端生产静态资源
npm run pack:runtime   # 打包独立 Node 运行时、Bridge 与平台原生辅助程序至 src-tauri/runtime/
npx tauri build        # 构建原生安装包（macOS .app/.dmg，Windows NSIS/MSI）
```

如需构建使用独立数据目录（`~/.hsocial-workbench/`）的 macOS 开发版，与正式版 `~/.hsocial/` 并存：

```bash
npm --prefix desktop run build:workbench
# 无 Apple Development 证书时可使用临时签名预览版：
npm --prefix desktop run build:workbench:adhoc
```

---

## 🐧 Linux 无头执行节点

无需图形界面即可在 Linux 服务器或 NAS 上运行常驻节点：

```bash
node desktop/bridge/daemon.mjs start --name studio-server

# 另开终端注册项目并配对设备
node desktop/bridge/daemon.mjs projects add /path/to/repo --name Studio
node desktop/bridge/daemon.mjs projects exports prj_example on
node desktop/bridge/daemon.mjs projects review prj_example on
node desktop/bridge/daemon.mjs pair
node desktop/bridge/daemon.mjs requests
node desktop/bridge/daemon.mjs approve <6位确认码> --grant confirm_writes
```

Docker Compose、`systemd` 守护进程与自建零知识 WebSocket 中继完整步骤见 [deploy/linux-node/README.zh-CN.md](../deploy/linux-node/README.zh-CN.md)。

---

## ⌨️ 快捷键速查

| 快捷键 | 功能 |
| --- | --- |
| `⌘N` / `Ctrl+N` | 新建会话 |
| `⌘J` / `Ctrl+J` | 展开 / 收起右侧面板（文件、Git 更改、预览） |
| ``Ctrl + ` `` | 展开 / 收起项目终端 |
| `⌘B` 或 `⌘\` | 展开 / 收起左侧侧边栏 |
| `⌘K` / `Ctrl+K` | 全局搜索与命令面板 |
| `⌘,` / `Ctrl+,` | 打开偏好设置 |
| `Shift + Tab` | 循环切换当前 Agent 权限模式 |
| `Alt + E` | 循环切换当前模型思考强度档位 |
| `Enter` / `Shift + Enter` | 发送消息 / 换行（兼容中文输入法组字） |

---

## ✅ 测试与质量门禁

```bash
cd desktop
npm run typecheck
npm run build:ui
npm test
node --test scripts/desktop.test.mjs
node --test scripts/peer-mesh.test.mjs
node scripts/pack-runtime.mjs --verify-only
cargo test --locked --manifest-path src-tauri/Cargo.toml
```
