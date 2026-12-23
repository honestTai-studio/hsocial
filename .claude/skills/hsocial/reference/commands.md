# hsocial 命令速查手册

本手册汇总 `hsocial` 的全局命令、通用词表、标准选项与归一化数据结构。**具体已安装插件开放了哪些命令、筛选值与私有参数，一律以 `hsocial platforms <platform>` 和 `hsocial <platform> <resource> <action> --help` 为准**；词表中未在某插件实现的命令会返回 `NOT_IMPLEMENTED`，不支持的命令或选项会返回 `UNSUPPORTED`。

```bash
hsocial <platform> <resource> <action> [参数...] [选项...]
```

参数通用约定：
- `<user>`：接受用户 ID、主页 URL、用户名或 `me`；可选参数 `[user]` 缺省为 `me`。
- `<item>`：接受平台 ID 或完整详情 URL（如含签名查询参数请原样传入）。

## 全局命令

| 命令 | 说明与输出 |
|---|---|
| `hsocial platforms [platform]` | 列出当前已加载插件的能力矩阵：各命令的 `status`、`auth`、`coverage`、`note` |
| `hsocial doctor` | 检查本地运行环境 `{ name, ok, message }[]`；任意一项失败返回退出码 1 |
| `hsocial auth list` | 列出所有已安装平台、所有端已保存的本地账号 |
| `hsocial auth health [--verify]` | 离线或在线检查已保存账号的凭证健康与风控冷却状态 |
| `hsocial config get\|set\|unset\|list [key] [value]` | 读写 `~/.hsocial/config.toml`（如 `proxy`、`timeout`、`<platform>.proxy`） |
| `hsocial browser status\|capture\|auto-bind` | 检测桌面 Chrome 调试状态并采集平台登录态 |
| `hsocial mcp [install]` | 启动 26 工具 stdio MCP 服务或生成客户端配置 |
| `hsocial version` | 返回 `{ version, node, platform, arch }` |

## 全局选项

| 选项 | 说明 |
|---|---|
| `-a, --account <name>` | 指定账号名（多账号切换；支持游客态的插件可用 `-a guest`） |
| `-e, --endpoint web\|app\|pc` | 指定协议端（默认使用插件声明的 `defaultEndpoint`） |
| `-o, --output json\|jsonl` | 输出格式，默认 `json`；大量列表或流式输出建议 `jsonl` |
| `--raw` | 直接输出插件原始响应对象，跳过统一结构归一化 |
| `--fields <路径,...>` | 仅保留 `data` 中指定字段（点号嵌套并穿透数组，如 `id,url,author.name`；缺失补 `null`） |
| `--dry-run` | 仅校验参数、选项与登录态，不发起业务请求；返回 `{ args, options, confirm }` |
| `--proxy <url>` | 本次调用临时使用的代理地址 |
| `-v, --verbose` | 在 `stderr` 输出脱敏调试日志 |
| `-q, --quiet` | 仅在 `stderr` 输出错误信息 |
| `-y, --yes` | 跳过危险操作的二次确认 |
| `-h, --help` | 查看命令帮助与可用选项 |

## 账号认证（`auth`）

| 命令 | 说明与输出 |
|---|---|
| `auth login [--method qrcode\|sms\|password\|cookie\|oauth\|apikey\|token] [--scope <scope>]` | 登录账号，输出 `Account`（具体支持方式由插件声明） |
| `auth login --method sms --phone <手机号>`，再传 `--code <验证码>` | 非 TTY 环境分两步完成，中间态有效期 10 分钟 |
| `auth login --method password --username <账号> --password-stdin` | 密码强制通过 `stdin` 传入，不写入命令行参数 |
| `auth login --method cookie --cookie <str\|@file\|->` | 导入浏览器 Cookie（字符串、文件或 `stdin`） |
| `auth status` | 在线校验登录态，输出 `AuthStatus`（未登录返回 `logged_in: false`，不报错） |
| `auth logout` | 登出并删除本地凭证，输出 `Account` |
| `auth list` | 查看本平台当前端的全部已存账号，输出 `Account[]` |
| `auth use <account>` | 切换本平台默认账号，输出 `Account` |

## 通用资源词表

| 资源 | 常见动作 | 说明 |
|---|---|---|
| `user` | `get` / `search` / `items` / `likes` / `collects` / `reposts` / `followers` / `following` / `follow` / `unfollow` / `update` | 用户信息、作品与关系 |
| `item` | `get` / `search` / `related` / `list` / `media` / `download` / `like` / `unlike` / `collect` / `uncollect` / `repost` / `unrepost` / `publish` / `delete` / `categories` | 主内容读写、媒体直链与本地导出 |
| `comment` | `list` / `replies` / `add` / `delete` / `like` / `unlike` | 评论与楼中楼 |
| `feed` / `keyword` | `feed list` / `feed categories` / `keyword suggest` / `keyword hot` | 推荐流、榜单与热词 |
| `live` | `get` / `list` / `search` / `categories` / `listen` / `history` / `send` / `like` / `rank` / `gifts` / `products` / `media` / `replays` / `start` / `stop` | 直播间与实时弹幕流 |
| `notice` / `msg` | `notice list` / `notice count` / `msg list` / `msg history` / `msg send` / `msg listen` / `msg read` / `msg revoke` / `msg delete` | 通知、私信与实时消息流 |
| `media` / `folder` / `series` / `history` / `topic` / `poi` | `media upload` / `folder list\|items\|create\|update\|delete` / `series list\|items` / `history list` / `topic search` / `poi search` | 媒体上传、收藏夹、合集与检索 |

## 标准选项详解

### 分页选项（列表类命令通用）

| 选项 | 说明 |
|---|---|
| `--limit N` | 自动连续翻页直至满足 `N` 条 |
| `--cursor <c>` | 从上次返回的 `page.cursor` 继续；游标为不透明字符串，须原样回传 |
| `--all` | 自动翻页直至没有更多数据（请求量可能很大，慎用） |

### 筛选选项（标准枚举值，插件支持子集以 `--help` 为准）

| 选项 | 标准枚举值 |
|---|---|
| `--sort` | `general` `latest` `popular` `views` `comments` `collects` `sales` `price_asc` `price_desc` |
| `--type` | `all` `video` `image` `text` `article` `goods` |
| `--time` | `all` `day` `week` `month` `half_year` `year` |
| `--kind` | `recommend` `hot` `following` |
| `--category <id>` | 取自对应的 `categories` 命令 |

### 发布选项（`item publish` 等）

| 选项 | 说明 |
|---|---|
| `--title` / `--text <str\|@file>` | 标题与正文（`@file` 从文件读取） |
| `--image` / `--video` / `--cover` | 本地媒体路径（自动上传）或 URL |
| `--tag` / `--topic` / `--mention` | 标签 / 话题 / 提及用户（可重复） |
| `--poi <id>` / `--category <id>` | 地点 ID / 分类 ID |
| `--visibility public\|private\|friends\|fans` | 可见范围，Agent 发布时如支持应优先显式指定 `private` |
| `--schedule <ISO 时间>` | 定时发布时间 |

### 流式连接选项

`--duration <秒|30s|10m|1h>`：控制 `live listen`、`msg listen` 等流式命令的运行时长，到期后以退出码 `0` 正常结束。

## 核心输出结构

归一化对象在所有插件保持一致的字段集合，未提供字段统一补 `null` 或 `[]`：

| 类型 | 核心字段 |
|---|---|
| `UserRef` / `AccountUser` | `id`, `name`, `url`, `avatar` |
| `User` | `id`, `name`, `handle`, `avatar`, `url`, `bio`, `stats: { followers, following, items, likes }` |
| `Item` | `id`, `kind`, `url`, `title`, `text`, `author: UserRef`, `created_at`, `cover`, `media: Media[]`, `stats: { views, likes, comments, collects, shares }`, `price`, `status` |
| `Media` | `id`, `type`, `url`, `width`, `height`, `duration` |
| `Comment` | `id`, `item_id`, `parent_id`, `author: UserRef`, `text`, `media: Media[]`, `created_at`, `stats: { likes, replies }` |
| `Live` | `id`, `url`, `title`, `status`, `host: UserRef`, `cover`, `stats: { viewers }` |
| `Event` | `type`, `time`, `user: UserRef`, `text`, `gift: { name, count } \| null`, `stats: { viewers, likes } \| null` |
| `Conversation` | `id`, `peer: UserRef`, `unread`, `last_message`, `updated_at` |
| `Message` | `id`, `conversation_id`, `from: UserRef`, `type`, `text`, `media: Media[]`, `created_at` |
