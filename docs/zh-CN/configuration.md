# 配置与网络代理

[English](../en/configuration.md) · **简体中文**

hsocial 将配置保存在 `~/.hsocial/config.toml`（可通过环境变量 `HSOCIAL_HOME` 自定义数据根目录）。

## 使用 CLI 管理配置

```bash
hsocial config path
hsocial config list
hsocial config get proxy
hsocial config set timeout 30
hsocial config set proxy http://127.0.0.1:7890
hsocial config unset proxy
```

## 支持的配置键

| 配置键 | 说明 | 示例 |
| --- | --- | --- |
| `proxy` | 全局 HTTP/HTTPS/SOCKS5 代理地址 | `http://127.0.0.1:7890` |
| `timeout` | 默认 HTTP 超时时间（秒，正整数） | `30` |
| `<platform>.proxy` | 针对单个平台覆盖代理 | `x.proxy = "socks5://127.0.0.1:1080"` |
| `<platform>.<account>.proxy` | 针对单个账号覆盖代理 | `x.work.proxy = "http://..."` |
| `<platform>.browser` | 指定本地 Chromium / Chrome 绝对路径 | `/Applications/Google Chrome.app/...` |

## 代理生效优先级

代理按从细粒度到兜底的顺序解析：

1. 命令行参数 `--proxy <url>`
2. 账号级配置（`<platform>.<account>.proxy`）
3. 平台级配置（`<platform>.proxy`）
4. 全局配置（`config.toml` 中的 `proxy`）
5. 系统代理 / 环境变量（`HTTPS_PROXY`、`HTTP_PROXY`、`ALL_PROXY`）
6. 未配置时直连

> 含账号密码的代理地址（`user:pass@host`）在日志、报错与输出中会自动脱敏为 `***@host`。

## 常用环境变量

| 变量名 | 说明 |
| --- | --- |
| `HSOCIAL_HOME` | 自定义本地数据目录（默认 `~/.hsocial`） |
| `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` | 标准代理环境变量 |
| `HSOCIAL_BRIDGE_PORT` | 开发模式下自定义桌面 Bridge 监听端口（默认 `18621`） |
