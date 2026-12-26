import { formatShortcut } from '../lib/shortcut'
import { ArrowRight, Search, SquarePen } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useDesktopI18n } from '../lib/i18n'
import type { AcpAgentInfo, NavTab } from '../types'
import { AgentMark } from './AgentMark'

interface CommandPaletteProps {
  open: boolean
  onClose: () => void
  agents: AcpAgentInfo[]
  /** Paired computers whose screen can be opened. */
  desktops?: Array<{ name: string; onRun: () => void }>
  onSelectTab: (tab: NavTab) => void
  onNewSession: () => void
  onTerminal?: () => void
  onBrowser?: () => void
  onComputer?: () => void
  onSimulator?: () => void
  onOpenMemory?: () => void
  onOpenSettings: () => void
  onOpenOnboarding?: () => void
  onSelectAgentModel: (agentId: string, modelId: string) => void
}

interface Entry {
  id: string
  kind: 'new' | 'tab' | 'model'
  agentId?: string
  label: string
  subtitle: string
  badge?: string
  onRun: () => void
}

export function CommandPalette({
  open,
  onClose,
  agents,
  desktops = [],
  onSelectTab,
  onNewSession,
  onTerminal, onBrowser, onComputer, onSimulator,
  onOpenMemory,
  onOpenSettings,
  onOpenOnboarding,
  onSelectAgentModel,
}: CommandPaletteProps) {
  const { t } = useDesktopI18n()
  const [query, setQuery] = useState('')
  const [idx, setIdx] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (open) {
      setQuery('')
      setIdx(0)
      requestAnimationFrame(() => inputRef.current?.focus())
    }
  }, [open])

  const allEntries = useMemo<Entry[]>(() => {
    const tabs: Entry[] = [
      {
        id: 'act:new-session',
        kind: 'new',
        label: t('新建会话', 'New Session'),
        subtitle: t('选择本地项目文件夹、AI 智能体与权限模式', 'Choose a project folder, AI agent & permission mode'),
        badge: formatShortcut('mod+n'),
        onRun: onNewSession,
      },
      {
        id: 'tab:bots',
        kind: 'tab',
        label: t('前往：个人助理', 'Go to: Assistants'),
        subtitle: t('持续记忆的个人助理与专职分身对话', 'Persistent chat with personal assistants'),
        onRun: () => onSelectTab('bots'),
      },
      {
        id: 'tab:schedules',
        kind: 'tab',
        label: t('前往：定时任务', 'Go to: Schedules'),
        subtitle: t('管理本机与 7×24 服务器上的定时巡检、助理与脚本任务', 'Manage scheduled AI, assistant & shell jobs across devices'),
        onRun: () => onSelectTab('schedules'),
      },
      {
        id: 'tab:artifacts',
        kind: 'tab',
        label: t('前往：Artifact', 'Go to: Artifacts'),
        subtitle: t('查看本机所有 AI 生成的网页、文档、表格和视频', 'Everything agents made on this computer'),
        onRun: () => onSelectTab('artifacts'),
      },
      {
        id: 'tab:projects',
        kind: 'tab',
        label: t('前往：项目', 'Go to: Projects'),
        subtitle: t('管理本地项目文件夹、Git 分支与默认智能体', 'Manage local project folders & Git status'),
        onRun: () => onSelectTab('projects'),
      },
      {
        id: 'tab:marketplace',
        kind: 'tab',
        label: t('前往：市场', 'Go to: Marketplace'),
        subtitle: t('安装官方插件、MCP 服务器与统一技能库', 'Install official plugins, MCP servers & skills'),
        onRun: () => onSelectTab('marketplace'),
      },
      {
        id: 'tab:usage',
        kind: 'tab',
        label: t('前往：用量', 'Go to: Usage'),
        subtitle: t('查看本机智能体 Token 用量统计', 'View local token usage analytics'),
        onRun: () => onSelectTab('usage'),
      },
      {
        id: 'tab:mobile',
        kind: 'tab',
        label: t('前往：设备互联', 'Go to: Devices & Nodes'),
        subtitle: t('管理手机端、其他电脑与 Linux 无头服务器节点', 'Manage mobile devices, paired computers & Linux nodes'),
        onRun: () => onSelectTab('mobile'),
      },
      ...(onOpenOnboarding
        ? [
            {
              id: 'act:onboarding',
              kind: 'new' as const,
              label: t('打开快速上手引导', 'Open Getting Started Guide'),
              subtitle: t('安装本地 AI 智能体与配置设备互联', 'Install local AI agents and pair devices'),
              onRun: onOpenOnboarding,
            },
          ]
        : []),
      ...(onOpenMemory
        ? [
            {
              id: 'act:memory',
              kind: 'new' as const,
              label: t('查看本机内存与性能监控', 'Inspect System Memory & Performance'),
              subtitle: t('查看物理内存分布、Swap、hsocial 进程占用与实时趋势', 'Inspect physical RAM, swap, hsocial footprint & live trends'),
              onRun: onOpenMemory,
            },
          ]
        : []),
      {
        id: 'tab:settings',
        kind: 'tab',
        label: t('打开设置', 'Open Settings'),
        subtitle: t('外观、通知、AI 代理、市场源与环境诊断', 'Appearance, notifications, agents, marketplace & diagnostics'),
        badge: formatShortcut('mod+,'),
        onRun: onOpenSettings,
      },
    ]

    const toolItems: Entry[] = []
    if (onTerminal) toolItems.push({ id: 'act:terminal', kind: 'new', label: t('打开项目终端', 'Open terminal'), subtitle: 'Terminal', badge: formatShortcut('mod+`'), onRun: onTerminal })
    if (onBrowser) toolItems.push({ id: 'act:browser', kind: 'new', label: t('打开浏览器', 'Open browser'), subtitle: 'Browser', onRun: onBrowser })
    if (onComputer) toolItems.push({ id: 'act:computer', kind: 'new', label: t('打开软件投影（观看电脑操作）', 'Open live app projection'), subtitle: 'Computer Projection', onRun: onComputer })
    if (onSimulator) toolItems.push({ id: 'act:simulator', kind: 'new', label: t('打开 iOS 模拟器', 'Open iOS Simulator'), subtitle: 'iOS Simulator', onRun: onSimulator })
    if (toolItems.length) tabs.splice(1, 0, ...toolItems)
    tabs.splice(1, 0, ...desktops.map((d) => ({
      id: `desktop:${d.name}`, kind: 'new' as const, label: t(`远程桌面：${d.name}`, `Remote desktop: ${d.name}`),
      subtitle: t('查看并操作那台电脑', 'See and use that computer'), onRun: d.onRun,
    })))
    const models: Entry[] = []
    for (const a of agents) {
      if (!a.installed) continue
      for (const m of a.models.slice(0, 8)) {
        models.push({
          id: `model:${a.id}:${m.id}`,
          kind: 'model',
          agentId: a.id,
          label: `${a.name} · ${m.name}`,
          subtitle: t(`切换默认智能体为 ${a.name} (${m.id})`, `Switch default agent to ${a.name} (${m.id})`),
          onRun: () => {
            onSelectAgentModel(a.id, m.id)
            onNewSession()
          },
        })
      }
    }

    return [...tabs, ...models]
  }, [agents, desktops, onTerminal, onBrowser, onComputer, onSimulator, onOpenMemory, onNewSession, onOpenOnboarding, onOpenSettings, onSelectAgentModel, onSelectTab, t])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return allEntries.slice(0, 14)
    return allEntries.filter(
      (e) => e.label.toLowerCase().includes(q) || e.subtitle.toLowerCase().includes(q),
    ).slice(0, 18)
  }, [allEntries, query])

  useEffect(() => {
    setIdx(0)
  }, [query])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      } else if (e.key === 'ArrowDown') {
        e.preventDefault()
        setIdx((i) => (filtered.length > 0 ? (i + 1) % filtered.length : 0))
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        setIdx((i) => (filtered.length > 0 ? (i - 1 + filtered.length) % filtered.length : 0))
      } else if (e.key === 'Enter' && filtered[idx]) {
        e.preventDefault()
        filtered[idx].onRun()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [filtered, idx, onClose, open])

  if (!open) return null

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 pt-[12vh] backdrop-blur-[2px]" onClick={onClose}>
      <div
        className="w-full max-w-[540px] overflow-hidden rounded-[14px] border shadow-2xl"
        style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2.5 border-b px-4 py-3" style={{ borderColor: 'var(--border-subtle)' }}>
          <Search size={15} style={{ color: 'var(--text-tertiary)' }} />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('跳转页面、切换智能体或模型…', 'Jump to page, switch agent or model…')}
            className="flex-1 bg-transparent text-[13.5px] outline-none"
            style={{ color: 'var(--text-primary)' }}
          />
          <kbd className="rounded border px-1.5 py-0.5 text-[10.5px]" style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}>
            ESC
          </kbd>
        </div>

        <div className="max-h-[360px] overflow-y-auto p-1.5">
          {filtered.length === 0 ? (
            <div className="py-8 text-center text-[12.5px]" style={{ color: 'var(--text-tertiary)' }}>
              {t('无匹配项', 'No matches')}
            </div>
          ) : (
            filtered.map((item, i) => {
              const active = i === idx
              return (
                <button
                  key={item.id}
                  type="button"
                  onMouseEnter={() => setIdx(i)}
                  onClick={() => {
                    item.onRun()
                    onClose()
                  }}
                  className="flex w-full items-center justify-between gap-2.5 rounded-[9px] px-3 py-2 text-left transition"
                  style={{
                    background: active ? 'var(--bg-selected)' : 'transparent',
                  }}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    {item.kind === 'model' && item.agentId ? (
                      <AgentMark agentId={item.agentId} size={15} />
                    ) : item.kind === 'new' ? (
                      <SquarePen size={14.5} style={{ color: 'var(--accent)' }} />
                    ) : (
                      <ArrowRight size={14} style={{ color: 'var(--text-tertiary)' }} />
                    )}
                    <div className="min-w-0">
                      <div className="truncate text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>{item.label}</div>
                      <div className="truncate text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>{item.subtitle}</div>
                    </div>
                  </div>
                  {item.badge && (
                    <span className="font-mono-code shrink-0 text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>
                      {item.badge}
                    </span>
                  )}
                </button>
              )
            })
          )}
        </div>
      </div>
    </div>
  )
}
