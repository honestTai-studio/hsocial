<div align="center">

<img src="https://hsocial.app/media/logo.png" width="88" height="88" alt="hsocial logo" />

# hsocial

### 让你的所有电脑，成为你的 AI 团队。

让 Codex 在 Mac 上写代码，让 Claude Code 在 Linux 服务器上查日志。<br />
出门后，用 iPhone 查看进度、审批请求，必要时直接接管桌面。

**hsocial 是开源的 AI Agent 工作台，支持 macOS、Windows 和 Linux，设备间通信采用端到端加密。**

<p>
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

<p>
  <a href="https://github.com/honestTai/hsocial/releases/latest"><img src="https://img.shields.io/github/v/release/honestTai/hsocial?style=for-the-badge&label=%E4%B8%8B%E8%BD%BD&color=059669" alt="最新版本" /></a>
  <a href="https://hsocial.app"><img src="https://img.shields.io/badge/%E5%AE%98%E7%BD%91-hsocial.app-111827?style=for-the-badge&logo=googlechrome&logoColor=white" alt="官网" /></a>
  <a href="https://testflight.apple.com/join/FnP6fz5z"><img src="https://img.shields.io/badge/iOS-TestFlight%20%E5%85%AC%E6%B5%8B-0A84FF?style=for-the-badge&logo=apple&logoColor=white" alt="iOS TestFlight" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0-2563EB?style=for-the-badge" alt="AGPL-3.0 许可证" /></a>
  <a href="docs/zh-CN/security.md"><img src="https://img.shields.io/badge/%E5%AE%89%E5%85%A8-Noise%20IK%20%E7%AB%AF%E5%88%B0%E7%AB%AF%E5%8A%A0%E5%AF%86-7C3AED?style=for-the-badge" alt="Noise 端到端加密" /></a>
</p>

<p>
  <a href="#-宣传片预览">🎬 宣传片</a> ·
  <a href="#-实拍界面">📸 界面预览</a> ·
  <a href="#-核心特色功能">✨ 核心功能</a> ·
  <a href="#-安全与信任边界">🔒 安全边界</a> ·
  <a href="#-最新版本与下载">📦 下载</a> ·
  <a href="#-快速开始">🚀 快速开始</a> ·
  <a href="#-赞助商">💖 赞助商</a> ·
  <a href="#-文档导航">📚 文档</a>
</p>

</div>

---

## 🎬 宣传片预览

<div align="center">
  <a href="https://hsocial.app/media/hero-launch.mp4">
    <img src="https://hsocial.app/media/hsocial-launch-preview.gif" width="820" alt="hsocial 宣传片预览 —— 多引擎 AI Agent 工作台、Noise 端到端加密跨设备协同、4K/60fps 远程桌面与审批门禁" />
  </a>
  <p>
    <a href="https://hsocial.app/media/hero-launch.mp4"><strong>▶ 观看完整 4K / 60fps 宣传片（15s，MP4）</strong></a>
    &nbsp;·&nbsp;
    <a href="https://hsocial.app"><strong>前往官网带声交互体验 ↗</strong></a>
  </p>
</div>

---

## 📸 实拍界面

<table>
  <tr>
    <td width="40%" align="center" valign="bottom">
      <img src="https://hsocial.app/media/desktop-home.webp" alt="hsocial 桌面指挥中心" />
      <br /><sub><b>指挥中心</b> —— 多引擎统一任务入口</sub>
    </td>
    <td width="40%" align="center" valign="bottom">
      <img src="https://hsocial.app/media/desktop-session.webp" alt="hsocial 实时会话与文件、Git、预览、浏览器、控屏面板" />
      <br /><sub><b>实时会话</b> —— 对话、文件、Git、预览与控屏同窗</sub>
    </td>
    <td width="20%" align="center" valign="bottom">
      <img src="https://hsocial.app/media/ios-home.webp" alt="hsocial iOS 伴侣端扫码配对" />
      <br /><sub><b>iOS 伴侣端</b> —— 扫码即连</sub>
    </td>
  </tr>
</table>

---

## ✨ 核心特色功能

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>🧠 7+ 主流 AI 引擎 · 官方登录 · 共享记忆</h3>
      统一调度 <b>Claude Code、Codex、Antigravity、Gemini、Kimi Code、Qwen Code 和 OpenCode</b>，支持设置页直连官方命令登录、按智能体配置默认模型与运行中插话引导（支持 Codex）、跨智能体本地共享记忆（自动拒写密钥）与同机共享 MCP。内置 30+ 供应商预设，支持中转地址+Key 一键接入并跨机同步主模型。
    </td>
    <td width="50%" valign="top">
      <h3>🖥️ macOS &amp; Windows 双端 4K / 60fps 硬件远程桌面 &amp; 手机投屏</h3>
      macOS 采用原生 <b>ScreenCaptureKit + VideoToolbox</b>，Windows 采用独立 Rust 被控端（<b>DXGI + GPU NV12 + Media Foundation H.264</b> 硬件编码与自动软编回落）。支持实时 RTT 码率自适应、多显示器、剪贴板互通、电脑互控、iPhone 手势遥控及 <b>iPhone 投屏到电脑</b>，全程 <b>Noise 端到端加密</b>。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>🤖 后台静默电脑操控（macOS）</h3>
      基于原生 <b>Accessibility + ScreenCaptureKit + Apple Vision</b>，让 Agent 直接向目标软件窗口投递点击与输入 —— <b>不抢占你的鼠标、键盘和当前前台软件</b>，窗口被遮挡也能工作。系统级硬编码隔离 1Password、Bitwarden、钥匙串、系统授权弹窗及 hsocial 审批界面。
    </td>
    <td width="50%" valign="top">
      <h3>🎙️ 本地隐私优先 · 实时语音输入</h3>
      动口不动手，直接把复杂需求口述给 Agent。macOS 原生采用 <b>AVAudioEngine + SFSpeechRecognizer</b>，支持实时音量波形、暂停/继续与中英混排自动空格标点；Windows / Linux 自动回落 Web Speech API。语音全程本地识别，零云端录音上传。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>📱 全设备 Mesh 组网 · 云端个人助理与硬件监控</h3>
      一次配对自动互相引荐，连成私有 <b>Noise IK / IKpsk1</b> Mesh 网络；优先 <b>局域网 / Tailscale 直连</b>，跨网在最多 4 个自建零知识中继间自动择优并故障切换。支持<b>一键部署服务器与 HTTPS</b>、7×24 <b>云端个人助理</b>（支持接入 <a href="docs/zh-CN/google-sign-in.md">Google 官方 Workspace MCP</a> + 定时任务 + 发信卡片确认），侧边栏实时展示 <b>CPU / 内存 / 磁盘</b>状态。
    </td>
    <td width="50%" valign="top">
      <h3>🎨 Artifact 预览、终端、Git 与端到端文件互传</h3>
      右侧栏直接渲染 <code>exports/</code> 中的交互式 <b>HTML、PDF、DOCX、XLSX、PPTX、CSV、SVG 与 Markdown</b>。<code>Ctrl+`</code> 唤起项目 PTY 终端并支持代码块一键运行、内置 Git 差异审查、浏览器可控（跨站/截图前确认），并复用 Noise 通道支持单文件 64 MiB 分块断点续传与 SHA-256 校验。
    </td>
  </tr>
</table>

<p align="center">
  <sub>同时内置纯 JSON/JSONL CLI、<b>26 工具 stdio MCP</b> 服务、Chrome CDP 自动化与 <code>~/.hsocial/plugins/</code> 热加载插件运行时。</sub>
</p>

---

## ⚡ 为什么选择 hsocial？

| 能力维度 | **hsocial** | 传统本机终端 CLI | 云端 AI 编程 SaaS |
| --- | :---: | :---: | :---: |
| **多引擎协同（Claude Code + Codex + Gemini 等 7 款）** | ✅ 统一工作台 + 上下文接力 | ⚠️ 多窗口各自为战 | ❌ 绑定单一厂商 |
| **零云账号 / 代码与密钥 100% 留在本机** | ✅ 纯本地 + Noise 端到端加密 | ✅ 仅限本机 | ❌ 上传第三方云端 |
| **手机随时操控家里电脑与 Linux 服务器** | ✅ 局域网 / Tailscale / 自建中继 | ❌ 无法远程与移动端协同 | ⚠️ 强依赖官方云 |
| **内置 4K/60fps 硬件低延迟远程桌面** | ✅ macOS &amp; Windows 双端原生 H.264 + 手机投屏 | ❌ 需另装远程软件 | ❌ 不支持 |
| **本地实时语音听写下发指令** | ✅ macOS 原生 + Web 语音 | ❌ 仅键盘输入 | ⚠️ 需上传云端识别 |
| **后台静默操控桌面软件（不抢键鼠）** | ✅ 窗口级静默投递 + 安全黑名单 | ❌ 无桌面 GUI 能力 | ❌ 仅限网页/云沙盒 |
| **一键切换模型供应商 / 中转站** | ✅ 30+ 预设 + 远端加密同步 | ⚠️ 手改环境变量/配置文件 | ❌ 锁定内置模型 |
| **可扩展 26 工具 MCP + 热加载插件市场** | ✅ 开放插件 SDK | ⚠️ 手动拼 JSON | ❌ 封闭生态 |

---

## 🔒 安全与信任边界

高权限工具必须把安全边界摊在明面上：

- **端到端加密传输**：设备间全链路采用 **Noise IK / IKpsk1**；自建零知识中继只转发密文，无云账号、不存储明文密钥。
- **显式审批门禁**：写操作与高危 MCP 工具强制要求 `confirm: true`（只读动作严格白名单控制）；远程桌面支持**单设备独立开关与顶部急停栏**。
- **硬编码敏感界面隔离**：后台电脑操控禁止触碰 1Password、Bitwarden、钥匙串、系统授权弹窗及 hsocial 自身审批界面。
- **非对称签名自动更新**：所有官方更新清单均经 **Ed25519 签名** 与安装前 SHA-256 完整性校验。
- **纯净可审计核心**：以 **AGPL-3.0** 开源发布，核心仓库**不包含任何硬编码的闭源社交平台源码**。完整安全模型见 [安全策略](docs/zh-CN/security.md)。

---

## 🏗️ 系统架构

```mermaid
flowchart TB
    subgraph Clients["你的所有终端（Noise IK / IKpsk1 端到端加密）"]
        Desktop["🖥️ 桌面工作台<br/>Tauri v2 + React 19<br/>语音输入 · 4K 远程桌面 · Artifact · Git"]
        Mobile["📱 移动端伴侣<br/>iOS 遥控 · 审批确认 · 文件互传"]
    end

    Transport["🔐 局域网 / Tailscale 直连 (TCP 18642)<br/>或自建私有零知识中继 (WSS)"]

    Desktop <--> Transport
    Mobile <--> Transport

    subgraph Hosts["执行主机（零云账号、零托管中继）"]
        MacHost["🍎 macOS / 🪟 Windows 主机<br/>Bridge · 终端 · 浏览器 · 后台操控 · 4K H.264"]
        LinuxHost["🐧 Linux 无头服务器 / NAS<br/>7×24 守护进程 · Git · MCP · 可选内嵌中继"]
    end

    Transport <--> MacHost
    Transport <--> LinuxHost

    subgraph Core["hsocial 开源核心运行时"]
        Runtime["⚙️ CLI + 26 工具 stdio MCP + Chrome CDP + 插件 SDK"]
        Plugins["🧩 热加载扩展插件与作用域 MCP<br/>(~/.hsocial/plugins/ · 官方市场)"]
        Engines["🧠 AI 引擎与模型供应商<br/>Claude Code · Codex · Antigravity · Gemini · Kimi · Qwen · OpenCode<br/>官方直连 / HRouter / 自定义中转 / 本地 Ollama"]
    end

    MacHost --> Runtime
    LinuxHost --> Runtime
    Runtime --> Plugins
    Runtime --> Engines
```

---

## 📦 最新版本与下载

**当前开源版本：[`v0.7.5`](CHANGELOG.md#075---2026-12-26)** —— 新增**跨设备统一「定时任务」调度引擎**（支持 macOS / Windows 与 7×24 Linux 节点上的 Cron / 间隔 / 单次任务，覆盖 AI 会话、个人助理与零 Token Shell 巡检）、**安全脱敏 `hsocial://` 一键导入供应商**（兼容 `ccswitch://` 并内置 HRouter 预设）、**顶栏实时内存与进程监控弹窗**、**Artifact 全屏查看与聊天内联图片预览**、**macOS / Windows 原生外链路由修复**（不再误开进自动化 Chrome）以及**与官网同步的双语应用内更新日志**；完整包含 **内置独立 Node.js v24**、**市场插件后台自动更新**、**4K/60fps 硬件远程桌面**与**全设备 Mesh 组网**。

| 平台 | 安装包 / 部署方式 | 下载入口 |
| --- | --- | --- |
| **macOS（Apple Silicon M 系列）** | `hsocial_0.7.5_macos_aarch64.dmg`（双语 Retina 白瓷工坊安装盘） | [GitHub Releases](https://github.com/honestTai/hsocial/releases/latest) · [官网下载](https://hsocial.app/#download) |
| **macOS（Intel x64）** | 从源码构建（`npx tauri build`） | [快速开始](#-快速开始) · [桌面端指南](desktop/README.zh-CN.md) |
| **Windows（x64）** | `hsocial_0.7.5_windows_x64-setup.exe`（品牌化中英双语向导） | [GitHub Releases](https://github.com/honestTai/hsocial/releases/latest) · [官网下载](https://hsocial.app/#download) |
| **iOS 伴侣端（iPhone）** | TestFlight 公开测试版（`0.2.0`） | [加入 TestFlight 公测](https://testflight.apple.com/join/FnP6fz5z) · [官网下载](https://hsocial.app/#download) |
| **Linux 服务器 / NAS** | Docker Compose / 裸机 `systemd` | [无头节点部署指南](deploy/linux-node/README.zh-CN.md) |
| **核心 CLI 与 MCP** | Node.js `22 / 24 / 26` | 源码构建（`npm ci && npm run build && npm link`） |

> **首次安装提示**：可在 GitHub Releases 核对 `SHA256SUMS.txt` 完整性。Windows 安装包目前无商业 EV 代码签名，如遇 SmartScreen 弹窗请点击「**更多信息 → 仍要运行**」；更多首次启动说明见 [常见问题](docs/zh-CN/faq.md)，完整版本记录见 [CHANGELOG.md](CHANGELOG.md)。

---

## 🚀 快速开始

### 环境要求

- **Node.js**：`^22.22.2 || ^24.15.0 || >=26.0.0`
- **Rust**：`>= 1.85` *（仅编译原生 Tauri 桌面客户端时需要）*

### 1. 启动桌面工作台（推荐，一步体验全部特性）

```bash
git clone https://github.com/honestTai/hsocial.git
cd hsocial

# 1. 构建开源核心运行时
npm ci && npm run build

# 2. 启动桌面工作台
cd desktop && npm ci
npm run workbench:web      # 浏览器工作台 (http://127.0.0.1:18620)
# 或
npm run dev                # 原生 Tauri v2 桌面开发窗口
# 或
npx tauri build            # 构建原生 macOS (.app/.dmg) 或 Windows (.exe/.msi) 安装包
```

> 📖 完整桌面端指南（4K 远程桌面、语音输入、macOS 后台电脑操控、快捷键与配对）：**[desktop/README.zh-CN.md](desktop/README.zh-CN.md)**

### 2. 核心 CLI 与 26 工具 stdio MCP

```bash
# 构建完成后将 hsocial 链接到全局
npm link
hsocial doctor

# 一键将 26 工具 stdio MCP 服务接入主流 AI 客户端
hsocial mcp install --agent claude   # Claude Code
hsocial mcp install --agent codex    # Codex CLI
hsocial mcp install --agent cursor   # Cursor
hsocial mcp install --agent kimi     # Kimi Code
hsocial mcp install --agent json     # 导出标准 JSON 配置
```

### 3. 7×24 Linux 无头节点与自建零知识中继

将任意一台 Linux VPS、家庭小主机或 NAS 变成你的私有远端执行节点与专属中继：

```bash
cd deploy/linux-node
docker compose up -d --build

# 生成配对二维码与 8 位短码
docker exec -it hsocial-node node /app/dist-linux/daemon.js pair
```

> 📖 Docker Compose 与裸机 `systemd` 完整教程：**[deploy/linux-node/README.zh-CN.md](deploy/linux-node/README.zh-CN.md)**

---

## 🧩 插件 SDK 与官方市场

开源核心仓库**不包含任何硬编码的闭源社交平台源码**，确保仓库纯净可审计，同时保持高度可扩展：

- **桌面端一键官方市场**：在 **hsocial 桌面端 → 市场** 按需安装官方或社区 MCP 服务与平台适配器，支持按 Agent 与项目精细配置作用域。
- **热加载插件运行时**：将兼容插件解压至 `~/.hsocial/plugins/<id>/`，CLI 与 MCP 自动发现并加载命令、浏览器采集声明与健康检查 Hook，无需重新编译核心。

```bash
hsocial platforms          # 查看当前已挂载的外部插件与命令清单
hsocial auth health        # 离线检查凭证有效期、会话隔离与风控冷却状态
hsocial doctor --auth      # 运行环境 + 会话健康联合体检
```

👉 想自己开发平台插件？阅读 **[docs/zh-CN/plugins.md](docs/zh-CN/plugins.md)** 与 **[贡献指南](docs/zh-CN/contributing.md)**。

---

## 💖 赞助商

hsocial 完全免费开源，无云端会员墙与卡密限制。**品牌方与个人开发者均可公开申请赞助位**，赞助资金将直接用于桌面端、移动端、Linux 节点与开源生态的长期维护。

<table>
  <thead>
    <tr>
      <th width="22%">赞助商</th>
      <th width="16%">等级</th>
      <th>介绍</th>
      <th width="18%">链接</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td align="center">
        <strong><a href="https://hrouter.net/?s=hsocial_github-readme">⚡ HRouter</a></strong><br/>
        <sub>可靠的 AI 编程模型路由</sub>
      </td>
      <td align="center">
        <img src="https://img.shields.io/badge/首席赞助商-%231%20Premier-F59E0B?style=flat-square" alt="首席赞助商" />
      </td>
      <td>
        <strong>可靠的 AI 编程模型路由</strong> —— 24 小时自动 <b>Claude Opus / Sonnet 100% 官方指纹验真</b>，全面支持 <b>Claude Code（Claude Max）</b>、<b>Codex / GPT Pro</b>、<b>DeepSeek</b>、<b>MiniMax</b> 及 <b>Gemini / GPT 生图</b>。原生适配 hsocial「模型供应商切换」与 CC Switch，30 秒一键接入。
      </td>
      <td align="center">
        <a href="https://hrouter.net/?s=hsocial_github-readme"><strong>hrouter.net ↗</strong></a><br/>
        <a href="https://hrouter.net/keys?connect=latest&s=hsocial_github-readme"><sub>快速接入</sub></a>
      </td>
    </tr>
    <tr>
      <td align="center">
        <strong>✨ 企业赞助席位</strong>
      </td>
      <td align="center">
        <img src="https://img.shields.io/badge/企业赞助-开放申请-2563EB?style=flat-square" alt="企业赞助开放申请" />
      </td>
      <td>
        面向高活跃 AI 开发者、独立开发者与多 Agent 重度用户展示你的 AI 产品、API 路由、云基础设施或开发工具，同步露出于 GitHub README、官网（<code>hsocial.app</code>）与桌面端更新日志。
      </td>
      <td align="center">
        <a href="https://hsocial.app/#sponsor"><strong>在线申请 ↗</strong></a><br/>
        <a href="mailto:sponsor@hsocial.app"><sub>sponsor@hsocial.app</sub></a>
      </td>
    </tr>
    <tr>
      <td align="center">
        <strong>💚 个人赞助致谢</strong>
      </td>
      <td align="center">
        <img src="https://img.shields.io/badge/个人赞助-开放支持-16A34A?style=flat-square" alt="个人赞助开放支持" />
      </td>
      <td>
        个人开发者与团队支持 hsocial 后，可备注展示于官网 <code>hsocial.app</code> 赞助致谢墙。
      </td>
      <td align="center">
        <a href="https://hsocial.app/#sponsor"><strong>支持项目 ↗</strong></a>
      </td>
    </tr>
  </tbody>
</table>

### 📮 如何申请赞助位

- **官网在线申请（推荐）**：前往 **[hsocial.app/#sponsor](https://hsocial.app/#sponsor)** 填写赞助申请表，提交后将通过 **Resend 邮件自动实时通知维护者**，后台审核通过即可一键上架展示。
- **邮件直连申请**：直接发邮件至 **[sponsor@hsocial.app](mailto:sponsor@hsocial.app)**，注明 **品牌/个人名称**、**意向档位（首席 / 企业 / 个人）**、**一句话介绍**、**官网链接** 与 **Logo 地址**。

---

## 📚 文档导航

| 主题 | English | 简体中文 |
| --- | --- | --- |
| **文档中心** | [docs/README.md](docs/README.md) | [docs/zh-CN/README.md](docs/zh-CN/README.md) |
| **桌面端与执行节点** | [desktop/README.md](desktop/README.md) | [desktop/README.zh-CN.md](desktop/README.zh-CN.md) |
| **Linux 节点与自建中继** | [deploy/linux-node/README.md](deploy/linux-node/README.md) | [deploy/linux-node/README.zh-CN.md](deploy/linux-node/README.zh-CN.md) |
| **Google 登录（Gmail、日历等）** | [docs/en/google-sign-in.md](docs/en/google-sign-in.md) | [docs/zh-CN/google-sign-in.md](docs/zh-CN/google-sign-in.md) |
| **CLI 快速上手** | [docs/en/quick-start.md](docs/en/quick-start.md) | [docs/zh-CN/quick-start.md](docs/zh-CN/quick-start.md) |
| **MCP 与 Chrome CDP** | [docs/en/mcp.md](docs/en/mcp.md) | [docs/zh-CN/mcp.md](docs/zh-CN/mcp.md) |
| **插件 SDK 与官方市场** | [docs/en/plugins.md](docs/en/plugins.md) | [docs/zh-CN/plugins.md](docs/zh-CN/plugins.md) |
| **登录、隔离与体检** | [docs/en/login.md](docs/en/login.md) | [docs/zh-CN/login.md](docs/zh-CN/login.md) |
| **配置与网络代理** | [docs/en/configuration.md](docs/en/configuration.md) | [docs/zh-CN/configuration.md](docs/zh-CN/configuration.md) |
| **输出格式与退出码** | [docs/en/output.md](docs/en/output.md) | [docs/zh-CN/output.md](docs/zh-CN/output.md) |
| **Docker 部署** | [docs/en/docker.md](docs/en/docker.md) | [docs/zh-CN/docker.md](docs/zh-CN/docker.md) |
| **常见问题（FAQ）** | [docs/en/faq.md](docs/en/faq.md) | [docs/zh-CN/faq.md](docs/zh-CN/faq.md) |
| **能力矩阵（自动生成）** | [docs/capabilities.md](docs/capabilities.md) | [docs/capabilities.md](docs/capabilities.md) |
| **贡献与安全策略** | [CONTRIBUTING.md](CONTRIBUTING.md) · [SECURITY.md](SECURITY.md) | [贡献指南](docs/zh-CN/contributing.md) · [安全策略](docs/zh-CN/security.md) |

---

## 🤝 参与贡献与支持项目

欢迎任何形式的贡献 —— Bug 反馈、桌面端新特性、双语文档完善以及社区平台插件！

- 开发环境、验收命令与插件规范请查阅 **[贡献指南](docs/zh-CN/contributing.md)**。
- 端到端加密边界与漏洞私密上报流程请查阅 **[安全策略](docs/zh-CN/security.md)**。
- ⭐ 如果 **hsocial** 帮你在多台设备间省下了大量时间，欢迎点亮右上角的 **Star** 支持开源！

---

## 📄 许可证与致谢

Copyright © 2026 **honestTai-studio**.

本项目以 **[GNU Affero General Public License v3.0 (AGPL-3.0)](LICENSE)** 开源发布，允许商用。分发修改版本或将修改版本作为网络服务提供给他人使用时，须按同一许可证提供完整的对应源代码。

第三方组件版权与许可说明（含参考 [CC Switch](https://github.com/farion1231/cc-switch)（MIT）的模型供应商预设与卡片设计）详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
