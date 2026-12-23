# 插件 SDK 与官方市场

[English](../en/plugins.md) · **简体中文**

hsocial 开源核心完全**平台无关**。平台适配器以独立插件包形式安装在 `~/.hsocial/plugins/<id>/`，CLI、stdio MCP 服务与桌面端 Bridge 会在运行时自动发现并热加载。

## 安装插件

### 通过桌面端「市场」安装
打开 **hsocial 桌面端 → 市场**，一键浏览、安装或卸载官方及社区提供的 MCP 服务与平台插件。

### 手动安装本地插件包
将任意符合规范的插件压缩包解压到 `~/.hsocial/plugins/<platform-id>/`：

```bash
mkdir -p ~/.hsocial/plugins/my-platform
tar -xzf my-platform-1.0.0.tgz -C ~/.hsocial/plugins/my-platform
hsocial platforms
```

删除 `~/.hsocial/plugins/<id>/`（或在市场中点击卸载）即可立即移除。

## 插件目录结构

```text
~/.hsocial/plugins/<id>/
├── manifest.json     # 插件清单：id、name、version、entry、sdkVersion
└── plugin.mjs        # ESM 入口，导出平台声明对象
```

### `manifest.json` 示例

```json
{
  "id": "demo",
  "name": "Demo Platform",
  "version": "1.0.0",
  "entry": "plugin.mjs",
  "sdkVersion": "1"
}
```

### 宿主核心 SDK（`Symbol.for('hsocial.pluginSdk')`）

加载外部插件前，宿主会通过 `src/core/plugin-sdk.ts` 将冻结的 Core SDK 挂载到 `globalThis[Symbol.for('hsocial.pluginSdk')]`，供插件复用宿主单实例能力：

- `registry`（`definePlatform`、类型定义与标准词表）
- `auth-store`（跨进程事务级凭证存储）
- `http` / `cookies` / `fingerprint` / `guard` / `session-lock`
- `errors`（`HsocialError`）、`schemas`、`normalize`、`options`、`log`、`files`、`paths`

### 声明式平台 Hooks

插件只需在 `PlatformDecl` 上声明 `hooks`，即可自动接入开源核心的全部通用能力：

| Hook | 作用 |
| --- | --- |
| `hooks.capture.spec` | 声明 `loginUrl`、`domains`、`requiredCookies` 与 `loginHint`，让 `hsocial browser` 与桌面端账号弹窗自动支持一键采集 |
| `hooks.capture.enrichCredential` | 采集完成后补充站点专属令牌或 Origin Storage |
| `hooks.capture.verifyScope` | 校验子站作用域（如创作者后台）登录态 |
| `hooks.health` | 返回安全的布尔健康检查结果、设备公开元数据或跳过在线校验 |
| `hooks.mergeState` | 在并发 CAS 写回冲突时按单调规则合并状态 |
| `hooks.sensitiveGuard` | 按需启用更严格的跨账号风控频控保护 |

完整 TypeScript 接口与可运行测试用例见 `src/core/registry.ts` 与 `tests/plugin-loader.test.ts`。
