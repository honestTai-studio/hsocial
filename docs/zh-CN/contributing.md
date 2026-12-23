# 参与贡献

[English](../../CONTRIBUTING.md) · **简体中文**

欢迎向 **hsocial** 提交 Issue、文档改进、Bug 修复、桌面端新特性或社区平台插件！

## 仓库目录结构

- `src/` —— 开源核心 CLI、26 工具 stdio MCP 运行时、Chrome CDP 管理器、凭证保险箱与插件 SDK（`src/core/plugin-sdk.ts`）
- `desktop/` —— Tauri v2 + React 19 桌面工作台、Node Bridge（`desktop/bridge/`）与 macOS 原生辅助模块（`desktop/native/`）
- `deploy/linux-node/` —— Linux 无头执行节点与自建零知识 WebSocket 中继部署模板
- `docs/` —— 中英双语用户与开发者文档（`docs/en/` 与 `docs/zh-CN/`）
- `tests/` —— 纯离线 Vitest 单元、契约与对拍测试（禁止联网）

## 本地开发

环境要求：Node.js `^22.22.2 || ^24.15.0 || >=26.0.0`（编译原生桌面端需要 Rust `>= 1.85`）。

```bash
npm ci
npm run build
npm test
```

桌面工作台开发：

```bash
cd desktop
npm ci
npm run workbench:web   # 浏览器预览 (http://127.0.0.1:18620)
npm run dev             # 原生 Tauri 桌面窗口
```

## 提交 PR 前的验收命令

### 核心运行时（`src/`、`tests/`、`docs/`）

```bash
npm run gen:capabilities   # 注册表或能力定义变动后必跑
npm run typecheck          # TypeScript 严格类型检查
npm run build              # 编译 dist/ 并保留 dist/cli/main.js 可执行位
npm test                   # 全量离线 Vitest 测试
node scripts/smoke.mjs     # CLI + 真实 stdio MCP 握手冒烟检查
```

### 桌面端（`desktop/`）

```bash
cd desktop
npm run typecheck
npm run build:ui
npm test
node --test scripts/desktop.test.mjs
node scripts/pack-runtime.mjs --verify-only
cargo test --locked --manifest-path src-tauri/Cargo.toml
```

## 核心开发与安全红线

修改核心代码或 Bridge 前请务必阅读 [AGENTS.md](../../AGENTS.md) 与 [安全策略](security.md)：

1. **保持开源核心平台无关**：严禁在 `src/` 或 `desktop/bridge/` 硬编码私域社交平台内部逻辑、选择器或签名算法；平台适配一律通过 `~/.hsocial/plugins/` 热加载插件实现（详见 [插件 SDK](plugins.md)）。
2. **严守只读白名单**：只有白名单中的读取动作视为只读，所有写操作与长连接 MCP 工具必须显式要求 `confirm: true`。
3. **零明文密钥泄露**：严禁向 stdout、stderr、日志、报错或 MCP 返回值输出明文 Cookie、Token、API Key、密码、私钥或代理账密。
4. **安全文件 I/O**：`~/.hsocial/` 下的凭证、锁与状态写入一律使用 `withFileTransaction` + `writeFileAtomic` + `O_NOFOLLOW`，拒绝符号链接。
5. **双语文档同步**：改动面向用户的命令、配置或界面功能时，请同步更新 `docs/en/` 与 `docs/zh-CN/`（修改 Agent 技能时需同步镜像 `.claude/skills/hsocial/` 与 `.agents/skills/hsocial/`）。

## PR 规范

- 每个 PR 尽量聚焦单一明确改动。
- 为新特性或缺陷修复补充离线自动化测试。
- 提交 PR 即表示你同意贡献内容遵循本项目的 [GNU AGPL-3.0](../../LICENSE) 许可证。
