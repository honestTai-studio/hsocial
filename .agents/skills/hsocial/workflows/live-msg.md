# 直播弹幕监听与私信收发流程

本指南覆盖直播间信息与实时弹幕采集，以及私信 / 消息读取、监听与发送。调用前先运行 `hsocial platforms <p>` 核对当前已安装插件支持的命令。

## 实时监听直播弹幕

```bash
hsocial <platform> live listen <room> --duration 10m > live.jsonl
```

- **务必指定 `--duration`**（如 `60`、`10m`、`1h`），避免进程无限挂起；到达设定时长或收到 `Ctrl-C` 均以退出码 `0` 正常结束。
- `live listen` 始终按 JSONL 逐行输出 `Event`：`{ type, time, user: { id, name, url }, text, gift: { name, count } | null, stats: { viewers, likes } | null }`。
  - `type` 取值为 `chat`、`gift`、`like`、`enter`、`follow`、`other`。
  - 统计纯弹幕内容时筛选 `type == "chat"` 即可。
- 开播前可先运行 `live get <room>`，如果 `status` 为 `offline`，说明当前未开播，无需启动监听。
- 统计高频弹幕或礼物排行时，先落盘再借助 `jq` 分析：

```bash
jq -r 'select(.type == "chat") | .text' live.jsonl | sort | uniq -c | sort -rn | head
jq -r 'select(.type == "gift") | "\(.gift.name)\t\(.gift.count)"' live.jsonl
```

- `live send` 发出的弹幕会公开展现，执行前遵守 [write.md](write.md) 的确认原则；附带 `--gift` 会产生真实消费，属于危险操作。

## 私信与消息收发

### 读取与实时值守

```bash
hsocial <platform> msg list
hsocial <platform> msg history <conversation> --limit 50
hsocial <platform> msg listen --duration 30m > msg.jsonl
```

- 需要持续值守时，优先使用 `msg listen --duration <时长>`，不要用脚本高频轮询 `msg history`。

### 发送消息

`msg send <text>` 必须指定发送目标（具体支持的组合以 `hsocial <p> msg send --help` 为准）：

| 目标参数 | 适用场景 |
|---|---|
| `--to <user>` | 发送给指定用户 |
| `--conversation <id>` | 回复已有会话（取自 `msg list` / `history` / `listen`） |
| `--item <item>` | 围绕指定内容或商品发起会话 |

### 隐私与安全准则

- 私信直达真人，**仅在用户明确指定了收件人与发送正文后执行**，不代用户与陌生人闲聊，严禁批量群发。
- `msg revoke`（撤回/删消息）、`msg delete`（删会话）均属危险操作，必须获得用户明确确认后再带 `-y` 执行。
