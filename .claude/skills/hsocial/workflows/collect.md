# 采集、翻页与导出流程

适用于已安装平台插件的检索、详情拉取、评论导出、媒体下载与汇总对比。动工前先运行 `hsocial platforms <id>` 核对目标插件实际开放的命令与选项。

## 常见采集命令速配

| 采集目标 | 对应命令 |
|---|---|
| 按关键词检索内容 | `item search <keyword>` |
| 获取单条详情 | `item get <item>` |
| 拉取某作者全部作品 | `user items <user>` |
| 拉取评论与楼中楼 | `comment list <item>`、`comment replies <item> <comment>` |
| 获取推荐 / 热门 / 关注流 | `feed list [--kind recommend\|hot\|following] [--category <id>]` |
| 查看热搜榜或搜索联想 | `keyword hot`、`keyword suggest <prefix>` |
| 仅获取媒体直链 | `item media <item>` |
| 下载媒体及帖子/评论数据到本地 | `item download <item> --dir <目录>` |
| 查看自己发布的内容与审核状态 | `item list` |

## 分页控制

列表命令默认只拉取**第一页**，返回信封包含 `page: { cursor, has_more }`。

- **`--limit N`**：自动翻页直至凑够 `N` 条，常见范围为 20–100。
- **`--all`**：持续翻页直到 `has_more` 为 `false`。请求次数可能很大，仅在用户明确要求「全部导出」时使用，并在大任务前提示风控风险。
- **`--cursor <c>`**：断点续传。游标为不透明字符串，必须**原样回传**，禁止手工解析或拼接。

## 批量抓取优先使用 JSONL

超过几十条的数据采集，建议使用 `-o jsonl`：边翻页边逐行写出到 `stdout`，运行结束后在 `stderr` 最后一行输出汇总信封（含断点游标与错误原因）。

```bash
hsocial <platform> user items <user> --limit 500 -o jsonl > items.jsonl 2> run.log
tail -n 1 run.log | jq -r '.page.cursor // empty'   # 取出断点游标，下次 --cursor 续跑
tail -n 1 run.log | jq -r '.error.code // empty'    # 检查是否触发 RISK_CONTROL 等异常
```

即便中途因 `RISK_CONTROL` 退出，已经落盘的每一行 JSONL 均完整可用；记录游标并告知用户稍后再续，切勿立即重试。

## 提取字段与原始数据

统一模式下字段结构稳定，缺失字段统一返回 `null` 或 `[]`，可直接用 `--fields` 或 `jq` 提取：

```bash
hsocial <platform> item search "AI" --limit 20 --fields id,title,author.name,stats.likes,url
hsocial <platform> comment list <item> --limit 100 -o jsonl | jq -r '.text'
```

需要插件原始响应字段时加 `--raw`。完整输出字段定义见 [../reference/commands.md](../reference/commands.md)。

## 媒体下载与结构化导出

```bash
hsocial <platform> item media <item>                           # 仅获取可下载/播放地址
hsocial <platform> item download "<url>" --dir ./downloads     # 下载媒体，命名 <platform>_<id>_<序号>.<ext>
```

- 默认跳过已存在文件，需要覆盖时加 `--overwrite`；批量下载请串行逐条执行，禁止并发。
- 目录整理：`--subdir title` 按清洗后的标题建子目录，`--subdir id` 按 ID 建子目录。
- 随同导出元信息与评论：

```bash
hsocial <platform> item download "<url>" --dir ./downloads --meta
hsocial <platform> item download "<url>" --dir ./downloads --comments 50 --replies 10
hsocial <platform> item download "<url>" --dir ./downloads --comments all --no-media
```

导出的 JSON 文件结构为 `{ schema, platform, exported_at, item, comments, comments_truncated }`。如果抓取评论中途遇到风控，程序会停止抓取并将已取到的评论正常写入文件，同时将 `comments_truncated` 标记为 `true`。

## 跨平台汇总对比

检索同一关键词并合并多个已安装插件的结果时，可为每条记录注入 `platform` 字段，并对单个平台的失败做容错隔离：

```bash
for p in $(hsocial platforms | jq -r '.data[].id'); do
  hsocial "$p" item search "AI" --limit 20 -o jsonl 2>/dev/null \
    | jq -c --arg p "$p" '. + { platform: $p }'
  sleep 3
done > merged.jsonl
```

## 请求节奏规范

- 同一平台的连续命令间留出 2–4 秒停顿，禁止对同一平台发起并发请求。
- 单次采集预计超过上千条时，先向用户说明请求量与风控风险，获得确认后再执行。
