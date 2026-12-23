# CLI 快速上手

[English](../en/quick-start.md) · **简体中文**

## 环境要求

- **Node.js**：`^22.22.2 || ^24.15.0 || >=26.0.0`
- **系统**：macOS、Windows 或 Linux

## 从源码安装

```bash
git clone https://github.com/honestTai-studio/hsocial.git
cd hsocial
npm ci
npm run build
npm link
```

验证本机运行环境：

```bash
hsocial version
hsocial doctor
```

正常运行的核心环境会显示 `node`、`home`（`~/.hsocial/`）、`vm` 与 `http` 全部通过。

## 统一命令语法

所有平台命令均遵循统一的四段语法：

```bash
hsocial <platform> <resource> <action> [args...] [options...]
```

无需安装外部插件即可直接使用全部内置全局命令：

```bash
hsocial platforms                 # 查看当前已加载的平台插件与命令
hsocial auth list                 # 列出本地已保存的所有平台账号
hsocial auth health               # 离线体检（到期、隔离模式、风控冷却状态）
hsocial doctor --auth             # 运行环境 + 凭证健康联合体检
hsocial config list               # 查看 ~/.hsocial/config.toml
hsocial mcp install --agent json  # 导出标准 stdio MCP JSON 配置
```

## 四层离线帮助

以下帮助命令均不联网，可随时按层级查询用法与参数：

```bash
hsocial --help
hsocial <platform> --help
hsocial <platform> <resource> --help
hsocial <platform> <resource> <action> --help
```

## 安装平台扩展插件

开源核心默认内置 **0 个社交平台**。如需扩展社交或社区平台能力：

1. 打开桌面端「**市场**」按需一键安装官方或社区插件与 MCP 服务；**或**
2. 将兼容的插件包解压至 `~/.hsocial/plugins/<id>/`（详见 [插件 SDK 与官方市场](plugins.md)）。

安装后执行 `hsocial platforms` 即可看到实时挂载的平台，随后使用 `hsocial <platform> auth login` 登录。
