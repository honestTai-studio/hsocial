// Artifacts: finished, viewable files an agent publishes to the conversation it runs in.
// The file stays in the project (or the default workspace). A session only keeps a short
// record of it, so publishing never copies, scans or re-reads anything.
import { randomUUID } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import { ensureIsolatedAgentWorkspace } from './cli-runner.mjs'
import { classifyPreviewExtension } from './file-preview.mjs'

export const MAX_ARTIFACTS = 40
export const MAX_ARTIFACT_GUIDE = 12_000
const MAX_PREVIEW_BYTES = 10 * 1024 * 1024

/** Always in the system prompt, so keep it short. The full guide is read on demand. */
export const ARTIFACT_RULES = [
  '- **Artifact（可视化成品）**：凡是给人看或直接使用的成品，包括网页、界面设计稿、原型、看板、图表、图解、报告、方案和演示文稿，都做成 Artifact，不要只在回复里贴代码或长文。用户说「做个 Artifact」「设计一下」「出个页面」时同样如此。',
  '  1. 动手前调用 `workbench_agents` 的 `publish_artifact`（`action: "guide"`）读取设计规范，每个会话读一次即可。你自带的同类工具或技能（例如 `Artifact`、`artifact-design`）在这里不可用，不要尝试。',
  '  2. 网页和设计稿写成单个自包含的 `exports/<英文短名>.html`，其他格式按用户要求保存到 `exports/`。',
  '  3. 调用 `publish_artifact`（`action: "publish"`，`path`，`title`），成品会显示在本对话的右侧预览。修改时编辑原文件并用同一路径再次发布，不要另存副本。',
  '  修改项目源码、简短问答和命令输出不需要 Artifact。',
].join('\n')

export const DEFAULT_ARTIFACT_GUIDE = `# Artifact 设计规范

## 先想清楚
- 确定谁来看、看完要做什么，让第一屏就回答这个问题。
- 项目里已有设计规范（DESIGN.md、设计变量、组件库、品牌色）时以它为准，用户本次的要求优先级最高。
- 选定一个贴合主题的视觉方向，再写代码。工具和看板求清晰紧凑，介绍和展示页可以更有表现力。

## 文件要求
- 网页写成单个 HTML 文件，CSS、JS、SVG 和小图片全部内联。预览不会加载同目录的其他文件。
- 写明 <!doctype html>、<meta charset="utf-8">、viewport 和简短的 <title>。
- 页面在沙盒中运行：localStorage、sessionStorage 和 Cookie 可能抛错，读写时用 try/catch，没有它们也要能正常显示。
- 尽量不依赖外部脚本和字体，保证离线可看。确需引用时固定版本，并准备回退字体。
- 不写入密钥、Cookie、账号信息或本机绝对路径。

## 版式与视觉
- 颜色、间距、圆角、字号先定义成 :root 变量再使用。一个主色加一组中性色通常足够。
- 用 prefers-color-scheme 同时支持浅色和深色，body 明确设置背景色和文字色。
- 正文对比度不低于 4.5:1，正文字号不小于 14px，中文行高 1.6 左右，长文每行不超过约 40 个汉字。
- 右侧面板常见宽度为 360 到 700px。从 360px 起不能出现整页横向滚动，宽表格放进自己的滚动容器。
- 用字号、字重和留白区分层级。避免千篇一律的紫色渐变、满屏卡片、装饰性 emoji 和无意义的阴影。

## 内容
- 使用真实内容。示例数据要标明是示例，不编造数字、评价、客户或来源。
- 图表标明单位、时间范围和来源，能直接标注就不用图例。
- 文案简短具体，按钮写明动作。

## 交互与性能
- 可点击元素使用 button 或 a，支持键盘操作并保留焦点样式，图标按钮加 aria-label。
- 覆盖空、加载、出错等会真实出现的状态，不放没有作用的按钮。
- 动画只用 transform 和 opacity，并遵守 prefers-reduced-motion。
- 不用原生 JS 就能完成的页面不引入框架。长列表分页或按需渲染，单文件控制在 2 MB 内，上限 10 MB。

## 交付
- 发布前重新读一遍文件，检查标签闭合、脚本错误和窄屏布局。浏览器工具不能打开本地文件，不必为此尝试。
- 发布后用一两句话说明成品，并用行内代码写出路径，例如 \`exports/report.html\`，不要在回复中重复全文。`

export function artifactGuide(custom = '') {
  return custom ? `${DEFAULT_ARTIFACT_GUIDE}\n\n# 用户的设计规范（与上文冲突时以此为准）\n\n${custom}` : DEFAULT_ARTIFACT_GUIDE
}

/**
 * Whether a permission request is for our own publish tool (or the step list, which only draws). It only records a file the agent has
 * already written, so it needs no approval. Matched on the fields each agent fills in for MCP
 * calls; a shell command that merely mentions the tool never qualifies.
 */
export function isArtifactCall(call, tool = 'publish_artifact') {
  const raw = call?.rawInput || {}
  if (raw.command || raw.CommandLine) return false
  if (raw.ServerName || raw.ToolName) {
    return call.name === 'call_mcp_tool' && raw.ServerName === 'workbench_agents' && raw.ToolName === tool
  }
  return ['mcp__workbench_agents__', 'workbench_agents: '].some((prefix) => call?.title === prefix + tool) &&
    (call.kind === 'other' || call._meta?.claudeCode?.mcpServer?.name === 'workbench_agents')
}

const clean = (value, max) => (typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim().slice(0, max) : '')

export function sanitizeArtifacts(list) {
  if (!Array.isArray(list)) return []
  return list.slice(0, MAX_ARTIFACTS).flatMap((a) => {
    const relPath = typeof a?.relPath === 'string' ? a.relPath.slice(0, 500) : ''
    const kind = classifyPreviewExtension(relPath)?.kind
    if (!kind || !/^art_[\w-]{4,40}$/.test(a.id) || isAbsolute(relPath) || relPath.split('/').includes('..')) return []
    return [{
      id: a.id,
      title: clean(a.title, 80) || basename(relPath),
      kind,
      relPath,
      ...(typeof a.projectId === 'string' && /^prj_[\w-]+$/.test(a.projectId) ? { projectId: a.projectId } : {}),
      createdAt: Number(a.createdAt) || 0,
      updatedAt: Number(a.updatedAt) || 0,
    }]
  })
}

/** Path relative to the folder this session works in. Anything outside it is refused. */
async function locate(session, manager, given) {
  const path = String(given || '').trim()
  if (!path || path.length > 1000 || path.includes('\0')) throw new Error('请用 path 指定要发布的文件')
  const root = session.projectId ? (await manager?.resolveProjectDir(session.projectId))?.dir : ensureIsolatedAgentWorkspace()
  if (!root) throw new Error('会话绑定的项目目录不可用')
  const full = resolve(root, path)
  const info = await lstat(full).catch(() => null)
  if (!info) throw new Error(`文件不存在：${basename(path)}。请先写入文件再发布`)
  if (!info.isFile()) throw new Error('只能发布普通文件，不支持文件夹或链接')
  const relPath = relative(await realpath(root), await realpath(full)).split(sep).join('/')
  if (!relPath || isAbsolute(relPath) || relPath.split('/').includes('..')) throw new Error('只能发布当前工作目录内的文件，请先保存到 exports/')
  if (relPath.split('/').some((part) => part.startsWith('.'))) throw new Error('不能发布隐藏目录中的文件')
  if (!classifyPreviewExtension(relPath)) throw new Error('此格式无法预览。可发布 HTML、SVG、Markdown、图片、PDF、Office 文档、表格和音视频')
  return { relPath, size: info.size }
}

/** `check` throws once the calling turn has ended or lost its authorization. */
export async function artifactCall(args, { session, manager, check, save }) {
  if (args.action === 'guide') return { text: artifactGuide(manager?.artifactGuide) }
  if (args.action === 'list') {
    return { artifacts: sanitizeArtifacts(session.artifacts).map(({ title, kind, relPath }) => ({ title, kind, path: relPath })) }
  }
  if (args.action !== 'publish') throw new Error('publish_artifact 支持 guide、publish 和 list')
  const { relPath, size } = await locate(session, manager, args.path)
  check()
  const projectId = session.projectId || undefined
  const list = sanitizeArtifacts(session.artifacts)
  const previous = list.find((a) => a.relPath === relPath && a.projectId === projectId)
  // Two publishes in one millisecond must still read as two revisions.
  const now = Math.max(Date.now(), (list[0]?.updatedAt || 0) + 1)
  const [record] = sanitizeArtifacts([{
    id: previous?.id || `art_${randomUUID().slice(0, 12)}`, title: args.title || previous?.title, relPath, projectId,
    createdAt: previous?.createdAt || now, updatedAt: now,
  }])
  session.artifacts = [record, ...list.filter((a) => a !== previous)].slice(0, MAX_ARTIFACTS)
  save()
  return {
    published: true, updated: Boolean(previous), title: record.title, kind: record.kind, path: relPath,
    note: size > MAX_PREVIEW_BYTES ? '文件超过 10 MB，右侧无法直接预览，请压缩后重新发布' : '已显示在本对话的右侧预览',
  }
}
