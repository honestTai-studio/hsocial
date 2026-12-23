# 登录、会话隔离与健康体检

[English](../en/login.md) · **简体中文**

## 多账号本地保险箱

所有账号凭证严格保存在本机 `~/.hsocial/auth/<platform>/<endpoint>/`：

- 目录权限为 `0700`，凭证文件权限为 `0600`。
- 所有读写均在跨进程文件事务锁（`withFileTransaction`）内完成，采用原子替换（`writeFileAtomic`）并强制 `O_NOFOLLOW` 拒绝符号链接。
- 账号别名遵循 `^[a-z0-9][a-z0-9_-]{0,31}$`（`guest` 为保留名）。

## 登录与账号切换

具体支持的登录方式由对应已安装平台插件声明：

```bash
# 交互式登录（浏览器采集 / 扫码 / Cookie，按插件默认方式）
hsocial <platform> auth login

# 通过标准输入导入 Cookie（避免明文进入 Shell 历史记录）
pbpaste | hsocial <platform> auth login --method cookie --cookie -

# 添加多账号并按 UID 自动归位或分配独立槽位
hsocial <platform> auth login --auto-bind

# 查看、切换默认账号或登出
hsocial <platform> auth list
hsocial <platform> auth use <account>
hsocial <platform> auth logout -a <account>
```

> **安全提示**：切勿将明文 Cookie 或 Token 直接写在命令行参数中，请优先使用浏览器采集或 `--cookie -` 标准输入导入。

## 防互踢会话隔离（`dedicated` vs `shared_desktop`）

hsocial 会记录每份凭证的采集来源：

- **`dedicated`**（通过 `browser_launch` 独立隔离浏览器采集）：与个人日常浏览器完全隔离，允许安全的单飞会话轮换。
- **`shared_desktop`**（通过 `browser_connect` 直连桌面主 Chrome 采集）：与主浏览器共享会话，hsocial 禁止主动发起可能反踢主 Chrome 的轮换动作。

高频自动化或同平台多账号运营场景，建议使用 `dedicated` 独立档案。

## 只读体检与风控熔断

```bash
# 离线体检：检查到期状态、缺失字段、隔离标记与风控冷却
hsocial auth health

# 在线体检：联网校验全部已保存账号的有效性
hsocial auth health --verify

# 运行环境 + 账号会话联合体检
hsocial doctor --auth
```

当上游返回 HTTP `429` 或 `RISK_CONTROL`（如人机验证）时，hsocial 会在本地自动记录递进冷却期并熔断后续请求，避免反复撞风控导致封号。
