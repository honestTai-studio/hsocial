import {
  Activity,
  AlertCircle,
  BadgeCheck,
  Blocks,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Chrome,
  Download,
  Eye,
  KeyRound,
  Link2,
  Loader2,
  Package,
  PlugZap,
  Plus,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  Wrench,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { AgentMark } from '../components/AgentMark'
import { openExternalUrl, pickLocalPath, rpc, subscribeEvents } from '../lib/api'
import { useDesktopI18n } from '../lib/i18n'
import { uniqueCatalog } from '../lib/mcp-identity'
import { getPlatformVisual, type PlatformVisual } from '../lib/platform-meta'
import type {
  AcpAgentInfo,
  AuthOverviewResponse,
  CustomMcpPlugin,
  GoogleStatus,
  MarketplacePlatformItem,
  MarketplaceSnapshot,
  McpCatalogItem,
  McpCheckResult,
  PlatformAccountGroup,
  WorkbenchPlugin,
  WorkbenchProject,
  WorkbenchSkillItem,
  WorkbenchSnapshot,
} from '../types'

interface MarketplaceViewProps {
  agents?: AcpAgentInfo[]
  projects?: WorkbenchProject[]
  onOpenAccounts?: (platformId?: string | null) => void
  onToast: (type: 'success' | 'error' | 'info', title: string, detail?: string) => void
}

type ViewTab = 'discover' | 'installed'
type CategoryFilter = 'all' | 'plugin' | 'skill' | 'mcp' | 'workflow'

/** One sign-in covers them all; Gmail and the calendar are the ones people look for by name. */
const GOOGLE_CARDS = [
  { ids: ['gmail'], name: 'Gmail', enName: 'Gmail', glyph: 'M', bg: '#d93025', text: '读邮件、写回信，发送前问你。', enText: 'Reads mail and drafts replies. Asks before sending.' },
  { ids: ['calendar'], name: 'Google 日历', enName: 'Google Calendar', glyph: '日', bg: '#1a73e8', text: '看日程、约时间。', enText: 'Checks your schedule and books time.' },
  { ids: ['drive', 'docs', 'sheets', 'slides', 'tasks', 'people', 'chat'], name: 'Google 办公套件', enName: 'Google Workspace', glyph: 'G', bg: '#188038', text: '云端硬盘、文档、表格、幻灯片、待办、通讯录和 Chat。', enText: 'Drive, Docs, Sheets, Slides, Tasks, Contacts and Chat.' },
]

const BUILTIN_CORE_PLUGIN_IDS = new Set(['chrome-devtools', 'xcode', 'office-docs', 'github'])

function compareSemverClient(a: string, b: string): number {
  const parse = (v: string) => {
    const cleaned = v.trim().replace(/^v/i, '')
    const [main, pre = ''] = cleaned.split('-', 2)
    const nums = main.split('.').map((n) => {
      const parsed = Number.parseInt(n, 10)
      return Number.isFinite(parsed) ? parsed : 0
    })
    while (nums.length < 3) nums.push(0)
    return { nums, pre }
  }
  const pa = parse(a)
  const pb = parse(b)
  for (let i = 0; i < Math.max(pa.nums.length, pb.nums.length); i++) {
    const diff = (pa.nums[i] || 0) - (pb.nums[i] || 0)
    if (diff !== 0) return diff > 0 ? 1 : -1
  }
  if (pa.pre === pb.pre) return 0
  if (!pa.pre) return 1
  if (!pb.pre) return -1
  return pa.pre.localeCompare(pb.pre)
}

function isPluginUpdateAvailable(item: MarketplacePlatformItem): boolean {
  if (!item.installed || item.builtin || !item.hasRemotePackage) return false
  if (typeof item.updateAvailable === 'boolean') return item.updateAvailable
  if (item.availableVersion && item.version) {
    return compareSemverClient(item.availableVersion, item.version) > 0
  }
  return false
}

function PlatformBrandBadge({ platformId, vis }: { platformId: string; vis: PlatformVisual }) {
  if (platformId === 'x') {
    return (
      <div
        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px]"
        style={{ background: 'linear-gradient(145deg, #27272a, #09090b)', color: '#ffffff' }}
      >
        <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
          <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
        </svg>
      </div>
    )
  }
  if (platformId === 'tiktok') {
    return (
      <div
        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px]"
        style={{ background: 'linear-gradient(145deg, #181823, #0b0d14)', color: '#ffffff' }}
      >
        <svg viewBox="0 0 24 24" width="17" height="17" fill="none" aria-hidden="true">
          <path
            d="M16.6 5.82A4.28 4.28 0 0 1 15.54 3h-3.09v12.4a2.59 2.59 0 0 1-2.59 2.5c-1.42 0-2.6-1.16-2.6-2.6 0-1.72 1.66-3.01 3.37-2.48V9.66c-3.45-.46-6.47 2.22-6.47 5.64 0 3.33 2.76 5.7 5.69 5.7 3.14 0 5.69-2.55 5.69-5.7V9.01a7.35 7.35 0 0 0 4.3 1.38V7.3s-1.88.09-3.24-1.48Z"
            fill="#25F4EE"
            transform="translate(-0.7 -0.4)"
          />
          <path
            d="M16.6 5.82A4.28 4.28 0 0 1 15.54 3h-3.09v12.4a2.59 2.59 0 0 1-2.59 2.5c-1.42 0-2.6-1.16-2.6-2.6 0-1.72 1.66-3.01 3.37-2.48V9.66c-3.45-.46-6.47 2.22-6.47 5.64 0 3.33 2.76 5.7 5.69 5.7 3.14 0 5.69-2.55 5.69-5.7V9.01a7.35 7.35 0 0 0 4.3 1.38V7.3s-1.88.09-3.24-1.48Z"
            fill="#FE2C55"
            transform="translate(0.7 0.4)"
          />
          <path
            d="M16.6 5.82A4.28 4.28 0 0 1 15.54 3h-3.09v12.4a2.59 2.59 0 0 1-2.59 2.5c-1.42 0-2.6-1.16-2.6-2.6 0-1.72 1.66-3.01 3.37-2.48V9.66c-3.45-.46-6.47 2.22-6.47 5.64 0 3.33 2.76 5.7 5.69 5.7 3.14 0 5.69-2.55 5.69-5.7V9.01a7.35 7.35 0 0 0 4.3 1.38V7.3s-1.88.09-3.24-1.48Z"
            fill="#FFFFFF"
          />
        </svg>
      </div>
    )
  }
  if (platformId === 'youtube') {
    return (
      <div
        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px]"
        style={{ background: 'linear-gradient(145deg, #ff2e26, #cc1610)', color: '#ffffff' }}
      >
        <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true">
          <path d="M21.58 7.19a2.5 2.5 0 0 0-1.76-1.77C18.25 5 12 5 12 5s-6.25 0-7.82.42a2.5 2.5 0 0 0-1.76 1.77C2 8.78 2 12 2 12s0 3.22.42 4.81a2.5 2.5 0 0 0 1.76 1.77C5.75 19 12 19 12 19s6.25 0 7.82-.42a2.5 2.5 0 0 0 1.76-1.77C22 15.22 22 12 22 12s0-3.22-.42-4.81ZM10 15.15V8.85L15.45 12 10 15.15Z" />
        </svg>
      </div>
    )
  }
  return (
    <div
      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] text-[13px] font-bold tracking-tight"
      style={{ background: vis.tileBg, color: vis.tileFg }}
    >
      {vis.glyph}
    </div>
  )
}

function mcpVisual(id: string): { bg: string; fg: string; glyph: string } {
  const full = id.toLowerCase()
  const slug = (full.includes('/') ? full.slice(full.lastIndexOf('/') + 1) : full).trim()
  if (slug.includes('context7') || full.includes('context7')) return { bg: '#0f766e', fg: '#ffffff', glyph: 'C7' }
  if (slug.includes('memory') || full.includes('/memory')) return { bg: '#7c3aed', fg: '#ffffff', glyph: 'MG' }
  if (slug.includes('sequential') || full.includes('sequential')) return { bg: '#0284c7', fg: '#ffffff', glyph: 'ST' }
  if (slug.includes('playwright') || full.includes('playwright')) return { bg: '#15803d', fg: '#ffffff', glyph: 'PW' }
  if (full.includes('cloudflare')) return { bg: '#f97316', fg: '#ffffff', glyph: 'CF' }
  if (full.includes('notion')) return { bg: '#111827', fg: '#ffffff', glyph: 'N' }
  if (full.includes('linear')) return { bg: '#4f46e5', fg: '#ffffff', glyph: 'LN' }
  if (full.includes('sentry')) return { bg: '#5b21b6', fg: '#ffffff', glyph: 'SE' }
  if (full.includes('stripe')) return { bg: '#635bff', fg: '#ffffff', glyph: 'S' }
  if (full.includes('vercel')) return { bg: '#09090b', fg: '#ffffff', glyph: '▲' }
  if (full.includes('figma')) return { bg: '#0f172a', fg: '#f472b6', glyph: 'FG' }
  if (full.includes('supabase')) return { bg: '#059669', fg: '#ffffff', glyph: 'SB' }
  if (full.includes('chrome')) return { bg: '#2563eb', fg: '#ffffff', glyph: 'CR' }
  if (slug === 'github' || slug.includes('github')) return { bg: '#18181b', fg: '#ffffff', glyph: 'GH' }
  const clean = slug.replace(/[^a-z0-9]/g, '').slice(0, 2).toUpperCase()
  return { bg: '#27272a', fg: '#ffffff', glyph: clean || 'MC' }
}

function mcpCheckBadge(server: CustomMcpPlugin, isEn: boolean) {
  if (!server.enabled) {
    return { label: isEn ? 'Off' : '已关闭', bg: 'var(--bg-subtle)', fg: 'var(--text-tertiary)' }
  }
  if ((server.missingEnvKeys?.length ?? 0) > 0) {
    return {
      label: isEn ? `Missing ${server.missingEnvKeys!.length} key(s)` : `待填 ${server.missingEnvKeys!.length} 项密钥`,
      bg: 'var(--warning-tint)',
      fg: 'var(--warning)',
    }
  }
  const st = server.lastCheck?.status
  if (st === 'connected') {
    const total = server.lastCheck?.tools?.length ?? 0
    const off = server.disabledTools?.length ?? 0
    return {
      label: isEn ? `Connected · ${total - off}/${total} tools` : `已连接 · ${total - off}/${total} 工具`,
      bg: 'var(--success-tint)',
      fg: 'var(--success)',
    }
  }
  if (st === 'needs_auth') {
    return { label: isEn ? 'Sign-in Required' : '需登录授权', bg: 'var(--warning-tint)', fg: 'var(--warning)' }
  }
  if (st === 'error') {
    return { label: isEn ? 'Check Failed' : '检测失败', bg: 'var(--danger-tint)', fg: 'var(--danger)' }
  }
  return { label: isEn ? 'Ready' : '可用', bg: 'var(--accent-soft)', fg: 'var(--accent)' }
}

export function MarketplaceView({ agents = [], projects = [], onOpenAccounts, onToast }: MarketplaceViewProps) {
  const { t, isEn, lang } = useDesktopI18n()
  const [viewTab, setViewTab] = useState<ViewTab>('discover')
  const [category, setCategory] = useState<CategoryFilter>('all')
  const [query, setQuery] = useState('')

  const [snap, setSnap] = useState<WorkbenchSnapshot>({
    projects: [],
    plugins: [],
    customPlugins: [],
    mcpCatalog: [],
    skills: [],
    updatedAt: '',
  })
  const [market, setMarket] = useState<MarketplaceSnapshot>({
    registryUrl: '',
    registryStatus: 'idle',
    registryError: null,
    registryName: null,
    lastSyncAt: null,
    installedExternalCount: 0,
    catalog: [],
    platforms: [],
    loadErrors: [],
    updatedAt: '',
  })
  const [loading, setLoading] = useState(true)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [checkingId, setCheckingId] = useState<string | null>(null)
  const [expandedServerId, setExpandedServerId] = useState<string | null>(null)
  const [authGroups, setAuthGroups] = useState<PlatformAccountGroup[]>([])
  const [autoBindingAll, setAutoBindingAll] = useState(false)

  // Add Modal (Manual MCP or Local .tgz Developer Install)
  const [showAddModal, setShowAddModal] = useState(false)
  const [addModalTab, setAddModalTab] = useState<'mcp' | 'plugin'>('mcp')
  const [mcpConfigInput, setMcpConfigInput] = useState('')
  const [mcpNameOverride, setMcpNameOverride] = useState('')
  const [mcpDescInput, setMcpDescInput] = useState('')
  const [mcpEnvInput, setMcpEnvInput] = useState('')
  const [mcpTargetAgents, setMcpTargetAgents] = useState<string[]>([])
  const [savingMcp, setSavingMcp] = useState(false)
  const [pluginUrlOrPath, setPluginUrlOrPath] = useState('')
  const [installingPkg, setInstallingPkg] = useState(false)

  // Secret env modal
  const [secretModalServer, setSecretModalServer] = useState<CustomMcpPlugin | null>(null)
  const [secretDrafts, setSecretDrafts] = useState<Record<string, string>>({})
  const [savingSecrets, setSavingSecrets] = useState(false)

  // Skill preview modal
  const [skillPreview, setSkillPreview] = useState<{ name: string; sourceLabel: string; content: string } | null>(null)

  const [google, setGoogle] = useState<GoogleStatus | null>(null)

  const refresh = useCallback(async (force = false) => {
    setLoading(true)
    try {
      const [pRes, mRes, aRes, gRes] = await Promise.allSettled([
        rpc<WorkbenchSnapshot>(force ? 'plugins.refresh' : 'plugins.list'),
        rpc<MarketplaceSnapshot>(force ? 'marketplace.refresh' : 'marketplace.status'),
        rpc<AuthOverviewResponse>('auth.overview', { verifyOnline: false }),
        rpc<{ google: GoogleStatus }>('google.status'),
      ])
      if (pRes.status === 'fulfilled') setSnap(pRes.value)
      if (mRes.status === 'fulfilled') setMarket(mRes.value)
      if (gRes.status === 'fulfilled') setGoogle(gRes.value.google)
      if (aRes.status === 'fulfilled') setAuthGroups(aRes.value?.platforms || [])
    } catch (err) {
      onToast('error', t('加载市场数据失败', 'Failed to load marketplace'), err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [onToast, t])

  useEffect(() => {
    void refresh(false)
    return subscribeEvents(
      (ev) => {
        const ch = (ev as { channel?: string }).channel
        if (ch === 'workbench:updated') {
          setSnap(ev as unknown as WorkbenchSnapshot)
        } else if (ch === 'marketplace:updated') {
          const next = (ev as unknown as { marketplace?: MarketplaceSnapshot }).marketplace
          if (next) setMarket(next)
        } else if (ch === 'google:updated') {
          setGoogle((ev as unknown as { google: GoogleStatus }).google)
        }
      },
      () => {},
    )
  }, [refresh])

  const effectiveProjects = projects.length > 0 ? projects : snap.projects
  const installedAgents = useMemo(() => agents.filter((a) => a.installed), [agents])
  const skills: WorkbenchSkillItem[] = useMemo(() => snap.skills || [], [snap.skills])
  const corePlugins: WorkbenchPlugin[] = useMemo(
    () => snap.plugins.filter((p) => BUILTIN_CORE_PLUGIN_IDS.has(p.id)),
    [snap.plugins],
  )

  const builtinPlatforms = useMemo(() => market.platforms.filter((p) => p.builtin), [market.platforms])
  const remotePlugins = useMemo(() => market.platforms.filter((p) => !p.builtin), [market.platforms])
  const installedExternalPlugins = useMemo(() => remotePlugins.filter((p) => p.installed), [remotePlugins])
  const updatablePlugins = useMemo(() => installedExternalPlugins.filter(isPluginUpdateAvailable), [installedExternalPlugins])
  const hasInstalledPlatforms = installedExternalPlugins.length + builtinPlatforms.length > 0
  const [updatingAllPlugins, setUpdatingAllPlugins] = useState(false)
  const [savingAutoUpdate, setSavingAutoUpdate] = useState(false)
  const autoUpdateEnabled = market.autoUpdatePlugins !== false

  // Merge remote Marketplace MCP items with local fallback MCP catalog (deduped by id)
  const mergedMcpCatalog = useMemo<McpCatalogItem[]>(() => {
    const installedCatalogIds = new Set(snap.customPlugins.map((c) => c.catalogId).filter(Boolean))
    const byId = new Map<string, McpCatalogItem>()
    for (const item of market.catalog || []) {
      if (item.kind !== 'mcp') continue
      byId.set(item.id, {
        id: item.id,
        name: item.name,
        enName: item.enName || item.name,
        author: item.author || 'hsocial 官方市场',
        category: item.category || 'developer',
        featured: Boolean(item.featured),
        description: item.description,
        enDescription: item.enDescription || item.description,
        transport: item.mcpSpec?.transport || (item.mcpSpec?.url ? 'http' : 'stdio'),
        url: item.mcpSpec?.url,
        command: item.mcpSpec?.command || 'npx',
        args: Array.isArray(item.mcpSpec?.args) ? item.mcpSpec!.args! : [],
        requiredEnvKeys: Array.isArray(item.mcpSpec?.requiredEnvKeys) ? item.mcpSpec!.requiredEnvKeys! : [],
        installed: installedCatalogIds.has(item.id),
      })
    }
    for (const fallback of snap.mcpCatalog || []) {
      if (!byId.has(fallback.id)) {
        byId.set(fallback.id, fallback)
      }
    }
    return uniqueCatalog([...byId.values()], snap.customPlugins)
  }, [market.catalog, snap.customPlugins, snap.mcpCatalog])

  const remoteWorkflows = useMemo(
    () => (market.catalog || []).filter((i) => i.kind === 'workflow'),
    [market.catalog],
  )

  const discoveredMcps = snap.discoveredMcps || []
  const unimportedDiscoveredMcps = useMemo(
    () => discoveredMcps.filter((d) => !d.imported && !d.isBuiltinHsocial),
    [discoveredMcps],
  )
  const [importingMcps, setImportingMcps] = useState(false)

  const handleImportDiscoveredMcps = async (names: string[] | 'all') => {
    setImportingMcps(true)
    try {
      const res = await rpc<{ importedCount: number }>('plugins.importDiscovered', { names })
      onToast(
        'success',
        t(`已共用 ${res.importedCount} 个 MCP`, `Now sharing ${res.importedCount} MCP server(s)`),
        t('所有助理和智能体都能用了', 'Every assistant and agent can use it'),
      )
      await refresh(true)
    } catch (err) {
      onToast('error', t('没有共用成功', 'Could not share it'), err instanceof Error ? err.message : String(err))
    } finally {
      setImportingMcps(false)
    }
  }

  const installedCount =
    snap.customPlugins.length +
    unimportedDiscoveredMcps.length +
    installedExternalPlugins.length +
    builtinPlatforms.filter((p) => p.enabled).length

  const q = query.trim().toLowerCase()
  const matchQuery = useCallback(
    (...parts: Array<string | null | undefined>) => {
      if (!q) return true
      return parts.some((s) => s && s.toLowerCase().includes(q))
    },
    [q],
  )

  const filteredBuiltinPlatforms = useMemo(
    () => builtinPlatforms.filter((p) => matchQuery(p.id, p.name, p.enName, p.description, p.enDescription)),
    [builtinPlatforms, matchQuery],
  )
  const filteredRemotePlugins = useMemo(
    () => remotePlugins.filter((p) => matchQuery(p.id, p.name, p.enName, p.description, p.enDescription, p.author)),
    [remotePlugins, matchQuery],
  )
  const filteredMcp = useMemo(
    () => mergedMcpCatalog.filter((c) => matchQuery(c.name, c.enName, c.description, c.enDescription, c.author, c.category)),
    [mergedMcpCatalog, matchQuery],
  )
  const googleCards = GOOGLE_CARDS.filter((c) => matchQuery('Google', c.name, c.enName, c.text, c.enText))
  const filteredSkills = useMemo(
    () => skills.filter((s) => matchQuery(s.name, s.slug, s.description, s.sourceLabel)),
    [skills, matchQuery],
  )
  const filteredWorkflows = useMemo(
    () => remoteWorkflows.filter((w) => matchQuery(w.name, w.enName, w.description, w.enDescription)),
    [remoteWorkflows, matchQuery],
  )

  // ==================== Actions ====================

  const handleInstallPlugin = async (item: MarketplacePlatformItem) => {
    const isUpdate = Boolean(item.installed)
    setBusyId(`plat:${item.id}`)
    try {
      await rpc('marketplace.install', { id: item.id })
      const targetVer = item.availableVersion || item.version || ''
      onToast(
        'success',
        isUpdate
          ? t(`已更新插件「${item.name}」${targetVer ? `至 v${targetVer}` : ''}`, `Updated "${item.enName}"${targetVer ? ` to v${targetVer}` : ''}`)
          : t(`已安装插件「${item.name}」`, `Installed "${item.enName}"`),
        t('已自动热加载至工作台与 CLI/MCP', 'Hot-loaded into workbench & CLI/MCP'),
      )
    } catch (err) {
      onToast(
        'error',
        isUpdate ? t(`更新「${item.name}」失败`, `Failed to update "${item.enName}"`) : t(`安装「${item.name}」失败`, `Failed to install "${item.enName}"`),
        err instanceof Error ? err.message : String(err),
      )
    } finally {
      setBusyId(null)
    }
  }

  const handleUpdateAllPlugins = async () => {
    if (updatablePlugins.length === 0) return
    setUpdatingAllPlugins(true)
    let okCount = 0
    const failed: string[] = []
    try {
      for (const item of updatablePlugins) {
        try {
          await rpc('marketplace.install', { id: item.id })
          okCount++
        } catch (err) {
          failed.push(`${isEn ? item.enName : item.name}: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
      if (okCount > 0 && failed.length === 0) {
        onToast('success', t(`已更新 ${okCount} 个插件`, `Updated ${okCount} plugin(s)`), t('全部已自动热加载生效', 'All updated plugins hot-loaded'))
      } else if (okCount > 0) {
        onToast('info', t(`已更新 ${okCount} 个，${failed.length} 个失败`, `Updated ${okCount}, ${failed.length} failed`), failed[0])
      } else if (failed.length > 0) {
        onToast('error', t('插件更新失败', 'Plugin update failed'), failed[0])
      }
    } finally {
      setUpdatingAllPlugins(false)
    }
  }

  const handleToggleAutoUpdatePlugins = async () => {
    const next = !autoUpdateEnabled
    setSavingAutoUpdate(true)
    try {
      const snapRes = await rpc<MarketplaceSnapshot>('marketplace.setAutoUpdate', { enabled: next })
      if (snapRes && Array.isArray(snapRes.platforms)) setMarket(snapRes)
      onToast(
        'info',
        next ? t('已开启官方插件自动更新', 'Plugin auto-update enabled') : t('已关闭官方插件自动更新', 'Plugin auto-update disabled'),
        next
          ? t('启动与联网刷新时将自动更新已启用插件，失败自动回滚', 'Enabled plugins update automatically on launch with rollback protection')
          : t('发现新版本时仅提示，由你手动点击更新', 'Updates will show a badge for manual installation'),
      )
    } catch (err) {
      onToast('error', t('设置自动更新失败', 'Failed to update setting'), err instanceof Error ? err.message : String(err))
    } finally {
      setSavingAutoUpdate(false)
    }
  }

  const handleUninstallPlugin = async (item: MarketplacePlatformItem) => {
    setBusyId(`plat:${item.id}`)
    try {
      await rpc('marketplace.uninstall', { id: item.id })
      onToast('info', t(`已卸载插件「${item.name}」`, `Uninstalled "${item.enName}"`))
    } catch (err) {
      onToast('error', t('卸载失败', 'Uninstall failed'), err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }

  const handleTogglePlatform = async (item: MarketplacePlatformItem) => {
    setBusyId(`plat:${item.id}`)
    try {
      await rpc('marketplace.togglePlatform', { id: item.id, enabled: !item.enabled })
      onToast('info', !item.enabled ? t(`已启用 ${item.name}`, `Enabled ${item.enName}`) : t(`已停用 ${item.name}`, `Disabled ${item.enName}`))
    } catch (err) {
      onToast('error', t('切换失败', 'Toggle failed'), err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }

  const handleInstallLocalOrUrlPkg = async () => {
    const raw = pluginUrlOrPath.trim()
    if (!raw) return
    setInstallingPkg(true)
    try {
      const payload = /^https?:\/\//i.test(raw) ? { packageUrl: raw } : { packagePath: raw }
      const res = await rpc<{ ok: boolean; pluginId: string }>('marketplace.install', payload)
      setPluginUrlOrPath('')
      setShowAddModal(false)
      setViewTab('installed')
      onToast('success', t(`已安装插件「${res.pluginId}」`, `Installed "${res.pluginId}"`))
    } catch (err) {
      onToast('error', t('插件包安装失败', 'Package install failed'), err instanceof Error ? err.message : String(err))
    } finally {
      setInstallingPkg(false)
    }
  }

  const handlePickLocalTgz = async () => {
    try {
      const picked = await pickLocalPath({ mode: 'file', title: t('选择 .tgz 插件包', 'Select .tgz plugin archive') })
      const pickedStr = typeof picked === 'string' ? picked : Array.isArray(picked) ? picked[0] : ''
      if (pickedStr) setPluginUrlOrPath(pickedStr)
    } catch {}
  }

  const handleGoogleSignIn = async () => {
    setBusyId('google')
    try {
      openExternalUrl((await rpc<{ url: string }>('google.signIn')).url)
    } catch (err) {
      onToast('error', t('打不开 Google 登录', 'Could not open Google sign-in'), err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }

  const handleGoogleSignOut = async () => {
    setBusyId('google')
    try {
      setGoogle((await rpc<{ google: GoogleStatus }>('google.signOut')).google)
    } catch (err) {
      onToast('error', t('没有退出', 'Could not sign out'), err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }

  const handleInstallCatalogMcp = async (item: McpCatalogItem) => {
    setBusyId(`cat:${item.id}`)
    try {
      const res = await rpc<{ plugin: CustomMcpPlugin }>('mcp.add', { catalogId: item.id })
      const added = res.plugin
      onToast('success', t(`已添加 ${item.name}`, `Added ${item.enName}`), t('所有助理和智能体都能用了', 'Every assistant and agent can use it'))
      if (added && (added.missingEnvKeys?.length ?? 0) > 0) {
        const drafts: Record<string, string> = {}
        for (const k of added.missingEnvKeys || []) drafts[k] = ''
        setSecretDrafts(drafts)
        setSecretModalServer(added)
      } else if (added) {
        setViewTab('installed')
        setExpandedServerId(added.id)
        void handleCheckMcp(added.id, true)
      }
    } catch (err) {
      onToast('error', t('添加失败', 'Add failed'), err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }

  const handleAddManualMcp = async () => {
    if (!mcpConfigInput.trim()) return
    setSavingMcp(true)
    try {
      const envObj: Record<string, string> = {}
      for (const line of mcpEnvInput.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (!trimmed || trimmed.startsWith('#')) continue
        const eq = trimmed.indexOf('=')
        if (eq > 0) envObj[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim()
      }
      const res = await rpc<{ plugin: CustomMcpPlugin }>('mcp.add', {
        rawInput: mcpConfigInput.trim(),
        name: mcpNameOverride.trim() || undefined,
        description: mcpDescInput.trim() || undefined,
        env: envObj,
        agents: mcpTargetAgents.length > 0 ? mcpTargetAgents : null,
      })
      setShowAddModal(false)
      setMcpConfigInput('')
      setMcpNameOverride('')
      setMcpDescInput('')
      setMcpEnvInput('')
      setMcpTargetAgents([])
      setViewTab('installed')
      setExpandedServerId(res.plugin.id)
      onToast('success', t(`已添加 MCP：${res.plugin.name}`, `Added MCP: ${res.plugin.name}`))
      void handleCheckMcp(res.plugin.id, true)
    } catch (err) {
      onToast('error', t('添加 MCP 失败', 'Failed to add MCP'), err instanceof Error ? err.message : String(err))
    } finally {
      setSavingMcp(false)
    }
  }

  const handleCheckMcp = async (id: string, silent = false) => {
    setCheckingId(id)
    try {
      const res = await rpc<McpCheckResult>('mcp.check', { id })
      if (!silent) {
        if (res.status === 'connected') {
          onToast('success', t(`连接成功 · 发现 ${res.tools.length} 个工具`, `Connected · ${res.tools.length} tools`))
        } else {
          onToast('info', res.error || t('检测完成', 'Check finished'))
        }
      }
    } catch (err) {
      if (!silent) onToast('error', t('检测失败', 'Check failed'), err instanceof Error ? err.message : String(err))
    } finally {
      setCheckingId(null)
    }
  }

  const handleUpdateMcp = async (id: string, patch: Record<string, unknown>) => {
    try {
      await rpc('mcp.update', { id, ...patch })
    } catch (err) {
      onToast('error', t('更新配置失败', 'Update failed'), err instanceof Error ? err.message : String(err))
    }
  }

  const handleRemoveMcp = async (id: string, name: string) => {
    try {
      await rpc('mcp.remove', { id })
      if (expandedServerId === id) setExpandedServerId(null)
      onToast('info', t(`已移除「${name}」`, `Removed "${name}"`))
    } catch (err) {
      onToast('error', t('移除失败', 'Remove failed'), err instanceof Error ? err.message : String(err))
    }
  }

  const handleSaveSecrets = async () => {
    if (!secretModalServer) return
    setSavingSecrets(true)
    try {
      const nonEmpty: Record<string, string> = {}
      for (const [k, v] of Object.entries(secretDrafts)) {
        if (v.trim()) nonEmpty[k] = v.trim()
      }
      await rpc('mcp.update', { id: secretModalServer.id, env: nonEmpty })
      const targetId = secretModalServer.id
      setSecretModalServer(null)
      onToast('success', t('密钥已安全保存（本机 0600）', 'Secrets saved locally (mode 0600)'))
      void handleCheckMcp(targetId)
    } catch (err) {
      onToast('error', t('保存失败', 'Save failed'), err instanceof Error ? err.message : String(err))
    } finally {
      setSavingSecrets(false)
    }
  }

  const handleToggleCorePlugin = async (p: WorkbenchPlugin) => {
    setBusyId(`core:${p.id}`)
    try {
      await rpc('plugins.toggle', { id: p.id, enabled: !p.enabled })
    } catch (err) {
      onToast('error', t('切换失败', 'Toggle failed'), err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }

  const handleToggleSkill = async (skill: WorkbenchSkillItem) => {
    setBusyId(`skill:${skill.id}`)
    try {
      await rpc('skills.toggle', { id: skill.id, enabled: !skill.enabled })
    } catch (err) {
      onToast('error', t('切换技能失败', 'Failed to toggle skill'), err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }

  const handlePreviewSkill = async (skill: WorkbenchSkillItem) => {
    try {
      const res = await rpc<{ name: string; sourceLabel: string; content: string }>('skills.read', { id: skill.id })
      setSkillPreview(res)
    } catch (err) {
      onToast('error', t('读取技能文档失败', 'Failed to read skill'), err instanceof Error ? err.message : String(err))
    }
  }

  const categoryPills: Array<{ id: CategoryFilter; label: string }> = [
    { id: 'all', label: t('全部', 'All') },
    { id: 'plugin', label: t('插件', 'Plugins') },
    { id: 'skill', label: t('技能', 'Skills') },
    { id: 'mcp', label: t('MCP 服务器', 'MCP Servers') },
    { id: 'workflow', label: t('工作流', 'Workflows') },
  ]

  const authGroupMap = useMemo(() => {
    const map = new Map<string, PlatformAccountGroup>()
    for (const g of authGroups) map.set(g.platformId, g)
    return map
  }, [authGroups])

  const handleQuickChromeBind = async (item: MarketplacePlatformItem) => {
    setBusyId(`bind:${item.id}`)
    try {
      const res = await rpc<{ status?: string; message?: string }>('browser.captureOneClick', {
        platform: item.id,
        accountMode: 'auto',
        confirm: true,
      })
      if (res?.status === 'saved') {
        onToast('success', t(`已通过 Chrome 绑定 ${item.name}`, `Bound ${item.enName} from Chrome`))
        const ov = await rpc<AuthOverviewResponse>('auth.overview', { verifyOnline: false }).catch(() => null)
        if (ov) setAuthGroups(ov.platforms || [])
      } else {
        onToast('info', t(`请在打开的页面完成 ${item.name} 登录`, `Finish signing into ${item.enName}`), res?.message)
        onOpenAccounts?.(item.id)
      }
    } catch (err) {
      onToast(
        'info',
        t(`未能直连桌面 Chrome，已为你打开 ${item.name} 账号配置`, `Opened ${item.enName} account setup`),
        err instanceof Error ? err.message : String(err),
      )
      onOpenAccounts?.(item.id)
    } finally {
      setBusyId(null)
    }
  }

  const handleAutoBindAllChrome = async () => {
    setAutoBindingAll(true)
    try {
      const res = await rpc<{ boundCount?: number; scannedCount?: number }>('browser.autoBindAll', { confirm: true })
      const ov = await rpc<AuthOverviewResponse>('auth.overview', { verifyOnline: false }).catch(() => null)
      if (ov) setAuthGroups(ov.platforms || [])
      if ((res?.boundCount ?? 0) > 0) {
        onToast('success', t(`已从浏览器一键同步 ${res.boundCount} 个平台账号`, `Synced ${res.boundCount} platform account(s) from Chrome`))
      } else {
        onToast('info', t('未在当前 Chrome 检测到新的已登录平台，可点开单个平台进行独立浏览器登录', 'No newly logged-in platforms found in Chrome'))
        onOpenAccounts?.(null)
      }
    } catch (err) {
      onToast(
        'info',
        t('请先授权或开启 Chrome 远程调试，或使用独立浏览器登录', 'Connect desktop Chrome or use isolated browser login'),
        err instanceof Error ? err.message : String(err),
      )
      onOpenAccounts?.(null)
    } finally {
      setAutoBindingAll(false)
    }
  }

  const renderPlatformCard = (item: MarketplacePlatformItem) => {
    const vis = getPlatformVisual(item.id, item.name, lang)
    const isBusy = busyId === `plat:${item.id}` || (updatingAllPlugins && isPluginUpdateAvailable(item))
    const isBinding = busyId === `bind:${item.id}`
    const hasUpdate = isPluginUpdateAvailable(item)
    const acctGroup = authGroupMap.get(item.id)
    const acctCount = acctGroup?.accountCount ?? 0
    const primaryAcct = acctGroup?.accounts?.find((a) => a.current) || acctGroup?.accounts?.[0] || null
    const primaryLabel = primaryAcct?.user?.name || primaryAcct?.label || primaryAcct?.account || null
    return (
      <div
        key={item.id}
        className="flex flex-col justify-between rounded-[12px] border p-4 transition hover:border-[var(--border-strong)]"
        style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
      >
        <div>
          <div className="flex items-start justify-between gap-2.5">
            <div className="flex min-w-0 items-center gap-2.5">
              <PlatformBrandBadge platformId={item.id} vis={vis} />
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="truncate text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                    {isEn ? item.enName : item.name}
                  </span>
                  {item.builtin && (
                    <span className="shrink-0 rounded-full px-1.5 py-0.2 text-[10px] font-medium" style={{ background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}>
                      {t('开源内置', 'Built-in')}
                    </span>
                  )}
                </div>
                <div className="truncate text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                  {isEn ? item.enAuthor || item.author : item.author}
                  {item.version ? ` · v${item.version}` : ''}
                  {hasUpdate && item.availableVersion && item.availableVersion !== item.version && (
                    <span className="ml-1 font-medium" style={{ color: 'var(--accent)' }}>
                      → v{item.availableVersion}
                    </span>
                  )}
                </div>
              </div>
            </div>

            {item.builtin ? (
              <button
                type="button"
                role="switch"
                aria-checked={item.enabled}
                disabled={isBusy}
                onClick={() => void handleTogglePlatform(item)}
                className="hs-switch shrink-0"
              >
                <span className="hs-switch-knob" />
              </button>
            ) : hasUpdate ? (
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleInstallPlugin(item)}
                className="hs-btn-primary flex shrink-0 items-center gap-1 !h-7 !px-2.5 text-[11.5px]"
                title={item.availableVersion ? t(`更新到 v${item.availableVersion}`, `Update to v${item.availableVersion}`) : t('更新插件', 'Update plugin')}
              >
                {isBusy ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
                <span>{t('更新', 'Update')}</span>
              </button>
            ) : item.installed ? (
              <span
                className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                style={{ background: 'var(--success-tint)', color: 'var(--success)' }}
              >
                <Check size={11} />
                {t('已安装', 'Installed')}
              </span>
            ) : (
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleInstallPlugin(item)}
                className="hs-btn-primary flex shrink-0 items-center gap-1 !h-7 !px-2.5 text-[11.5px]"
              >
                {isBusy ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />}
                <span>{t('安装', 'Install')}</span>
              </button>
            )}
          </div>

          <p className="mt-2.5 line-clamp-2 text-[12px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
            {isEn ? item.enDescription : item.description}
          </p>

          {(item.installed || item.builtin) && (
            <div className="mt-2.5 flex items-center gap-1.5">
              {acctCount > 0 ? (
                <span
                  className="inline-flex max-w-full items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium"
                  style={{ background: 'var(--success-tint)', color: 'var(--success)' }}
                >
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: 'var(--success)' }} />
                  <span className="truncate">
                    {t(`已配置：${primaryLabel || `${acctCount} 个账号`}`, `Connected: ${primaryLabel || `${acctCount} account(s)`}`)}
                    {acctCount > 1 ? ` +${acctCount - 1}` : ''}
                  </span>
                </span>
              ) : (
                <span
                  className="inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px]"
                  style={{ background: 'var(--bg-subtle)', color: 'var(--text-tertiary)' }}
                >
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: 'var(--text-disabled)' }} />
                  <span>{t('未配置账号', 'No account linked')}</span>
                </span>
              )}
            </div>
          )}
        </div>

        {(item.installed || item.builtin) && (
          <div className="mt-3 flex items-center justify-between gap-2 border-t pt-2.5" style={{ borderColor: 'var(--border-subtle)' }}>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={isBinding}
                onClick={() => void handleQuickChromeBind(item)}
                className="flex items-center gap-1 rounded-[7px] border px-2 py-1 text-[11.5px] font-medium transition hover:border-[var(--border-strong)]"
                style={{ background: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
              >
                {isBinding ? <Loader2 size={12} className="animate-spin" /> : <Chrome size={12} style={{ color: 'var(--accent)' }} />}
                <span>{t('浏览器一键配置', '1-Click Browser')}</span>
              </button>
              <button
                type="button"
                onClick={() => onOpenAccounts?.(item.id)}
                className="flex items-center gap-1 text-[11.5px] font-medium transition hover:underline"
                style={{ color: 'var(--text-secondary)' }}
              >
                <ShieldCheck size={12} style={{ color: 'var(--text-tertiary)' }} />
                <span>{t('账号管理', 'Manage')}</span>
              </button>
            </div>
            {!item.builtin && (
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleUninstallPlugin(item)}
                className="flex items-center gap-1 text-[11.5px] transition hover:text-[var(--danger)]"
                style={{ color: 'var(--text-tertiary)' }}
              >
                <Trash2 size={12} />
                <span>{t('卸载', 'Uninstall')}</span>
              </button>
            )}
          </div>
        )}
      </div>
    )
  }

  const renderGoogleCard = (card: (typeof GOOGLE_CARDS)[number]) => {
    const added = Boolean(google?.connected) && card.ids.every((id) => google!.services.find((service) => service.id === id)?.granted)
    return (
      <div key={card.name} className="rounded-[12px] border p-4 transition hover:border-[var(--border-strong)]" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}>
        <div className="flex items-start justify-between gap-2.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[9px] text-[13px] font-bold text-white" style={{ background: card.bg }}>{card.glyph}</div>
            <div className="min-w-0">
              <div className="truncate text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>{isEn ? card.enName : card.name}</div>
              <div className="truncate text-[11px]" style={{ color: 'var(--text-tertiary)' }}>google.com · MCP</div>
            </div>
          </div>
          {added ? (
            <button type="button" onClick={() => setViewTab('installed')} className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium" style={{ background: 'var(--success-tint)', color: 'var(--success)' }}>
              <Check size={11} />
              {t('已添加', 'Added')}
            </button>
          ) : (
            <button type="button" disabled={busyId === 'google' || !google} onClick={() => void handleGoogleSignIn()} className="hs-btn-ghost flex shrink-0 items-center gap-1 !h-7 !px-2.5 text-[11.5px]">
              {busyId === 'google' || google?.signingIn ? <Loader2 size={12} className="animate-spin" /> : <Plus size={12} />}
              <span>{google?.expired ? t('重新登录', 'Sign in again') : t('添加', 'Add')}</span>
            </button>
          )}
        </div>
        <p className="mt-2.5 line-clamp-2 text-[12px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>{isEn ? card.enText : card.text}</p>
      </div>
    )
  }

  const renderMcpCard = (item: McpCatalogItem) => {
    const vis = mcpVisual(item.id)
    const isBusy = busyId === `cat:${item.id}`
    return (
      <div
        key={item.id}
        className="flex flex-col justify-between rounded-[12px] border p-4 transition hover:border-[var(--border-strong)]"
        style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
      >
        <div>
          <div className="flex items-start justify-between gap-2.5">
            <div className="flex min-w-0 items-center gap-2.5">
              <div
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[9px] text-[12px] font-bold"
                style={{ background: vis.bg, color: vis.fg }}
              >
                {vis.glyph}
              </div>
              <div className="min-w-0">
                <div className="truncate text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                  {isEn ? item.enName : item.name}
                </div>
                <div className="truncate text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                  {item.author} · MCP
                </div>
              </div>
            </div>

            {item.installed ? (
              <button
                type="button"
                onClick={() => setViewTab('installed')}
                className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                style={{ background: 'var(--success-tint)', color: 'var(--success)' }}
              >
                <Check size={11} />
                {t('已添加', 'Added')}
              </button>
            ) : (
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleInstallCatalogMcp(item)}
                className="hs-btn-ghost flex shrink-0 items-center gap-1 !h-7 !px-2.5 text-[11.5px]"
              >
                {isBusy ? <Loader2 size={12} className="animate-spin" /> : <Plus size={12} />}
                <span>{t('添加', 'Add')}</span>
              </button>
            )}
          </div>
          <p className="mt-2.5 line-clamp-2 text-[12px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
            {isEn ? item.enDescription : item.description}
          </p>
        </div>
      </div>
    )
  }

  return (
    <div className="h-full overflow-y-auto px-6 py-6" style={{ background: 'var(--bg-canvas)' }}>
      <div className="mx-auto max-w-[1040px] space-y-5">
        {/* Top Header */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <h2 className="text-[22px] font-semibold tracking-tight" style={{ color: 'var(--text-primary)' }}>
              {t('市场', 'Marketplace')}
            </h2>
            <div className="flex items-center rounded-[9px] p-0.5" style={{ background: 'var(--bg-subtle)' }}>
              <button
                type="button"
                onClick={() => setViewTab('discover')}
                className="h-[28px] rounded-[7px] px-3 text-[12.5px] font-medium transition"
                style={{
                  background: viewTab === 'discover' ? 'var(--bg-surface)' : 'transparent',
                  color: viewTab === 'discover' ? 'var(--text-primary)' : 'var(--text-secondary)',
                  boxShadow: viewTab === 'discover' ? '0 1px 2px rgba(0,0,0,0.06)' : undefined,
                }}
              >
                {t('发现', 'Discover')}
              </button>
              <button
                type="button"
                onClick={() => setViewTab('installed')}
                className="flex h-[28px] items-center gap-1.5 rounded-[7px] px-3 text-[12.5px] font-medium transition"
                style={{
                  background: viewTab === 'installed' ? 'var(--bg-surface)' : 'transparent',
                  color: viewTab === 'installed' ? 'var(--text-primary)' : 'var(--text-secondary)',
                  boxShadow: viewTab === 'installed' ? '0 1px 2px rgba(0,0,0,0.06)' : undefined,
                }}
              >
                <span>{t('已安装', 'Installed')}</span>
                <span
                  className="tabular rounded-full px-1.5 py-0.2 text-[10.5px] font-semibold"
                  style={{ background: 'var(--fox-soft)', color: 'var(--fox-ink)' }}
                >
                  {installedCount}
                </span>
                {updatablePlugins.length > 0 && (
                  <span
                    className="tabular rounded-full px-1.5 py-0.2 text-[10px] font-semibold"
                    style={{ background: 'var(--accent)', color: '#ffffff' }}
                    title={t(`有 ${updatablePlugins.length} 个插件可更新`, `${updatablePlugins.length} plugin update(s) available`)}
                  >
                    ↑{updatablePlugins.length}
                  </span>
                )}
              </button>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <div className="relative">
              <Search size={13.5} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2" style={{ color: 'var(--text-tertiary)' }} />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t('搜索市场…', 'Search marketplace…')}
                className="h-8 w-[200px] rounded-[8px] border pr-2.5 pl-8 text-[12.5px] outline-none sm:w-[240px]"
                style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
              />
            </div>

            <button
              type="button"
              onClick={() => {
                setAddModalTab('mcp')
                setShowAddModal(true)
              }}
              className="hs-btn-primary flex items-center gap-1.5 !h-8 !px-3 text-[12.5px]"
            >
              <Plus size={13.5} />
              <span>{t('添加', 'Add')}</span>
            </button>

            <button
              type="button"
              disabled={loading}
              onClick={() => void refresh(true)}
              title={t('刷新官方市场目录', 'Refresh marketplace')}
              className="hs-icon-btn !h-8 !w-8 border"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              {loading ? <Loader2 size={13.5} className="animate-spin" /> : <RefreshCw size={13.5} />}
            </button>
          </div>
        </div>

        {/* Quiet offline fallback notice ONLY if unreachable (zero nagging banner when connected!) */}
        {market.registryStatus === 'offline' && market.registryError && (
          <div
            className="flex items-center justify-between gap-3 rounded-[10px] border px-3.5 py-2 text-[12px]"
            style={{ background: 'var(--bg-subtle)', borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
          >
            <div className="flex items-center gap-2">
              <AlertCircle size={14} style={{ color: 'var(--text-tertiary)' }} />
              <span>
                {t(
                  '官方市场目录暂时不可达，当前仅显示本地已安装扩展与插件。',
                  'Marketplace catalog is temporarily unreachable; showing locally installed extensions.',
                )}
              </span>
            </div>
            <button
              type="button"
              onClick={() => void refresh(true)}
              className="shrink-0 font-medium underline"
              style={{ color: 'var(--text-primary)' }}
            >
              {t('重试', 'Retry')}
            </button>
          </div>
        )}

        {/* ==================== DISCOVER TAB ==================== */}
        {viewTab === 'discover' && (
          <>
            {/* Category Pills */}
            <div className="flex flex-wrap items-center gap-1.5">
              {categoryPills.map((pill) => {
                const active = category === pill.id
                return (
                  <button
                    key={pill.id}
                    type="button"
                    onClick={() => setCategory(pill.id)}
                    className="h-[29px] rounded-full px-3.5 text-[12.5px] font-medium transition"
                    style={{
                      background: active ? 'var(--fill-ink)' : 'var(--bg-subtle)',
                      color: active ? 'var(--on-fill)' : 'var(--text-secondary)',
                    }}
                  >
                    {pill.label}
                  </button>
                )
              })}
            </div>

            {/* 1. MCP servers, shared by every assistant and agent */}
            {(category === 'all' || category === 'mcp') && filteredMcp.length + googleCards.length > 0 && (
              <section className="space-y-3">
                <h3 className="flex items-center gap-2 text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                  <Server size={15} style={{ color: 'var(--accent)' }} />
                  <span>{t('MCP 服务器', 'MCP Servers')}</span>
                  <span className="tabular text-[12px] font-normal" style={{ color: 'var(--text-tertiary)' }}>
                    {filteredMcp.length + googleCards.length}
                  </span>
                </h3>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {googleCards.map(renderGoogleCard)}
                  {filteredMcp.map(renderMcpCard)}
                </div>
              </section>
            )}

            {/* 2. Official Marketplace Plugins (dynamically loaded from hsocial-portal, zero hardcoding!) */}
            {(category === 'plugin' || (category === 'all' && filteredRemotePlugins.length + filteredBuiltinPlatforms.length > 0)) && (
              <section className="space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="flex items-center gap-2 text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                    <Package size={15} style={{ color: 'var(--accent)' }} />
                    <span>{t('官方市场插件', 'Official Marketplace Plugins')}</span>
                    <span className="tabular text-[12px] font-normal" style={{ color: 'var(--text-tertiary)' }}>
                      {filteredRemotePlugins.length + filteredBuiltinPlatforms.length}
                    </span>
                  </h3>
                  {hasInstalledPlatforms && (
                    <div className="flex flex-wrap items-center gap-2">
                      <label
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-[7px] border px-2 py-1 text-[11.5px]"
                        style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)', color: 'var(--text-secondary)' }}
                        title={t('启动时后台自动更新已启用的官方插件（失败自动回滚旧版）', 'Automatically update enabled plugins on startup with automatic rollback on failure')}
                      >
                        <span>{t('自动更新', 'Auto-update')}</span>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={autoUpdateEnabled}
                          disabled={savingAutoUpdate}
                          onClick={() => void handleToggleAutoUpdatePlugins()}
                          className="hs-switch"
                        >
                          <span className="hs-switch-knob" />
                        </button>
                      </label>
                      {updatablePlugins.length > 0 && (
                        <button
                          type="button"
                          disabled={updatingAllPlugins}
                          onClick={() => void handleUpdateAllPlugins()}
                          className="hs-btn-primary flex items-center gap-1.5 !h-7 !px-2.5 text-[12px]"
                        >
                          {updatingAllPlugins ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
                          <span>{t(`全部更新 (${updatablePlugins.length})`, `Update All (${updatablePlugins.length})`)}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={autoBindingAll}
                        onClick={() => void handleAutoBindAllChrome()}
                        className="hs-btn-ghost flex items-center gap-1.5 !h-7 !px-2.5 text-[12px]"
                      >
                        {autoBindingAll ? <Loader2 size={12.5} className="animate-spin" /> : <Chrome size={12.5} style={{ color: 'var(--accent)' }} />}
                        <span>{t('一键同步浏览器账号', '1-Click Sync All from Chrome')}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => onOpenAccounts?.(null)}
                        className="flex items-center gap-1 text-[12px] font-medium transition hover:underline"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        <ShieldCheck size={13} style={{ color: 'var(--accent)' }} />
                        <span>{t('管理平台账号', 'Manage Accounts')}</span>
                      </button>
                    </div>
                  )}
                </div>

                {filteredRemotePlugins.length + filteredBuiltinPlatforms.length > 0 ? (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                    {filteredRemotePlugins.map(renderPlatformCard)}
                    {filteredBuiltinPlatforms.map(renderPlatformCard)}
                  </div>
                ) : (
                  <div className="rounded-[12px] border p-5 text-center text-[12.5px]" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}>
                    {t(
                      '暂无可展示的外部插件。待官方市场连通后可一键安装，或点击右上角「+ 添加」安装本地 .tgz 插件包。',
                      'No external plugins available yet. Install from the official marketplace once connected, or use "+ Add" for a local .tgz plugin.',
                    )}
                  </div>
                )}
              </section>
            )}

            {/* 3. Unified Skills */}
            {(category === 'all' || category === 'skill') && (
              <section className="space-y-3">
                <h3 className="flex items-center gap-2 text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                  <BookOpen size={15} style={{ color: 'var(--accent)' }} />
                  <span>{t('本地统一技能库', 'Unified Local Skills')}</span>
                  <span className="tabular text-[12px] font-normal" style={{ color: 'var(--text-tertiary)' }}>
                    {filteredSkills.length}
                  </span>
                </h3>
                {filteredSkills.length === 0 ? (
                  <div className="rounded-[12px] border p-5 text-center text-[12.5px]" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}>
                    {t('未检测到本地技能（自动扫描 ~/.agents/skills、~/.claude/skills 与项目 .agents/skills）。', 'No local skills found.')}
                  </div>
                ) : (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                    {filteredSkills.map((sk) => (
                      <div
                        key={sk.id}
                        className="flex flex-col justify-between rounded-[12px] border p-3.5"
                        style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
                      >
                        <div>
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <div className="truncate text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>{sk.name}</div>
                              <div className="truncate text-[11px]" style={{ color: 'var(--text-tertiary)' }}>{sk.sourceLabel}</div>
                            </div>
                            <button
                              type="button"
                              role="switch"
                              aria-checked={sk.enabled}
                              disabled={busyId === `skill:${sk.id}`}
                              onClick={() => void handleToggleSkill(sk)}
                              className="hs-switch shrink-0"
                            >
                              <span className="hs-switch-knob" />
                            </button>
                          </div>
                          <p className="mt-2 line-clamp-2 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                            {sk.description || sk.slug}
                          </p>
                        </div>
                        <div className="mt-2.5 flex justify-end border-t pt-2" style={{ borderColor: 'var(--border-subtle)' }}>
                          <button
                            type="button"
                            onClick={() => void handlePreviewSkill(sk)}
                            className="flex items-center gap-1 text-[11.5px] font-medium hover:underline"
                            style={{ color: 'var(--text-secondary)' }}
                          >
                            <Eye size={12} />
                            <span>{t('查看文档', 'View')}</span>
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}

            {/* 4. Workflows */}
            {(category === 'all' || category === 'workflow') && (
              <section className="space-y-3">
                <h3 className="flex items-center gap-2 text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                  <Blocks size={15} style={{ color: 'var(--accent)' }} />
                  <span>{t('工作流', 'Workflows')}</span>
                </h3>
                {filteredWorkflows.length === 0 ? (
                  <div className="rounded-[12px] border p-5 text-center text-[12.5px]" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}>
                    {t('官方市场暂未发布工作流模板，发布后将在此自动出现。', 'No published workflows yet.')}
                  </div>
                ) : (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                    {filteredWorkflows.map(renderPlatformCard)}
                  </div>
                )}
              </section>
            )}
          </>
        )}

        {/* ==================== INSTALLED TAB ==================== */}
        {viewTab === 'installed' && (
          <div className="space-y-6">
            {google?.connected && (
              <section className="flex items-center justify-between gap-3 rounded-[12px] border px-4 py-3" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}>
                <div className="min-w-0">
                  <div className="text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>Google</div>
                  <div className="truncate text-[12px]" style={{ color: 'var(--text-tertiary)' }}>{[google.email, google.services.filter((service) => service.granted).map((service) => service.name).join('、')].filter(Boolean).join(' · ')}</div>
                </div>
                <button type="button" disabled={busyId === 'google'} onClick={() => void handleGoogleSignOut()} className="hs-btn-surface h-7.5 shrink-0 px-3 text-[12px]">{t('退出登录', 'Sign out')}</button>
              </section>
            )}

            {/* Installed MCP Servers with Inspector */}
            <section className="space-y-2.5">
              <div className="flex items-center justify-between">
                <h3 className="text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                  {t('MCP 服务器', 'MCP Servers')} ({snap.customPlugins.length})
                </h3>
                <button
                  type="button"
                  onClick={() => {
                    setAddModalTab('mcp')
                    setShowAddModal(true)
                  }}
                  className="hs-btn-ghost flex items-center gap-1 !h-7 !px-2.5 text-[12px]"
                >
                  <Plus size={12.5} />
                  <span>{t('手动添加 MCP', 'Add MCP')}</span>
                </button>
              </div>

              {snap.customPlugins.length === 0 ? (
                <div className="rounded-[12px] border p-5 text-center text-[12.5px]" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}>
                  {t('暂未添加 MCP 服务器。前往「发现」一键添加或点击右上角「+ 添加」。', 'No MCP servers configured yet.')}
                </div>
              ) : (
                <div className="space-y-2">
                  {snap.customPlugins.map((srv) => {
                    const badge = mcpCheckBadge(srv, isEn)
                    const expanded = expandedServerId === srv.id
                    const checking = checkingId === srv.id
                    const tools = srv.lastCheck?.tools || []
                    const disabledTools = new Set(srv.disabledTools || [])
                    return (
                      <div
                        key={srv.id}
                        className="rounded-[12px] border"
                        style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
                          <button
                            type="button"
                            onClick={() => setExpandedServerId(expanded ? null : srv.id)}
                            className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                          >
                            {expanded ? <ChevronDown size={14} style={{ color: 'var(--text-tertiary)' }} /> : <ChevronRight size={14} style={{ color: 'var(--text-tertiary)' }} />}
                            <PlugZap size={15} style={{ color: 'var(--accent)' }} />
                            <div className="min-w-0">
                              <div className="flex items-center gap-2">
                                <span className="truncate text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>{srv.name}</span>
                                <span className="rounded-full px-2 py-0.5 text-[10.5px] font-medium" style={{ background: badge.bg, color: badge.fg }}>
                                  {badge.label}
                                </span>
                              </div>
                              <div className="font-mono-code truncate text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                                {srv.url || `${srv.command} ${(srv.args || []).join(' ')}`}
                              </div>
                            </div>
                          </button>

                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={checking}
                              onClick={() => void handleCheckMcp(srv.id)}
                              className="hs-btn-ghost flex items-center gap-1 !h-7 !px-2.5 text-[11.5px]"
                            >
                              {checking ? <Loader2 size={12} className="animate-spin" /> : <Activity size={12} />}
                              <span>{t('检查', 'Check')}</span>
                            </button>
                            {(srv.envKeys.length > 0 || (srv.missingEnvKeys?.length ?? 0) > 0) && (
                              <button
                                type="button"
                                onClick={() => {
                                  const d: Record<string, string> = {}
                                  for (const k of [...new Set([...srv.envKeys, ...(srv.missingEnvKeys || [])])]) d[k] = ''
                                  setSecretDrafts(d)
                                  setSecretModalServer(srv)
                                }}
                                className="hs-btn-ghost flex items-center gap-1 !h-7 !px-2.5 text-[11.5px]"
                              >
                                <KeyRound size={12} />
                                <span>{t('密钥', 'Secrets')}</span>
                              </button>
                            )}
                            <button
                              type="button"
                              role="switch"
                              aria-checked={srv.enabled}
                              onClick={() => void handleUpdateMcp(srv.id, { enabled: !srv.enabled })}
                              className="hs-switch"
                            >
                              <span className="hs-switch-knob" />
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleRemoveMcp(srv.id, srv.name)}
                              className="hs-icon-btn !h-7 !w-7 hover:text-[var(--danger)]"
                            >
                              <Trash2 size={13} />
                            </button>
                          </div>
                        </div>

                        {expanded && (
                          <div className="space-y-3 border-t px-4 py-3 text-[12px]" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-canvas)' }}>
                            {/* Per-Agent Scope */}
                            {installedAgents.length > 0 && (
                              <div>
                                <div className="mb-1.5 text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                                  {t('生效智能体（留空则所有智能体共用）', 'Target Agents (empty = all agents)')}
                                </div>
                                <div className="flex flex-wrap gap-1.5">
                                  {installedAgents.map((ag) => {
                                    const list = srv.agents || []
                                    const active = list.length === 0 || list.includes(ag.id)
                                    return (
                                      <button
                                        key={ag.id}
                                        type="button"
                                        onClick={() => {
                                          const current = srv.agents ? [...srv.agents] : installedAgents.map((a) => a.id)
                                          const next = current.includes(ag.id)
                                            ? current.filter((x) => x !== ag.id)
                                            : [...current, ag.id]
                                          void handleUpdateMcp(srv.id, {
                                            agents: next.length === installedAgents.length || next.length === 0 ? null : next,
                                          })
                                        }}
                                        className="flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11.5px]"
                                        style={{
                                          borderColor: active ? 'var(--accent)' : 'var(--border-subtle)',
                                          background: active ? 'var(--accent-soft)' : 'var(--bg-surface)',
                                          color: active ? 'var(--accent)' : 'var(--text-tertiary)',
                                        }}
                                      >
                                        <AgentMark agentId={ag.id} size={12} />
                                        <span>{ag.name}</span>
                                      </button>
                                    )
                                  })}
                                </div>
                              </div>
                            )}

                            {/* Per-Project Scope */}
                            {effectiveProjects.length > 0 && (
                              <div>
                                <div className="mb-1.5 text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                                  {t('生效项目范围（留空则全局生效）', 'Target Projects (empty = all projects)')}
                                </div>
                                <div className="flex flex-wrap gap-1.5">
                                  {effectiveProjects.map((pr) => {
                                    const list = srv.projects || []
                                    const selected = list.includes(pr.id)
                                    return (
                                      <button
                                        key={pr.id}
                                        type="button"
                                        onClick={() => {
                                          const next = selected ? list.filter((x) => x !== pr.id) : [...list, pr.id]
                                          void handleUpdateMcp(srv.id, { projects: next.length > 0 ? next : null })
                                        }}
                                        className="rounded-full border px-2.5 py-1 text-[11.5px]"
                                        style={{
                                          borderColor: selected ? 'var(--accent)' : 'var(--border-subtle)',
                                          background: selected ? 'var(--accent-soft)' : 'var(--bg-surface)',
                                          color: selected ? 'var(--accent)' : 'var(--text-secondary)',
                                        }}
                                      >
                                        {pr.name}
                                      </button>
                                    )
                                  })}
                                </div>
                              </div>
                            )}

                            {/* Discovered Tools */}
                            {tools.length > 0 && (
                              <div>
                                <div className="mb-1.5 flex items-center gap-1.5 text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                                  <Wrench size={12} />
                                  <span>{t(`已发现工具 (${tools.length})`, `Discovered Tools (${tools.length})`)}</span>
                                </div>
                                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                                  {tools.map((tl) => {
                                    const on = !disabledTools.has(tl.name)
                                    return (
                                      <label
                                        key={tl.name}
                                        className="flex cursor-pointer items-center justify-between gap-2 rounded-[8px] border px-2.5 py-1.5"
                                        style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}
                                      >
                                        <span className="font-mono-code truncate text-[11.5px]" style={{ color: on ? 'var(--text-primary)' : 'var(--text-tertiary)' }}>
                                          {tl.name}
                                        </span>
                                        <input
                                          type="checkbox"
                                          checked={on}
                                          onChange={() => {
                                            const next = new Set(disabledTools)
                                            if (on) next.add(tl.name)
                                            else next.delete(tl.name)
                                            void handleUpdateMcp(srv.id, { disabledTools: [...next] })
                                          }}
                                        />
                                      </label>
                                    )
                                  })}
                                </div>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </section>

            {/* Discovered MCP Servers across Claude / Codex / Kimi / Antigravity / Gemini */}
            {discoveredMcps.length > 0 && (
              <section className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                      {t('来自各智能体的 MCP', 'MCPs from your agents')} ({discoveredMcps.length})
                    </h3>
                    <p className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                      {t(
                        '装在任何一个智能体里的 MCP 都会自动共用，同一个只运行一份。',
                        'An MCP installed in any agent is shared automatically, and each one runs only once.',
                      )}
                    </p>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {discoveredMcps.map((item) => (
                    <div
                      key={item.id}
                      className="flex items-start justify-between gap-3 rounded-[12px] border px-3.5 py-3"
                      style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
                    >
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <PlugZap size={13.5} style={{ color: item.imported ? 'var(--success)' : 'var(--accent)' }} />
                          <span className="truncate text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                            {item.name}
                          </span>
                          <span
                            className="rounded px-1.5 py-0.2 font-mono-code text-[10px] uppercase"
                            style={{ background: 'var(--bg-subtle)', color: 'var(--text-tertiary)' }}
                          >
                            {item.transport}
                          </span>
                          {item.isBuiltinHsocial && (
                            <span className="rounded-full px-2 py-0.2 text-[10px] font-medium" style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}>
                              {t('工作台内置', 'Built-in')}
                            </span>
                          )}
                        </div>
                        <div className="font-mono-code truncate text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                          {item.url || `${item.command} ${(item.args || []).join(' ')}`}
                        </div>
                        <div className="flex flex-wrap items-center gap-1">
                          {item.sources.map((src) => (
                            <span
                              key={`${src.agentId}:${src.configPath}`}
                              title={src.configPath}
                              className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px]"
                              style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)', color: 'var(--text-secondary)' }}
                            >
                              <AgentMark agentId={src.agentId} size={11} />
                              <span>{src.agentName}</span>
                            </span>
                          ))}
                          {item.envKeys.length > 0 && (
                            <span className="text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>
                              · {item.envKeys.length} env
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="shrink-0">
                        {item.isBuiltinHsocial ? (
                          <span className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-[11px] font-medium" style={{ background: 'var(--success-tint)', color: 'var(--success)' }}>
                            <Check size={11} />
                            <span>{t('已挂载', 'Active')}</span>
                          </span>
                        ) : item.imported ? (
                          <span className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-[11px] font-medium" style={{ background: 'var(--success-tint)', color: 'var(--success)' }}>
                            <Check size={11} />
                            <span>{t('已共用', 'Shared')}</span>
                          </span>
                        ) : (
                          <button
                            type="button"
                            disabled={importingMcps}
                            onClick={() => void handleImportDiscoveredMcps([item.name])}
                            className="hs-btn-surface h-7 px-2.5 text-[11.5px]"
                          >
                            {t('重新共用', 'Share again')}
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* Installed Marketplace Plugins */}
            {hasInstalledPlatforms && (
              <section className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <h3 className="text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                    {t('已安装插件', 'Installed Plugins')}
                  </h3>
                  <div className="flex flex-wrap items-center gap-2">
                    <label
                      className="inline-flex cursor-pointer items-center gap-1.5 rounded-[7px] border px-2 py-1 text-[11.5px]"
                      style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)', color: 'var(--text-secondary)' }}
                      title={t('启动时后台自动更新已启用的官方插件（失败自动回滚旧版）', 'Automatically update enabled plugins on startup with automatic rollback on failure')}
                    >
                      <span>{t('自动更新', 'Auto-update')}</span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={autoUpdateEnabled}
                        disabled={savingAutoUpdate}
                        onClick={() => void handleToggleAutoUpdatePlugins()}
                        className="hs-switch"
                      >
                        <span className="hs-switch-knob" />
                      </button>
                    </label>
                    {updatablePlugins.length > 0 && (
                      <button
                        type="button"
                        disabled={updatingAllPlugins}
                        onClick={() => void handleUpdateAllPlugins()}
                        className="hs-btn-primary flex items-center gap-1.5 !h-7 !px-2.5 text-[12px]"
                      >
                        {updatingAllPlugins ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
                        <span>{t(`全部更新 (${updatablePlugins.length})`, `Update All (${updatablePlugins.length})`)}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => onOpenAccounts?.(null)}
                      className="hs-btn-ghost flex items-center gap-1.5 !h-7 !px-2.5 text-[12px]"
                    >
                      <ShieldCheck size={13} style={{ color: 'var(--accent)' }} />
                      <span>{t('账号连接', 'Connected Accounts')}</span>
                    </button>
                  </div>
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {installedExternalPlugins.map(renderPlatformCard)}
                  {builtinPlatforms.map(renderPlatformCard)}
                </div>
              </section>
            )}

            {/* Core Workbench Connectors */}
            {corePlugins.length > 0 && (
              <section className="space-y-2.5">
                <h3 className="text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                  {t('工作台基础能力', 'Core Workbench Extensions')}
                </h3>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  {corePlugins.map((cp) => (
                    <div
                      key={cp.id}
                      className="flex flex-col justify-between rounded-[12px] border p-3.5"
                      style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
                    >
                      <div>
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5 text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                            <BadgeCheck size={14} style={{ color: 'var(--accent)' }} />
                            <span>{isEn ? cp.enName : cp.name}</span>
                          </div>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={cp.enabled}
                            disabled={busyId === `core:${cp.id}`}
                            onClick={() => void handleToggleCorePlugin(cp)}
                            className="hs-switch"
                          >
                            <span className="hs-switch-knob" />
                          </button>
                        </div>
                        <p className="mt-2 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                          {isEn ? cp.enDescription : cp.description}
                        </p>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>
        )}
      </div>

      {/* Add Modal: Manual MCP OR Local .tgz Developer Install */}
      {showAddModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" onClick={() => setShowAddModal(false)}>
          <div
            className="w-full max-w-[540px] overflow-hidden rounded-[14px] border shadow-2xl"
            style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b px-5 py-3.5" style={{ borderColor: 'var(--border-subtle)' }}>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setAddModalTab('mcp')}
                  className="rounded-[7px] px-2.5 py-1 text-[12.5px] font-semibold"
                  style={{
                    background: addModalTab === 'mcp' ? 'var(--bg-selected)' : 'transparent',
                    color: addModalTab === 'mcp' ? 'var(--text-primary)' : 'var(--text-secondary)',
                  }}
                >
                  {t('添加 MCP 服务器', 'Add MCP Server')}
                </button>
                <button
                  type="button"
                  onClick={() => setAddModalTab('plugin')}
                  className="rounded-[7px] px-2.5 py-1 text-[12.5px] font-semibold"
                  style={{
                    background: addModalTab === 'plugin' ? 'var(--bg-selected)' : 'transparent',
                    color: addModalTab === 'plugin' ? 'var(--text-primary)' : 'var(--text-secondary)',
                  }}
                >
                  {t('安装本地 .tgz 插件', 'Install Local .tgz')}
                </button>
              </div>
              <button type="button" onClick={() => setShowAddModal(false)} className="hs-icon-btn !h-7 !w-7">
                <X size={14} />
              </button>
            </div>

            {addModalTab === 'mcp' ? (
              <div className="space-y-3 p-5 text-[12.5px]">
                <div>
                  <label className="mb-1 block font-medium" style={{ color: 'var(--text-secondary)' }}>
                    {t('智能配置输入（支持 URL、npx 命令、claude/codex mcp add 或 JSON）', 'Config (URL, npx command, claude/codex mcp add, or JSON)')}
                  </label>
                  <textarea
                    rows={4}
                    value={mcpConfigInput}
                    onChange={(e) => setMcpConfigInput(e.target.value)}
                    placeholder="npx -y @modelcontextprotocol/server-memory"
                    className="font-mono-code w-full rounded-[9px] border p-2.5 text-[12px] outline-none"
                    style={{ background: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
                  />
                </div>
                <div className="grid grid-cols-2 gap-2.5">
                  <input
                    value={mcpNameOverride}
                    onChange={(e) => setMcpNameOverride(e.target.value)}
                    placeholder={t('名称（可选，自动推导）', 'Name (optional)')}
                    className="h-8.5 rounded-[8px] border px-2.5 text-[12.5px] outline-none"
                    style={{ background: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
                  />
                  <input
                    value={mcpDescInput}
                    onChange={(e) => setMcpDescInput(e.target.value)}
                    placeholder={t('简短说明（可选）', 'Description (optional)')}
                    className="h-8.5 rounded-[8px] border px-2.5 text-[12.5px] outline-none"
                    style={{ background: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
                  />
                </div>
                <div>
                  <label className="mb-1 block font-medium" style={{ color: 'var(--text-secondary)' }}>
                    {t('环境变量（每行 KEY=VALUE，仅存本机 0600 文件）', 'Env vars (KEY=VALUE per line, local mode 0600)')}
                  </label>
                  <textarea
                    rows={2}
                    value={mcpEnvInput}
                    onChange={(e) => setMcpEnvInput(e.target.value)}
                    placeholder="API_TOKEN=${MY_TOKEN}"
                    className="font-mono-code w-full rounded-[9px] border p-2 text-[11.5px] outline-none"
                    style={{ background: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
                  />
                </div>
                <div className="flex justify-end gap-2 pt-2">
                  <button type="button" onClick={() => setShowAddModal(false)} className="hs-btn-ghost !h-8 !px-3 text-[12.5px]">
                    {t('取消', 'Cancel')}
                  </button>
                  <button
                    type="button"
                    disabled={savingMcp || !mcpConfigInput.trim()}
                    onClick={() => void handleAddManualMcp()}
                    className="hs-btn-primary flex items-center gap-1.5 !h-8 !px-3.5 text-[12.5px]"
                  >
                    {savingMcp && <Loader2 size={13} className="animate-spin" />}
                    <span>{t('添加', 'Add')}</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-3.5 p-5 text-[12.5px]">
                <p style={{ color: 'var(--text-secondary)' }}>
                  {t(
                    '面向插件开发者：可直接选择本机打包好的 .tgz 插件包或输入直链 URL 进行安装与热加载。',
                    'For plugin developers: select a local .tgz archive or enter a direct URL to install and hot-load.',
                  )}
                </p>
                <div className="flex gap-2">
                  <input
                    value={pluginUrlOrPath}
                    onChange={(e) => setPluginUrlOrPath(e.target.value)}
                    placeholder={t('本机 .tgz 路径或 https://…', 'Local .tgz path or https://…')}
                    className="font-mono-code h-9 flex-1 rounded-[8px] border px-2.5 text-[12px] outline-none"
                    style={{ background: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
                  />
                  <button
                    type="button"
                    onClick={() => void handlePickLocalTgz()}
                    className="hs-btn-ghost flex items-center gap-1.5 !h-9 !px-3 text-[12px]"
                  >
                    <Upload size={13} />
                    <span>{t('选择文件', 'Browse')}</span>
                  </button>
                </div>
                <div className="flex justify-end gap-2 pt-2">
                  <button type="button" onClick={() => setShowAddModal(false)} className="hs-btn-ghost !h-8 !px-3 text-[12.5px]">
                    {t('取消', 'Cancel')}
                  </button>
                  <button
                    type="button"
                    disabled={installingPkg || !pluginUrlOrPath.trim()}
                    onClick={() => void handleInstallLocalOrUrlPkg()}
                    className="hs-btn-primary flex items-center gap-1.5 !h-8 !px-3.5 text-[12.5px]"
                  >
                    {installingPkg ? <Loader2 size={13} className="animate-spin" /> : <Link2 size={13} />}
                    <span>{t('立即安装', 'Install')}</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Secret Env Modal */}
      {secretModalServer && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" onClick={() => setSecretModalServer(null)}>
          <div
            className="w-full max-w-[460px] rounded-[14px] border p-5 shadow-2xl"
            style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-3 flex items-center justify-between">
              <h4 className="text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                {t(`配置本地密钥 · ${secretModalServer.name}`, `Local Secrets · ${secretModalServer.name}`)}
              </h4>
              <button type="button" onClick={() => setSecretModalServer(null)} className="hs-icon-btn !h-7 !w-7">
                <X size={14} />
              </button>
            </div>
            <div className="space-y-2.5">
              {Object.keys(secretDrafts).map((k) => (
                <div key={k}>
                  <label className="font-mono-code mb-1 block text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>{k}</label>
                  <input
                    type="password"
                    value={secretDrafts[k] || ''}
                    onChange={(e) => setSecretDrafts((prev) => ({ ...prev, [k]: e.target.value }))}
                    placeholder={t('输入密钥值或 ${ENV_VAR}', 'Enter secret or ${ENV_VAR}')}
                    className="font-mono-code h-8.5 w-full rounded-[8px] border px-2.5 text-[12px] outline-none"
                    style={{ background: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
                  />
                </div>
              ))}
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <button type="button" onClick={() => setSecretModalServer(null)} className="hs-btn-ghost !h-8 !px-3 text-[12.5px]">
                {t('取消', 'Cancel')}
              </button>
              <button
                type="button"
                disabled={savingSecrets}
                onClick={() => void handleSaveSecrets()}
                className="hs-btn-primary flex items-center gap-1.5 !h-8 !px-3.5 text-[12.5px]"
              >
                {savingSecrets && <Loader2 size={13} className="animate-spin" />}
                <span>{t('保存', 'Save')}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Skill Preview Modal */}
      {skillPreview && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" onClick={() => setSkillPreview(null)}>
          <div
            className="flex max-h-[80vh] w-full max-w-[680px] flex-col overflow-hidden rounded-[14px] border shadow-2xl"
            style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b px-5 py-3.5" style={{ borderColor: 'var(--border-subtle)' }}>
              <div>
                <h4 className="text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>{skillPreview.name}</h4>
                <p className="text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>{skillPreview.sourceLabel}</p>
              </div>
              <button type="button" onClick={() => setSkillPreview(null)} className="hs-icon-btn !h-7 !w-7">
                <X size={14} />
              </button>
            </div>
            <pre className="font-mono-code flex-1 overflow-auto whitespace-pre-wrap p-5 text-[12px] leading-relaxed" style={{ color: 'var(--text-primary)' }}>
              {skillPreview.content}
            </pre>
          </div>
        </div>
      )}
    </div>
  )
}
