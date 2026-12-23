# 写操作规范（发布、互动与删除）

发布、编辑、评论、点赞、收藏、关注、发私信、删除等操作均会对用户账号产生真实且对外可见的影响，部分平台甚至无法通过 CLI 撤回。执行任何写操作前必须严格遵守以下流程。

## 标准四步确认流程

1. **确认明确意图**：确认用户确实要求执行该写操作，且由用户提供了具体对象与文案内容。严禁自作主张代写并发出内容，也不要顺手点赞、收藏或关注。
2. **核对插件能力与选项**：运行 `hsocial platforms <id>` 与 `hsocial <p> <r> <a> --help`，核实哪些选项受支持以及 `--visibility` 的合法范围。
3. **提前说明后果**：向用户明确指出本次操作是公开还是仅自己可见、发出后能否通过 `hsocial` 删除、是否会消耗资产或产生不可逆影响。
4. **执行并回传链接**：操作成功后，将返回对象中的 `url` 或 `id` 交给用户，方便用户立即复核。

## 内容发布（`item publish`）

```bash
hsocial <platform> item publish --title "标题" --text @note.md --image 1.jpg --visibility private
```

- **默认强制私密**：只要目标插件支持 `--visibility private`，Agent 发布时必须显式附带 `--visibility private`，除非用户明确要求公开发布。
- **仅支持公开的插件**：若目标插件不支持 `private`，执行前务必明确告知用户将公开发布并取得同意。
- **文件与长文本**：本地图片、视频路径直接传入即可，无需先手动 `media upload`；正文较长时可用 `--text @file` 从本地文件读取。

## 互动操作（点赞、收藏、评论、关注）

```bash
hsocial <platform> item like <item>
hsocial <platform> comment add <item> "回复内容"
hsocial <platform> user follow <user>
```

- 点赞、收藏、关注一般配有对应的反向命令（`unlike`、`uncollect`、`unfollow`）。
- 评论、转发、发弹幕均对外公开，执行前须向用户展示完整待发文本并获确认。

## 危险操作与 `-y` / `confirm: true` 规则

以下操作具有不可逆性或大范围变更风险，在非交互环境中不带 `-y`（MCP 需 `confirm: true`）会返回 `CONFIRM_REQUIRED`（退出码 2）：

- 各类删除 / 撤回：`item delete`、`comment delete`、`folder delete`、`msg revoke`、`msg delete` 等
- 资产与费用相关：打赏送礼（`live send --gift`）及各插件声明 `confirm: true` 的写操作

**严格原则**：仅在用户明确确认**这一次具体操作的目标与内容**之后，才为当前这一条命令加上 `-y`；绝不默认携带 `-y`，也绝不将某一次同意泛化到后续其他删除操作。

## 批量写操作红线

禁止自动批量发布、批量评论、批量关注或批量群发私信。当用户要求对多个对象重复执行写操作时：
1. 先说明批量写操作极易触发风控与限流风险；
2. 用户坚持并确认范围后，必须串行逐条执行并保留充足间隔；
3. 一旦任意一条返回 `RISK_CONTROL`，立即终止整个批次并汇报进度。
