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
  FolderGit2,
  Globe,
  KeyRound,
  Link2,
  Loader2,
  Package,
  PlugZap,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  Upload,
  Wrench,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { AgentMark } from '../components/AgentMark'
import { openExternalUrl, pickLocalPath, rpc, subscribeEvents } from '../lib/api'
import { useDesktopI18n } from '../lib/i18n'
import {
  classifyInstalledMcp,
  classifyMarketplaceItem,
  classifyMcpCatalogItem,
  detectLinkedProject,
  normalizeVendorAuthor,
} from '../lib/marketplace-origin'
import { mcpIdentity, uniqueCatalog } from '../lib/mcp-identity'
import { getPlatformVisual, type PlatformVisual } from '../lib/platform-meta'
import type {
  AcpAgentInfo,
  AuthOverviewResponse,
  CustomMcpPlugin,
  GoogleStatus,
  MarketplaceOrigin,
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
type SourceFilter = 'all' | MarketplaceOrigin
type CategoryFilter = 'all' | 'plugin' | 'mcp' | 'skill' | 'workflow'

interface EnrichedInstalledMcp {
  server: CustomMcpPlugin
  origin: MarketplaceOrigin
  matchedCatalog: McpCatalogItem | null
  linkedProject: Pick<WorkbenchProject, 'id' | 'name' | 'path'> | null
}

/** One sign-in covers them all; Gmail and the calendar are the ones people look for by name. */
const GOOGLE_CARDS = [
  { ids: ['gmail'], name: 'Gmail', enName: 'Gmail', glyph: 'M', bg: '#d93025', text: '读邮件、写回信，发送前问你。', enText: 'Reads mail and drafts replies. Asks before sending.' },
  { ids: ['calendar'], name: 'Google 日历', enName: 'Google Calendar', glyph: '日', bg: '#1a73e8', text: '看日程、约时间。', enText: 'Checks your schedule and books time.' },
  { ids: ['drive', 'docs', 'sheets', 'slides', 'tasks', 'people', 'chat'], name: 'Google 办公套件', enName: 'Google Workspace', glyph: 'G', bg: '#188038', text: '云端硬盘、文档、表格、幻灯片、待办、通讯录和 Chat。', enText: 'Drive, Docs, Sheets, Slides, Tasks, Contacts and Chat.' },
]

const BUILTIN_CORE_PLUGIN_IDS = new Set(['chrome-devtools', 'xcode', 'office-docs', 'github'])

const AGENT_LABELS: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  kimi: 'Kimi Code',
  antigravity: 'Antigravity',
  gemini: 'Gemini CLI',
  cursor: 'Cursor',
  opencode: 'OpenCode',
  qwen: 'Qwen Code',
}

function formatAgentLabel(id: string): string {
  return AGENT_LABELS[id] || id
}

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

function extractTemplateEnvKeys(spec?: { requiredEnvKeys?: string[]; env?: Record<string, string>; headers?: Record<string, string>; args?: string[] } | null): string[] {
  if (!spec) return []
  const keys = new Set<string>()
  for (const k of spec.requiredEnvKeys || []) {
    if (k && /^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) keys.add(k)
  }
  for (const k of Object.keys(spec.env || {})) {
    if (k && /^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) keys.add(k)
  }
  const scanStr = (s: unknown) => {
    if (typeof s !== 'string') return
    for (const m of s.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
      if (m[1]) keys.add(m[1])
    }
  }
  for (const v of Object.values(spec.headers || {})) scanStr(v)
  for (const a of spec.args || []) scanStr(a)
  return [...keys]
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
  if (full.includes('atlassian') || full.includes('jira')) return { bg: '#0052cc', fg: '#ffffff', glyph: 'AT' }
  if (full.includes('sentry')) return { bg: '#5b21b6', fg: '#ffffff', glyph: 'SE' }
  if (full.includes('stripe')) return { bg: '#635bff', fg: '#ffffff', glyph: 'S' }
  if (full.includes('vercel')) return { bg: '#09090b', fg: '#ffffff', glyph: '▲' }
  if (full.includes('figma')) return { bg: '#0f172a', fg: '#f472b6', glyph: 'FG' }
  if (full.includes('supabase')) return { bg: '#059669', fg: '#ffffff', glyph: 'SB' }
  if (full.includes('neon')) return { bg: '#00a86b', fg: '#ffffff', glyph: 'NE' }
  if (full.includes('postgres')) return { bg: '#336791', fg: '#ffffff', glyph: 'PG' }
  if (full.includes('gitlab')) return { bg: '#e24329', fg: '#ffffff', glyph: 'GL' }
  if (full.includes('tavily')) return { bg: '#0891b2', fg: '#ffffff', glyph: 'TV' }
  if (full.includes('firecrawl')) return { bg: '#ea580c', fg: '#ffffff', glyph: 'FC' }
  if (full.includes('exa')) return { bg: '#4338ca', fg: '#ffffff', glyph: 'EX' }
  if (full.includes('brave')) return { bg: '#fb542b', fg: '#ffffff', glyph: 'BR' }
  if (full.includes('slack')) return { bg: '#4a154b', fg: '#ffffff', glyph: 'SL' }
  if (full.includes('lark') || full.includes('feishu')) return { bg: '#2563eb', fg: '#ffffff', glyph: '飞' }
  if (full.includes('amap')) return { bg: '#0284c7', fg: '#ffffff', glyph: '高' }
  if (full.includes('chrome')) return { bg: '#2563eb', fg: '#ffffff', glyph: 'CR' }
  if (slug === 'github' || slug.includes('github')) return { bg: '#18181b', fg: '#ffffff', glyph: 'GH' }
  const clean = slug.replace(/[^a-z0-9]/g, '').slice(0, 2).toUpperCase()
  return { bg: '#3f3f46', fg: '#ffffff', glyph: clean || 'MC' }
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

function OriginSectionHeader({
  origin,
  title,
  subtitle,
  count,
  right,
}: {
  origin: MarketplaceOrigin
  title: string
  subtitle: string
  count: number
  right?: React.ReactNode
}) {
  const palette =
    origin === 'hsocial'
      ? { bg: 'var(--fox-soft)', fg: 'var(--fox)', icon: <BadgeCheck size={15} /> }
      : origin === 'vendor'
        ? { bg: 'var(--accent-soft)', fg: 'var(--accent)', icon: <Globe size={15} /> }
        : { bg: 'var(--success-soft)', fg: 'var(--success)', icon: <FolderGit2 size={15} /> }

  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex min-w-0 items-center gap-2.5">
        <div
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px]"
          style={{ background: palette.bg, color: palette.fg }}
        >
          {palette.icon}
        </div>
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h3 className="text-[14.5px] font-semibold tracking-tight" style={{ color: 'var(--text-primary)' }}>
              {title}
            </h3>
            <span
              className="tabular rounded-full px-2 py-0.2 text-[11px] font-medium"
              style={{ background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}
            >
              {count}
            </span>
          </div>
          <p className="truncate text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
            {subtitle}
          </p>
        </div>
      </div>
      {right ? <div className="flex flex-wrap items-center gap-2">{right}</div> : null}
    </div>
  )
}

function SubBlockLabel({ icon, label, count }: { icon: React.ReactNode; label: string; count: number }) {
  return (
    <div className="flex items-center gap-1.5 text-[12px] font-medium" style={{ color: 'var(--text-secondary)' }}>
      <span style={{ color: 'var(--text-tertiary)' }}>{icon}</span>
      <span>{label}</span>
      <span className="tabular text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
        {count}
      </span>
    </div>
  )
}

export function MarketplaceView({ agents = [], projects = [], onOpenAccounts, onToast }: MarketplaceViewProps) {
  const { t, isEn, lang } = useDesktopI18n()
  const [viewTab, setViewTab] = useState<ViewTab>('discover')
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all')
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

  // Secret env modal (for existing installed server OR adding a catalog MCP that requires API keys)
  const [secretModalServer, setSecretModalServer] = useState<CustomMcpPlugin | null>(null)
  const [pendingCatalogMcp, setPendingCatalogMcp] = useState<McpCatalogItem | null>(null)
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

  const effectiveProjects = useMemo(
    () => (projects.length > 0 ? projects : snap.projects),
    [projects, snap.projects],
  )
  const installedAgents = useMemo(() => agents.filter((a) => a.installed), [agents])
  const corePlugins: WorkbenchPlugin[] = useMemo(
    () => snap.plugins.filter((p) => BUILTIN_CORE_PLUGIN_IDS.has(p.id)),
    [snap.plugins],
  )

  const [updatingAllPlugins, setUpdatingAllPlugins] = useState(false)
  const [savingAutoUpdate, setSavingAutoUpdate] = useState(false)
  const autoUpdateEnabled = market.autoUpdatePlugins !== false

  // Merge remote Marketplace MCP items with local fallback MCP catalog (deduped by id/identity)
  const mergedMcpCatalog = useMemo<McpCatalogItem[]>(() => {
    const installedCatalogIds = new Set(snap.customPlugins.map((c) => c.catalogId).filter(Boolean))
    const byId = new Map<string, McpCatalogItem>()
    for (const item of market.catalog || []) {
      if (item.kind !== 'mcp') continue
      const origin = classifyMcpCatalogItem({ origin: item.origin, author: item.author })
      byId.set(item.id, {
        id: item.id,
        name: item.name,
        enName: item.enName || item.name,
        origin,
        author: origin === 'hsocial' ? (item.author || 'hsocial 官方') : normalizeVendorAuthor(item.author),
        category: item.category || 'developer',
        featured: Boolean(item.featured),
        description: item.description,
        enDescription: item.enDescription || item.description,
        transport: item.mcpSpec?.transport || (item.mcpSpec?.url ? 'http' : 'stdio'),
        url: item.mcpSpec?.url,
        command: item.mcpSpec?.command || 'npx',
        args: Array.isArray(item.mcpSpec?.args) ? item.mcpSpec!.args! : [],
        requiredEnvKeys: extractTemplateEnvKeys(item.mcpSpec),
        installed: installedCatalogIds.has(item.id),
      })
    }
    for (const fallback of snap.mcpCatalog || []) {
      if (!byId.has(fallback.id)) {
        const origin = classifyMcpCatalogItem(fallback)
        byId.set(fallback.id, {
          ...fallback,
          origin,
          author: origin === 'hsocial' ? (fallback.author || 'hsocial 官方') : normalizeVendorAuthor(fallback.author),
        })
      }
    }
    return uniqueCatalog([...byId.values()], snap.customPlugins)
  }, [market.catalog, snap.customPlugins, snap.mcpCatalog])

  // Classify all platforms/plugins into the 3 tiers
  const platformsByOrigin = useMemo(() => {
    const hsocial: MarketplacePlatformItem[] = []
    const vendor: MarketplacePlatformItem[] = []
    const local: MarketplacePlatformItem[] = []
    for (const p of market.platforms || []) {
      const origin = classifyMarketplaceItem(p)
      const enriched = { ...p, origin }
      if (origin === 'hsocial') hsocial.push(enriched)
      else if (origin === 'vendor') vendor.push(enriched)
      else local.push(enriched)
    }
    return { hsocial, vendor, local }
  }, [market.platforms])

  const allInstalledPlugins = useMemo(
    () => (market.platforms || []).filter((p) => p.installed || p.builtin),
    [market.platforms],
  )
  const updatablePlugins = useMemo(
    () => (market.platforms || []).filter(isPluginUpdateAvailable),
    [market.platforms],
  )
  const hasHsocialInstalledPlatforms = useMemo(
    () => platformsByOrigin.hsocial.some((p) => p.installed || p.builtin),
    [platformsByOrigin.hsocial],
  )

  // Classify remote workflows & remote skills into hsocial vs vendor
  const remoteWorkflowsByOrigin = useMemo(() => {
    const hsocial: MarketplacePlatformItem[] = []
    const vendor: MarketplacePlatformItem[] = []
    for (const item of market.catalog || []) {
      if (item.kind !== 'workflow') continue
      const origin = classifyMarketplaceItem(item)
      if (origin === 'hsocial') hsocial.push({ ...item, origin })
      else vendor.push({ ...item, origin: 'vendor' })
    }
    return { hsocial, vendor }
  }, [market.catalog])

  const remoteSkillsByOrigin = useMemo(() => {
    const hsocial: MarketplacePlatformItem[] = []
    const vendor: MarketplacePlatformItem[] = []
    for (const item of market.catalog || []) {
      if (item.kind !== 'skill') continue
      const origin = classifyMarketplaceItem(item)
      if (origin === 'hsocial') hsocial.push({ ...item, origin })
      else vendor.push({ ...item, origin: 'vendor' })
    }
    return { hsocial, vendor }
  }, [market.catalog])

  // Classify MCP catalog items into hsocial vs vendor
  const mcpCatalogByOrigin = useMemo(() => {
    const hsocial: McpCatalogItem[] = []
    const vendor: McpCatalogItem[] = []
    for (const item of mergedMcpCatalog) {
      if (classifyMcpCatalogItem(item) === 'hsocial') hsocial.push(item)
      else vendor.push(item)
    }
    return { hsocial, vendor }
  }, [mergedMcpCatalog])

  // Classify installed MCPs into hsocial vs vendor vs local (with project detection!)
  const installedMcpsByOrigin = useMemo(() => {
    const hsocial: EnrichedInstalledMcp[] = []
    const vendor: EnrichedInstalledMcp[] = []
    const local: EnrichedInstalledMcp[] = []
    for (const server of snap.customPlugins || []) {
      const { origin, matchedCatalog } = classifyInstalledMcp(server, mergedMcpCatalog)
      const linkedProject = detectLinkedProject(server, effectiveProjects)
      const entry: EnrichedInstalledMcp = { server, origin, matchedCatalog, linkedProject }
      if (origin === 'hsocial') hsocial.push(entry)
      else if (origin === 'vendor') vendor.push(entry)
      else local.push(entry)
    }
    // Project-linked custom MCPs first, then remaining local MCPs alphabetically
    local.sort((a, b) => {
      const pa = a.linkedProject ? 0 : 1
      const pb = b.linkedProject ? 0 : 1
      if (pa !== pb) return pa - pb
      return a.server.name.localeCompare(b.server.name)
    })
    return { hsocial, vendor, local }
  }, [effectiveProjects, mergedMcpCatalog, snap.customPlugins])

  // Sort local/project skills: registered project skills FIRST, then workbench, then user
  const sortedLocalSkills = useMemo<WorkbenchSkillItem[]>(() => {
    const rank = (s: WorkbenchSkillItem) => (s.source === 'project' ? 0 : s.source === 'workbench' ? 1 : 2)
    return [...(snap.skills || [])].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
  }, [snap.skills])

  const discoveredMcps = snap.discoveredMcps || []
  const unimportedDiscoveredMcps = useMemo(
    () => discoveredMcps.filter((d) => !d.imported && !d.isBuiltinHsocial),
    [discoveredMcps],
  )
  const syncedDiscoveredMcps = useMemo(
    () => discoveredMcps.filter((d) => d.imported || d.isBuiltinHsocial),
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
    (google?.connected ? 1 : 0) +
    unimportedDiscoveredMcps.length +
    allInstalledPlugins.filter((p) => !p.builtin || p.enabled).length +
    corePlugins.length +
    sortedLocalSkills.length

  const q = query.trim().toLowerCase()
  const matchQuery = useCallback(
    (...parts: Array<string | null | undefined>) => {
      if (!q) return true
      return parts.some((s) => s && s.toLowerCase().includes(q))
    },
    [q],
  )

  const showKind = useCallback(
    (k: Exclude<CategoryFilter, 'all'>) => category === 'all' || category === k,
    [category],
  )

  // ==================== Filtered Discover Buckets ====================

  const discoverData = useMemo(() => {
    const filterPlatform = (list: MarketplacePlatformItem[]) =>
      showKind('plugin')
        ? list.filter((p) => matchQuery(p.id, p.name, p.enName, p.description, p.enDescription, p.author, p.enAuthor))
        : []
    const filterMcp = (list: McpCatalogItem[]) =>
      showKind('mcp')
        ? list.filter((c) => matchQuery(c.name, c.enName, c.description, c.enDescription, c.author, c.category))
        : []
    const filterWorkflow = (list: MarketplacePlatformItem[]) =>
      showKind('workflow')
        ? list.filter((w) => matchQuery(w.name, w.enName, w.description, w.enDescription, w.author))
        : []
    const filterRemoteSkill = (list: MarketplacePlatformItem[]) =>
      showKind('skill')
        ? list.filter((s) => matchQuery(s.name, s.enName, s.description, s.enDescription, s.author))
        : []

    const hsocialPlugins = filterPlatform(platformsByOrigin.hsocial)
    const hsocialMcps = filterMcp(mcpCatalogByOrigin.hsocial)
    const hsocialSkills = filterRemoteSkill(remoteSkillsByOrigin.hsocial)
    const hsocialWorkflows = filterWorkflow(remoteWorkflowsByOrigin.hsocial)

    const vendorGoogle = showKind('mcp')
      ? GOOGLE_CARDS.filter((c) => matchQuery('Google', c.name, c.enName, c.text, c.enText))
      : []
    const vendorPlugins = filterPlatform(platformsByOrigin.vendor)
    const vendorMcps = filterMcp(mcpCatalogByOrigin.vendor)
    const vendorSkills = filterRemoteSkill(remoteSkillsByOrigin.vendor)
    const vendorWorkflows = filterWorkflow(remoteWorkflowsByOrigin.vendor)

    const localPlugins = filterPlatform(platformsByOrigin.local)
    const localMcps = showKind('mcp')
      ? installedMcpsByOrigin.local.filter((e) =>
          matchQuery(e.server.name, e.server.description, e.server.url, e.server.command, e.linkedProject?.name, ...(e.server.sourceAgents || [])),
        )
      : []
    const localSkills = showKind('skill')
      ? sortedLocalSkills.filter((s) => matchQuery(s.name, s.slug, s.description, s.sourceLabel))
      : []

    return {
      hsocial: {
        plugins: hsocialPlugins,
        mcps: hsocialMcps,
        skills: hsocialSkills,
        workflows: hsocialWorkflows,
        count: hsocialPlugins.length + hsocialMcps.length + hsocialSkills.length + hsocialWorkflows.length,
      },
      vendor: {
        google: vendorGoogle,
        plugins: vendorPlugins,
        mcps: vendorMcps,
        skills: vendorSkills,
        workflows: vendorWorkflows,
        count: vendorGoogle.length + vendorPlugins.length + vendorMcps.length + vendorSkills.length + vendorWorkflows.length,
      },
      local: {
        plugins: localPlugins,
        mcps: localMcps,
        skills: localSkills,
        count: localPlugins.length + localMcps.length + localSkills.length,
      },
    }
  }, [
    installedMcpsByOrigin.local,
    matchQuery,
    mcpCatalogByOrigin.hsocial,
    mcpCatalogByOrigin.vendor,
    platformsByOrigin.hsocial,
    platformsByOrigin.local,
    platformsByOrigin.vendor,
    remoteSkillsByOrigin.hsocial,
    remoteSkillsByOrigin.vendor,
    remoteWorkflowsByOrigin.hsocial,
    remoteWorkflowsByOrigin.vendor,
    showKind,
    sortedLocalSkills,
  ])

  // ==================== Filtered Installed Buckets ====================

  const installedData = useMemo(() => {
    const filterInstalledPlugin = (list: MarketplacePlatformItem[]) =>
      showKind('plugin')
        ? list.filter((p) => (p.installed || p.builtin) && matchQuery(p.id, p.name, p.enName, p.description, p.enDescription, p.author))
        : []
    const filterInstalledMcp = (list: EnrichedInstalledMcp[]) =>
      showKind('mcp')
        ? list.filter((e) =>
            matchQuery(
              e.server.name,
              e.server.description,
              e.server.url,
              e.server.command,
              e.matchedCatalog?.author,
              e.linkedProject?.name,
              ...(e.server.sourceAgents || []),
            ),
          )
        : []

    const hsocialPlugins = filterInstalledPlugin(platformsByOrigin.hsocial)
    const hsocialMcps = filterInstalledMcp(installedMcpsByOrigin.hsocial)
    const hsocialCore = showKind('plugin')
      ? corePlugins.filter((cp) => matchQuery(cp.id, cp.name, cp.enName, cp.description, cp.enDescription))
      : []

    const vendorGoogleConnected =
      Boolean(google?.connected) && showKind('mcp') && matchQuery('Google', 'Gmail', google?.email, ...(google?.services || []).map((s) => s.name))
    const vendorPlugins = filterInstalledPlugin(platformsByOrigin.vendor)
    const vendorMcps = filterInstalledMcp(installedMcpsByOrigin.vendor)

    const localPlugins = filterInstalledPlugin(platformsByOrigin.local)
    const localMcps = filterInstalledMcp(installedMcpsByOrigin.local)
    const localUnimported = showKind('mcp')
      ? unimportedDiscoveredMcps.filter((d) => matchQuery(d.name, d.url, d.command, ...d.sources.map((s) => s.agentName)))
      : []
    const localSynced = showKind('mcp')
      ? syncedDiscoveredMcps.filter((d) => matchQuery(d.name, d.url, d.command, ...d.sources.map((s) => s.agentName)))
      : []
    const localSkills = showKind('skill')
      ? sortedLocalSkills.filter((s) => matchQuery(s.name, s.slug, s.description, s.sourceLabel))
      : []

    return {
      hsocial: {
        plugins: hsocialPlugins,
        mcps: hsocialMcps,
        core: hsocialCore,
        count: hsocialPlugins.length + hsocialMcps.length + hsocialCore.length,
      },
      vendor: {
        googleConnected: vendorGoogleConnected,
        plugins: vendorPlugins,
        mcps: vendorMcps,
        count: (vendorGoogleConnected ? 1 : 0) + vendorPlugins.length + vendorMcps.length,
      },
      local: {
        plugins: localPlugins,
        mcps: localMcps,
        unimported: localUnimported,
        synced: localSynced,
        skills: localSkills,
        count: localPlugins.length + localMcps.length + localUnimported.length + localSkills.length,
      },
    }
  }, [
    corePlugins,
    google,
    installedMcpsByOrigin.hsocial,
    installedMcpsByOrigin.local,
    installedMcpsByOrigin.vendor,
    matchQuery,
    platformsByOrigin.hsocial,
    platformsByOrigin.local,
    platformsByOrigin.vendor,
    showKind,
    sortedLocalSkills,
    syncedDiscoveredMcps,
    unimportedDiscoveredMcps,
  ])

  const activeOriginCounts = viewTab === 'discover'
    ? {
        all: discoverData.hsocial.count + discoverData.vendor.count + discoverData.local.count,
        hsocial: discoverData.hsocial.count,
        vendor: discoverData.vendor.count,
        local: discoverData.local.count,
      }
    : {
        all: installedData.hsocial.count + installedData.vendor.count + installedData.local.count,
        hsocial: installedData.hsocial.count,
        vendor: installedData.vendor.count,
        local: installedData.local.count,
      }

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
      setSourceFilter('local')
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

  const installedByCatalogKey = useMemo(() => {
    const byId = new Map<string, CustomMcpPlugin>()
    const byIdentity = new Map<string, CustomMcpPlugin>()
    for (const cp of snap.customPlugins || []) {
      if (cp.catalogId) byId.set(cp.catalogId, cp)
      const key = mcpIdentity({ url: cp.url || '', command: cp.command || '', args: cp.args || [] })
      if (!byIdentity.has(key) || (cp.sourceAgents?.length ?? 0) > 0) {
        byIdentity.set(key, cp)
      }
    }
    return { byId, byIdentity }
  }, [snap.customPlugins])

  const findInstalledForCatalogItem = useCallback(
    (item: McpCatalogItem): CustomMcpPlugin | null => {
      const direct = installedByCatalogKey.byId.get(item.id)
      if (direct) return direct
      const key = mcpIdentity({ url: item.url || '', command: item.command || '', args: item.args || [] })
      return installedByCatalogKey.byIdentity.get(key) || null
    },
    [installedByCatalogKey],
  )

  const handleInstallCatalogMcp = async (item: McpCatalogItem, envOverride?: Record<string, string>) => {
    // If this MCP needs API keys and we haven't collected them yet, open the key modal first!
    if (!envOverride && (item.requiredEnvKeys?.length ?? 0) > 0) {
      const drafts: Record<string, string> = {}
      for (const k of item.requiredEnvKeys) drafts[k] = ''
      setSecretDrafts(drafts)
      setSecretModalServer(null)
      setPendingCatalogMcp(item)
      return
    }
    setBusyId(`cat:${item.id}`)
    try {
      const res = await rpc<{ plugin: CustomMcpPlugin }>('mcp.add', {
        catalogId: item.id,
        ...(envOverride && Object.keys(envOverride).length > 0 ? { env: envOverride } : {}),
      })
      const added = res.plugin
      setPendingCatalogMcp(null)
      onToast(
        'success',
        t(`已添加 ${item.name}`, `Added ${item.enName}`),
        envOverride && Object.keys(envOverride).length > 0
          ? t('密钥已安全保存至本机（0600），所有助理和智能体均可使用', 'Keys saved locally (mode 0600) and shared with all agents')
          : t('所有助理和智能体都能用了', 'Every assistant and agent can use it'),
      )
      if (added && (added.missingEnvKeys?.length ?? 0) > 0 && !envOverride) {
        const drafts: Record<string, string> = {}
        for (const k of added.missingEnvKeys || []) drafts[k] = ''
        setSecretDrafts(drafts)
        setSecretModalServer(added)
      } else if (added) {
        setViewTab('installed')
        setSourceFilter(classifyMcpCatalogItem(item))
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
      setSourceFilter('local')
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
    const nonEmpty: Record<string, string> = {}
    for (const [k, v] of Object.entries(secretDrafts)) {
      if (v.trim()) nonEmpty[k] = v.trim()
    }
    if (pendingCatalogMcp) {
      setSavingSecrets(true)
      try {
        await handleInstallCatalogMcp(pendingCatalogMcp, nonEmpty)
      } finally {
        setSavingSecrets(false)
      }
      return
    }
    if (!secretModalServer) return
    setSavingSecrets(true)
    try {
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

  // ==================== Filter Definitions ====================

  const sourcePills: Array<{
    id: SourceFilter
    label: string
    dot?: string
    count: number
    activeBg?: string
    activeFg?: string
    activeBorder?: string
  }> = [
    {
      id: 'all',
      label: t('全部来源', 'All Sources'),
      count: activeOriginCounts.all,
    },
    {
      id: 'hsocial',
      label: t('hsocial 官方', 'hsocial Official'),
      dot: 'var(--fox)',
      count: activeOriginCounts.hsocial,
      activeBg: 'var(--fox-soft)',
      activeFg: 'var(--fox-ink)',
      activeBorder: 'var(--fox-border)',
    },
    {
      id: 'vendor',
      label: t('第三方官方', 'Official Vendors'),
      dot: 'var(--accent)',
      count: activeOriginCounts.vendor,
      activeBg: 'var(--accent-soft)',
      activeFg: 'var(--accent)',
      activeBorder: 'var(--accent-border)',
    },
    {
      id: 'local',
      label: t('项目与本地', 'Project & Local'),
      dot: 'var(--success)',
      count: activeOriginCounts.local,
      activeBg: 'var(--success-soft)',
      activeFg: 'var(--success)',
      activeBorder: 'rgb(21 128 61 / 24%)',
    },
  ]

  const categoryPills: Array<{ id: CategoryFilter; label: string }> = [
    { id: 'all', label: t('全部', 'All') },
    { id: 'plugin', label: t('插件', 'Plugins') },
    { id: 'mcp', label: t('MCP', 'MCP') },
    { id: 'skill', label: t('技能', 'Skills') },
    { id: 'workflow', label: t('工作流', 'Workflows') },
  ]

  // ==================== Shared Card Renderers ====================

  const renderHsocialPluginToolbar = () => {
    if (!hasHsocialInstalledPlatforms) return null
    return (
      <>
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
          <span>{t('一键同步浏览器账号', 'Sync from Chrome')}</span>
        </button>
        <button
          type="button"
          onClick={() => onOpenAccounts?.(null)}
          className="flex items-center gap-1 text-[12px] font-medium transition hover:underline"
          style={{ color: 'var(--text-secondary)' }}
        >
          <ShieldCheck size={13} style={{ color: 'var(--accent)' }} />
          <span>{t('管理平台账号', 'Accounts')}</span>
        </button>
      </>
    )
  }

  const renderPlatformCard = (item: MarketplacePlatformItem) => {
    const vis = getPlatformVisual(item.id, item.name, lang)
    const isBusy = busyId === `plat:${item.id}` || (updatingAllPlugins && isPluginUpdateAvailable(item))
    const isBinding = busyId === `bind:${item.id}`
    const hasUpdate = isPluginUpdateAvailable(item)
    const origin = item.origin || classifyMarketplaceItem(item)
    const acctGroup = authGroupMap.get(item.id)
    const acctCount = acctGroup?.accountCount ?? 0
    const primaryAcct = acctGroup?.accounts?.find((a) => a.current) || acctGroup?.accounts?.[0] || null
    const primaryLabel = primaryAcct?.user?.name || primaryAcct?.label || primaryAcct?.account || null
    const displayAuthor =
      origin === 'hsocial'
        ? t('hsocial 官方', 'hsocial Official')
        : origin === 'local'
          ? (isEn ? item.enAuthor || item.author || 'Local Plugin' : item.author || '本地插件')
          : normalizeVendorAuthor(isEn ? item.enAuthor || item.author : item.author)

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
                      {t('内置', 'Built-in')}
                    </span>
                  )}
                  {origin === 'local' && !item.builtin && (
                    <span className="shrink-0 rounded-full px-1.5 py-0.2 text-[10px] font-medium" style={{ background: 'var(--success-soft)', color: 'var(--success)' }}>
                      {t('本地', 'Local')}
                    </span>
                  )}
                </div>
                <div className="truncate text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                  {displayAuthor}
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
              <div className="truncate text-[11px]" style={{ color: 'var(--text-tertiary)' }}>Google · MCP</div>
            </div>
          </div>
          {added ? (
            <button
              type="button"
              onClick={() => {
                setViewTab('installed')
                setSourceFilter('vendor')
              }}
              className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
              style={{ background: 'var(--success-tint)', color: 'var(--success)' }}
            >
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
    const origin = classifyMcpCatalogItem(item)
    const authorLabel =
      origin === 'hsocial'
        ? t('hsocial 官方', 'hsocial Official')
        : normalizeVendorAuthor(item.author)
    const matchedInstalled = findInstalledForCatalogItem(item)
    const agentOwners = matchedInstalled?.sourceAgents || []
    const needsKeyNow = Boolean(matchedInstalled && (matchedInstalled.missingEnvKeys?.length ?? 0) > 0 && agentOwners.length === 0)
    const requiresKey = (item.requiredEnvKeys?.length ?? 0) > 0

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
                  {authorLabel} · MCP
                </div>
              </div>
            </div>

            {needsKeyNow && matchedInstalled ? (
              <button
                type="button"
                onClick={() => {
                  const d: Record<string, string> = {}
                  for (const k of [...new Set([...matchedInstalled.envKeys, ...(matchedInstalled.missingEnvKeys || []), ...(item.requiredEnvKeys || [])])]) {
                    d[k] = ''
                  }
                  setSecretDrafts(d)
                  setPendingCatalogMcp(null)
                  setSecretModalServer(matchedInstalled)
                }}
                className="inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium transition hover:opacity-85"
                style={{ background: 'var(--warning-tint)', color: 'var(--warning)' }}
              >
                <KeyRound size={11} />
                {t('填写 Key', 'Set Key')}
              </button>
            ) : item.installed ? (
              <button
                type="button"
                onClick={() => {
                  setViewTab('installed')
                  setSourceFilter(origin)
                  if (matchedInstalled) setExpandedServerId(matchedInstalled.id)
                }}
                title={
                  agentOwners.length > 0
                    ? t(
                        `已由 ${agentOwners.map(formatAgentLabel).join(' / ')} 安装，以该智能体配置为主`,
                        `Installed in ${agentOwners.map(formatAgentLabel).join(' / ')}; managed without overriding`,
                      )
                    : undefined
                }
                className="inline-flex max-w-[140px] shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                style={{ background: 'var(--success-tint)', color: 'var(--success)' }}
              >
                <Check size={11} className="shrink-0" />
                <span className="truncate">
                  {agentOwners.length > 1
                    ? t(`${agentOwners.length} 个智能体已装`, `${agentOwners.length} agents`)
                    : agentOwners.length === 1
                      ? t(`${formatAgentLabel(agentOwners[0])} 已装`, `In ${formatAgentLabel(agentOwners[0])}`)
                      : t('已添加', 'Added')}
                </span>
              </button>
            ) : (
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleInstallCatalogMcp(item)}
                className="hs-btn-ghost flex shrink-0 items-center gap-1 !h-7 !px-2.5 text-[11.5px]"
              >
                {isBusy ? <Loader2 size={12} className="animate-spin" /> : requiresKey ? <KeyRound size={11.5} /> : <Plus size={12} />}
                <span>{requiresKey ? t('填 Key 添加', 'Add w/ Key') : t('添加', 'Add')}</span>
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

  const renderLocalMcpDiscoverCard = (entry: EnrichedInstalledMcp) => {
    const { server, linkedProject } = entry
    const vis = mcpVisual(server.name || server.id)
    const badge = mcpCheckBadge(server, isEn)
    const sourceText = linkedProject
      ? t(`项目 · ${linkedProject.name}`, `Project · ${linkedProject.name}`)
      : (server.sourceAgents?.length ?? 0) > 0
        ? t(
            `来自 ${server.sourceAgents!.map(formatAgentLabel).slice(0, 2).join(' / ')}`,
            `From ${server.sourceAgents!.map(formatAgentLabel).slice(0, 2).join(' / ')}`,
          )
        : t('手动添加 · MCP', 'Custom · MCP')

    return (
      <div
        key={server.id}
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
                  {server.name}
                </div>
                <div className="truncate text-[11px]" style={{ color: linkedProject ? 'var(--success)' : 'var(--text-tertiary)' }}>
                  {sourceText}
                </div>
              </div>
            </div>

            <button
              type="button"
              role="switch"
              aria-checked={server.enabled}
              onClick={() => void handleUpdateMcp(server.id, { enabled: !server.enabled })}
              className="hs-switch shrink-0"
            >
              <span className="hs-switch-knob" />
            </button>
          </div>
          <p className="mt-2.5 line-clamp-2 font-mono-code text-[11.5px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
            {server.description || server.url || `${server.command} ${(server.args || []).join(' ')}`}
          </p>
        </div>

        <div className="mt-3 flex items-center justify-between gap-2 border-t pt-2.5" style={{ borderColor: 'var(--border-subtle)' }}>
          <span className="rounded-full px-2 py-0.5 text-[10.5px] font-medium" style={{ background: badge.bg, color: badge.fg }}>
            {badge.label}
          </span>
          <button
            type="button"
            onClick={() => {
              setViewTab('installed')
              setSourceFilter('local')
              setExpandedServerId(server.id)
            }}
            className="flex items-center gap-1 text-[11.5px] font-medium transition hover:underline"
            style={{ color: 'var(--text-secondary)' }}
          >
            <SlidersHorizontal size={11.5} />
            <span>{t('管理与检查', 'Configure')}</span>
          </button>
        </div>
      </div>
    )
  }

  const renderSkillCard = (sk: WorkbenchSkillItem) => {
    const isProjectSkill = sk.source === 'project'
    return (
      <div
        key={sk.id}
        className="flex flex-col justify-between rounded-[12px] border p-3.5 transition hover:border-[var(--border-strong)]"
        style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
      >
        <div>
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                  {sk.name}
                </span>
              </div>
              <div className="mt-0.5 flex items-center gap-1.5">
                {isProjectSkill ? (
                  <span
                    className="inline-flex max-w-full items-center gap-1 truncate rounded-full px-1.5 py-0.2 text-[10.5px] font-medium"
                    style={{ background: 'var(--success-soft)', color: 'var(--success)' }}
                  >
                    <FolderGit2 size={10} className="shrink-0" />
                    <span className="truncate">{t(`项目 · ${sk.sourceLabel}`, `Project · ${sk.sourceLabel}`)}</span>
                  </span>
                ) : (
                  <span className="truncate text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                    {t('本机技能', 'Local Skill')} · {sk.sourceLabel}
                  </span>
                )}
              </div>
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
    )
  }

  const renderInstalledMcpRow = (entry: EnrichedInstalledMcp) => {
    const { server: srv, origin, matchedCatalog, linkedProject } = entry
    const badge = mcpCheckBadge(srv, isEn)
    const expanded = expandedServerId === srv.id
    const checking = checkingId === srv.id
    const tools = srv.lastCheck?.tools || []
    const disabledTools = new Set(srv.disabledTools || [])

    const originChip =
      origin === 'hsocial'
        ? { label: t('hsocial 官方', 'hsocial Official'), bg: 'var(--fox-soft)', fg: 'var(--fox-ink)' }
        : origin === 'vendor'
          ? { label: normalizeVendorAuthor(matchedCatalog?.author), bg: 'var(--accent-soft)', fg: 'var(--accent)' }
          : linkedProject
            ? { label: t(`项目 · ${linkedProject.name}`, `Project · ${linkedProject.name}`), bg: 'var(--success-soft)', fg: 'var(--success)' }
            : (srv.sourceAgents?.length ?? 0) > 0
              ? {
                  label: t(
                    `来自 ${srv.sourceAgents!.map(formatAgentLabel).slice(0, 2).join(' / ')}`,
                    `From ${srv.sourceAgents!.map(formatAgentLabel).slice(0, 2).join(' / ')}`,
                  ),
                  bg: 'var(--bg-subtle)',
                  fg: 'var(--text-secondary)',
                }
              : { label: t('手动添加', 'Custom'), bg: 'var(--bg-subtle)', fg: 'var(--text-secondary)' }

    const agentOwners = srv.sourceAgents || []
    const editableEnvKeys = [...new Set([...(srv.envKeys || []), ...(srv.missingEnvKeys || []), ...(matchedCatalog?.requiredEnvKeys || [])])]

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
            <PlugZap size={15} style={{ color: origin === 'hsocial' ? 'var(--fox)' : origin === 'vendor' ? 'var(--accent)' : 'var(--success)' }} />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="truncate text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>{srv.name}</span>
                <span className="rounded-full px-2 py-0.2 text-[10.5px] font-medium" style={{ background: originChip.bg, color: originChip.fg }}>
                  {originChip.label}
                </span>
                {origin !== 'local' && agentOwners.length > 0 && (
                  <span
                    className="rounded-full px-2 py-0.2 text-[10.5px] font-medium"
                    style={{ background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}
                    title={t(
                      `已由 ${agentOwners.map(formatAgentLabel).join(' / ')} 原生安装：各自运行时以自身配置为主，其余智能体自动共享`,
                      `Installed in ${agentOwners.map(formatAgentLabel).join(' / ')}: each keeps its own config and shares with other agents`,
                    )}
                  >
                    {agentOwners.length <= 2
                      ? t(`以 ${agentOwners.map(formatAgentLabel).join(' / ')} 为主`, `Managed by ${agentOwners.map(formatAgentLabel).join(' / ')}`)
                      : t(`以 ${formatAgentLabel(agentOwners[0])} 等 ${agentOwners.length} 个为主`, `${agentOwners.length} native agents`)}
                  </span>
                )}
                <span className="rounded-full px-2 py-0.2 text-[10.5px] font-medium" style={{ background: badge.bg, color: badge.fg }}>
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
            {editableEnvKeys.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  const d: Record<string, string> = {}
                  for (const k of editableEnvKeys) d[k] = ''
                  setSecretDrafts(d)
                  setPendingCatalogMcp(null)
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
            {agentOwners.length > 0 && (
              <div
                className="rounded-[8px] border px-3 py-2 text-[11.5px]"
                style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)', color: 'var(--text-secondary)' }}
              >
                {t(
                  `已由 ${agentOwners.map(formatAgentLabel).join(' / ')} 原生安装：该智能体运行时直接以自身配置为主，hsocial 仅统一管理并自动共享给其他智能体。`,
                  `Natively installed in ${agentOwners.map(formatAgentLabel).join(' / ')}: kept as-is for that agent and automatically shared with your other agents.`,
                )}
              </div>
            )}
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
  }

  const showOrigin = (origin: MarketplaceOrigin) => sourceFilter === 'all' || sourceFilter === origin

  const discoverHasAny =
    (showOrigin('hsocial') ? discoverData.hsocial.count : 0) +
    (showOrigin('vendor') ? discoverData.vendor.count : 0) +
    (showOrigin('local') ? discoverData.local.count : 0) > 0

  const installedHasAny =
    (showOrigin('hsocial') ? installedData.hsocial.count : 0) +
    (showOrigin('vendor') ? installedData.vendor.count : 0) +
    (showOrigin('local') ? installedData.local.count + installedData.local.synced.length : 0) > 0

  const openAddModal = (tab: 'mcp' | 'plugin' = 'mcp') => {
    setAddModalTab(tab)
    setShowAddModal(true)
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
              onClick={() => openAddModal('mcp')}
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

        {/* Quiet offline fallback notice ONLY if unreachable */}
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

        {/* Unified Filter Bar: Primary 3-Tier Source Pills + Secondary Kind Segmented Control */}
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          {/* Primary: 3 Source Tiers (hsocial 官方 / 第三方官方 / 项目与本地) */}
          <div className="flex flex-wrap items-center gap-1.5">
            {sourcePills.map((pill) => {
              const active = sourceFilter === pill.id
              const bg = active
                ? pill.activeBg || 'var(--fill-ink)'
                : 'var(--bg-surface)'
              const fg = active
                ? pill.activeFg || 'var(--on-fill)'
                : 'var(--text-secondary)'
              const borderColor = active
                ? pill.activeBorder || 'transparent'
                : 'var(--border-subtle)'

              return (
                <button
                  key={pill.id}
                  type="button"
                  onClick={() => setSourceFilter(pill.id)}
                  className="inline-flex h-[30px] items-center gap-1.5 rounded-full border px-3 text-[12.5px] font-medium transition hover:border-[var(--border-strong)]"
                  style={{ background: bg, color: fg, borderColor }}
                >
                  {pill.dot && (
                    <span
                      className="h-1.5 w-1.5 shrink-0 rounded-full"
                      style={{ background: pill.dot }}
                    />
                  )}
                  <span>{pill.label}</span>
                  <span
                    className="tabular text-[11px] opacity-75"
                  >
                    {pill.count}
                  </span>
                </button>
              )
            })}
          </div>

          {/* Secondary: Kind Filter */}
          <div className="flex items-center rounded-[9px] p-0.5" style={{ background: 'var(--bg-subtle)' }}>
            {categoryPills.map((pill) => {
              const active = category === pill.id
              return (
                <button
                  key={pill.id}
                  type="button"
                  onClick={() => setCategory(pill.id)}
                  className="h-[26px] rounded-[7px] px-2.5 text-[12px] font-medium transition"
                  style={{
                    background: active ? 'var(--bg-surface)' : 'transparent',
                    color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                    boxShadow: active ? '0 1px 2px rgba(0,0,0,0.06)' : undefined,
                  }}
                >
                  {pill.label}
                </button>
              )
            })}
          </div>
        </div>

        {/* ==================== DISCOVER TAB ==================== */}
        {viewTab === 'discover' && (
          <div className="space-y-7">
            {/* 1. hsocial 官方（我们/官方市场发布） */}
            {showOrigin('hsocial') && (sourceFilter === 'hsocial' || discoverData.hsocial.count > 0) && (
              <section className="space-y-3.5">
                <OriginSectionHeader
                  origin="hsocial"
                  title={t('hsocial 官方', 'hsocial Official')}
                  subtitle={t('由 hsocial 官方发布与维护的平台插件与扩展', 'First-party platform plugins & extensions published by hsocial')}
                  count={discoverData.hsocial.count}
                  right={renderHsocialPluginToolbar()}
                />

                {discoverData.hsocial.count === 0 ? (
                  <div className="rounded-[12px] border p-5 text-center text-[12.5px]" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}>
                    {category === 'workflow'
                      ? t('hsocial 官方暂未发布该分类内容，发布后将在此自动出现。', 'No hsocial official workflows published yet.')
                      : t('当前筛选条件下暂无 hsocial 官方扩展。', 'No matching hsocial official items.')}
                  </div>
                ) : (
                  <div className="space-y-4">
                    {discoverData.hsocial.plugins.length > 0 && (
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                        {discoverData.hsocial.plugins.map(renderPlatformCard)}
                      </div>
                    )}
                    {discoverData.hsocial.mcps.length > 0 && (
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                        {discoverData.hsocial.mcps.map(renderMcpCard)}
                      </div>
                    )}
                    {discoverData.hsocial.skills.length > 0 && (
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                        {discoverData.hsocial.skills.map(renderPlatformCard)}
                      </div>
                    )}
                    {discoverData.hsocial.workflows.length > 0 && (
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                        {discoverData.hsocial.workflows.map(renderPlatformCard)}
                      </div>
                    )}
                  </div>
                )}
              </section>
            )}

            {/* 2. 第三方官方（各平台/服务商官方发布） */}
            {showOrigin('vendor') && (sourceFilter === 'vendor' || discoverData.vendor.count > 0) && (
              <section
                className={sourceFilter === 'all' && discoverData.hsocial.count > 0 ? 'space-y-3.5 border-t pt-6' : 'space-y-3.5'}
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <OriginSectionHeader
                  origin="vendor"
                  title={t('第三方官方', 'Official Vendors')}
                  subtitle={t('Google、GitHub、Cloudflare、Notion 等各平台官方发布', 'Official MCP servers & tools published by external vendors')}
                  count={discoverData.vendor.count}
                />

                {discoverData.vendor.count === 0 ? (
                  <div className="rounded-[12px] border p-5 text-center text-[12.5px]" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}>
                    {t('当前筛选条件下暂无第三方官方扩展。', 'No matching official vendor integrations.')}
                  </div>
                ) : (
                  <div className="space-y-4">
                    {(discoverData.vendor.google.length > 0 || discoverData.vendor.mcps.length > 0) && (
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                        {discoverData.vendor.google.map(renderGoogleCard)}
                        {discoverData.vendor.mcps.map(renderMcpCard)}
                      </div>
                    )}
                    {discoverData.vendor.plugins.length > 0 && (
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                        {discoverData.vendor.plugins.map(renderPlatformCard)}
                      </div>
                    )}
                    {discoverData.vendor.skills.length > 0 && (
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                        {discoverData.vendor.skills.map(renderPlatformCard)}
                      </div>
                    )}
                    {discoverData.vendor.workflows.length > 0 && (
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                        {discoverData.vendor.workflows.map(renderPlatformCard)}
                      </div>
                    )}
                  </div>
                )}
              </section>
            )}

            {/* 3. 项目与本地（自己的 / 我们项目的） */}
            {showOrigin('local') && (sourceFilter === 'local' || discoverData.local.count > 0) && (
              <section
                className={
                  sourceFilter === 'all' && (discoverData.hsocial.count > 0 || discoverData.vendor.count > 0)
                    ? 'space-y-4 border-t pt-6'
                    : 'space-y-4'
                }
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <OriginSectionHeader
                  origin="local"
                  title={t('项目与本地', 'Project & Local')}
                  subtitle={t('来自你注册的项目目录、本机技能库与手动添加的自定义扩展', 'Custom MCPs, local plugins, and skills from your projects and machine')}
                  count={discoverData.local.count}
                  right={
                    <button
                      type="button"
                      onClick={() => openAddModal(category === 'plugin' ? 'plugin' : 'mcp')}
                      className="hs-btn-ghost flex items-center gap-1 !h-7 !px-2.5 text-[12px]"
                    >
                      <Plus size={12.5} />
                      <span>{t('添加自定义', 'Add Custom')}</span>
                    </button>
                  }
                />

                {discoverData.local.count === 0 ? (
                  <div className="rounded-[12px] border p-5 text-center text-[12.5px]" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}>
                    {category === 'plugin'
                      ? t('暂未安装本地 .tgz 插件。可点击「添加自定义」安装本地开发的插件包。', 'No local .tgz plugins installed yet.')
                      : category === 'skill'
                        ? t('未检测到项目或本机技能（自动扫描项目 .agents/skills、~/.agents/skills、~/.claude/skills 与 ~/.gemini/config/skills）。', 'No project or local skills detected.')
                        : t('当前筛选条件下暂无项目或本地扩展，可点击「添加自定义」接入你的项目 MCP 或本地插件。', 'No matching project or local extensions.')}
                  </div>
                ) : (
                  <div className="space-y-5">
                    {discoverData.local.plugins.length > 0 && (
                      <div className="space-y-2.5">
                        {category === 'all' && (
                          <SubBlockLabel
                            icon={<Package size={13} />}
                            label={t('本地插件', 'Local Plugins')}
                            count={discoverData.local.plugins.length}
                          />
                        )}
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                          {discoverData.local.plugins.map(renderPlatformCard)}
                        </div>
                      </div>
                    )}

                    {discoverData.local.mcps.length > 0 && (
                      <div className="space-y-2.5">
                        {category === 'all' && (
                          <SubBlockLabel
                            icon={<PlugZap size={13} />}
                            label={t('项目与自定义 MCP', 'Project & Custom MCPs')}
                            count={discoverData.local.mcps.length}
                          />
                        )}
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                          {discoverData.local.mcps.map(renderLocalMcpDiscoverCard)}
                        </div>
                      </div>
                    )}

                    {discoverData.local.skills.length > 0 && (
                      <div className="space-y-2.5">
                        {category === 'all' && (
                          <SubBlockLabel
                            icon={<BookOpen size={13} />}
                            label={t('项目与本机技能', 'Project & Local Skills')}
                            count={discoverData.local.skills.length}
                          />
                        )}
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                          {discoverData.local.skills.map(renderSkillCard)}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </section>
            )}

            {!discoverHasAny && sourceFilter === 'all' && (
              <div className="rounded-[12px] border p-8 text-center text-[13px]" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}>
                {category === 'workflow'
                  ? t('官方市场暂未发布工作流模板，发布后将在此自动出现。', 'No published workflows yet.')
                  : t('没有找到匹配当前筛选条件的内容。', 'No items match your current filters.')}
              </div>
            )}
          </div>
        )}

        {/* ==================== INSTALLED TAB ==================== */}
        {viewTab === 'installed' && (
          <div className="space-y-7">
            {/* 1. hsocial 官方（已安装插件 + 官方 MCP + 工作台内置能力） */}
            {showOrigin('hsocial') && (sourceFilter === 'hsocial' || installedData.hsocial.count > 0) && (
              <section className="space-y-3.5">
                <OriginSectionHeader
                  origin="hsocial"
                  title={t('hsocial 官方', 'hsocial Official')}
                  subtitle={t('已安装的 hsocial 官方插件、扩展与工作台内置能力', 'Installed hsocial official plugins & built-in workbench capabilities')}
                  count={installedData.hsocial.count}
                  right={renderHsocialPluginToolbar()}
                />

                {installedData.hsocial.count === 0 ? (
                  <div className="rounded-[12px] border p-5 text-center text-[12.5px]" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}>
                    {t('暂无已安装的 hsocial 官方扩展。', 'No hsocial official extensions installed.')}
                  </div>
                ) : (
                  <div className="space-y-4">
                    {installedData.hsocial.plugins.length > 0 && (
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                        {installedData.hsocial.plugins.map(renderPlatformCard)}
                      </div>
                    )}

                    {installedData.hsocial.mcps.length > 0 && (
                      <div className="space-y-2">
                        {installedData.hsocial.mcps.map(renderInstalledMcpRow)}
                      </div>
                    )}

                    {installedData.hsocial.core.length > 0 && (
                      <div className="space-y-2.5">
                        <SubBlockLabel
                          icon={<BadgeCheck size={13} />}
                          label={t('工作台内置能力', 'Built-in Workbench Capabilities')}
                          count={installedData.hsocial.core.length}
                        />
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                          {installedData.hsocial.core.map((cp) => (
                            <div
                              key={cp.id}
                              className="flex flex-col justify-between rounded-[12px] border p-3.5"
                              style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
                            >
                              <div>
                                <div className="flex items-center justify-between gap-2">
                                  <div className="flex min-w-0 items-center gap-1.5 text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                                    <BadgeCheck size={14} className="shrink-0" style={{ color: 'var(--fox)' }} />
                                    <span className="truncate">{isEn ? cp.enName : cp.name}</span>
                                  </div>
                                  <button
                                    type="button"
                                    role="switch"
                                    aria-checked={cp.enabled}
                                    disabled={busyId === `core:${cp.id}`}
                                    onClick={() => void handleToggleCorePlugin(cp)}
                                    className="hs-switch shrink-0"
                                  >
                                    <span className="hs-switch-knob" />
                                  </button>
                                </div>
                                <p className="mt-2 line-clamp-2 text-[11.5px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                                  {isEn ? cp.enDescription : cp.description}
                                </p>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </section>
            )}

            {/* 2. 第三方官方（Google + GitHub / Cloudflare / Linear 等官方 MCP & 插件） */}
            {showOrigin('vendor') && (sourceFilter === 'vendor' || installedData.vendor.count > 0) && (
              <section
                className={sourceFilter === 'all' && installedData.hsocial.count > 0 ? 'space-y-3.5 border-t pt-6' : 'space-y-3.5'}
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <OriginSectionHeader
                  origin="vendor"
                  title={t('第三方官方', 'Official Vendors')}
                  subtitle={t('已接入的 Google、GitHub、Cloudflare 等各平台官方服务', 'Connected official integrations from external vendors')}
                  count={installedData.vendor.count}
                />

                {installedData.vendor.count === 0 ? (
                  <div className="rounded-[12px] border p-5 text-center text-[12.5px]" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}>
                    {t('暂未添加第三方官方服务，前往「发现」一键接入。', 'No official vendor integrations added yet.')}
                  </div>
                ) : (
                  <div className="space-y-3">
                    {installedData.vendor.googleConnected && google && (
                      <div
                        className="flex items-center justify-between gap-3 rounded-[12px] border px-4 py-3"
                        style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
                      >
                        <div className="flex min-w-0 items-center gap-3">
                          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[8px] text-[13px] font-bold text-white" style={{ background: '#1a73e8' }}>
                            G
                          </div>
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>Google</span>
                              <span className="rounded-full px-2 py-0.2 text-[10.5px] font-medium" style={{ background: 'var(--success-tint)', color: 'var(--success)' }}>
                                {t('已连接', 'Connected')}
                              </span>
                            </div>
                            <div className="truncate text-[12px]" style={{ color: 'var(--text-tertiary)' }}>
                              {[google.email, google.services.filter((service) => service.granted).map((service) => service.name).join('、')].filter(Boolean).join(' · ')}
                            </div>
                          </div>
                        </div>
                        <button type="button" disabled={busyId === 'google'} onClick={() => void handleGoogleSignOut()} className="hs-btn-surface h-7.5 shrink-0 px-3 text-[12px]">
                          {t('退出登录', 'Sign out')}
                        </button>
                      </div>
                    )}

                    {installedData.vendor.plugins.length > 0 && (
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                        {installedData.vendor.plugins.map(renderPlatformCard)}
                      </div>
                    )}

                    {installedData.vendor.mcps.length > 0 && (
                      <div className="space-y-2">
                        {installedData.vendor.mcps.map(renderInstalledMcpRow)}
                      </div>
                    )}
                  </div>
                )}
              </section>
            )}

            {/* 3. 项目与本地（自己的自定义 MCP + 本地 .tgz 插件 + 项目与本机技能 + 各智能体 MCP 同步） */}
            {showOrigin('local') && (sourceFilter === 'local' || installedData.local.count > 0 || installedData.local.synced.length > 0) && (
              <section
                className={
                  sourceFilter === 'all' && (installedData.hsocial.count > 0 || installedData.vendor.count > 0)
                    ? 'space-y-4 border-t pt-6'
                    : 'space-y-4'
                }
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <OriginSectionHeader
                  origin="local"
                  title={t('项目与本地', 'Project & Local')}
                  subtitle={t('当前项目与本机的自定义 MCP、技能和本地插件', 'Custom MCPs, local skills, and local plugins from your projects and machine')}
                  count={installedData.local.count}
                  right={
                    <button
                      type="button"
                      onClick={() => openAddModal(category === 'plugin' ? 'plugin' : 'mcp')}
                      className="hs-btn-ghost flex items-center gap-1 !h-7 !px-2.5 text-[12px]"
                    >
                      <Plus size={12.5} />
                      <span>{t('手动添加', 'Add Custom')}</span>
                    </button>
                  }
                />

                {installedData.local.count === 0 && installedData.local.synced.length === 0 ? (
                  <div className="rounded-[12px] border p-5 text-center text-[12.5px]" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}>
                    {t('暂无项目或本机自定义扩展，点击右上角「+ 添加」接入自己的 MCP 或本地 .tgz 插件。', 'No project or local custom extensions yet.')}
                  </div>
                ) : (
                  <div className="space-y-5">
                    {installedData.local.plugins.length > 0 && (
                      <div className="space-y-2.5">
                        {category === 'all' && (
                          <SubBlockLabel
                            icon={<Package size={13} />}
                            label={t('本地插件', 'Local Plugins')}
                            count={installedData.local.plugins.length}
                          />
                        )}
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                          {installedData.local.plugins.map(renderPlatformCard)}
                        </div>
                      </div>
                    )}

                    {installedData.local.mcps.length > 0 && (
                      <div className="space-y-2.5">
                        {category === 'all' && (
                          <SubBlockLabel
                            icon={<PlugZap size={13} />}
                            label={t('项目与自定义 MCP', 'Project & Custom MCPs')}
                            count={installedData.local.mcps.length}
                          />
                        )}
                        <div className="space-y-2">
                          {installedData.local.mcps.map(renderInstalledMcpRow)}
                        </div>
                      </div>
                    )}

                    {/* Unimported discovered MCPs: shown prominently so user can re-share with 1 click */}
                    {installedData.local.unimported.length > 0 && (
                      <div className="space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <SubBlockLabel
                            icon={<Blocks size={13} />}
                            label={t('未共用的智能体 MCP', 'Unshared Agent MCPs')}
                            count={installedData.local.unimported.length}
                          />
                          {installedData.local.unimported.length > 1 && (
                            <button
                              type="button"
                              disabled={importingMcps}
                              onClick={() => void handleImportDiscoveredMcps(installedData.local.unimported.map((d) => d.name))}
                              className="hs-btn-ghost !h-6.5 !px-2.5 text-[11.5px]"
                            >
                              {t('全部重新共用', 'Share all')}
                            </button>
                          )}
                        </div>
                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                          {installedData.local.unimported.map((item) => (
                            <div
                              key={item.id}
                              className="flex items-start justify-between gap-3 rounded-[12px] border px-3.5 py-3"
                              style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
                            >
                              <div className="min-w-0 flex-1 space-y-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <PlugZap size={13.5} style={{ color: 'var(--accent)' }} />
                                  <span className="truncate text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                                    {item.name}
                                  </span>
                                  <span className="rounded px-1.5 py-0.2 font-mono-code text-[10px] uppercase" style={{ background: 'var(--bg-subtle)', color: 'var(--text-tertiary)' }}>
                                    {item.transport}
                                  </span>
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
                                </div>
                              </div>
                              <button
                                type="button"
                                disabled={importingMcps}
                                onClick={() => void handleImportDiscoveredMcps([item.name])}
                                className="hs-btn-surface h-7 shrink-0 px-2.5 text-[11.5px]"
                              >
                                {t('重新共用', 'Share again')}
                              </button>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Already-synced discovered MCPs: collapsed cleanly to prevent duplicating the list above */}
                    {installedData.local.synced.length > 0 && (
                      <details
                        className="group rounded-[12px] border px-3.5 py-2.5"
                        style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
                      >
                        <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-[12px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                          <span className="flex items-center gap-1.5">
                            <ChevronRight size={13.5} className="transition group-open:rotate-90" style={{ color: 'var(--text-tertiary)' }} />
                            <span>
                              {t(
                                `已自动共用的各智能体 MCP 同步来源 (${installedData.local.synced.length})`,
                                `Auto-shared agent MCP sources (${installedData.local.synced.length})`,
                              )}
                            </span>
                          </span>
                          <span className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                            {t('同一个只运行一份', 'Each runs once')}
                          </span>
                        </summary>
                        <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
                          {installedData.local.synced.map((item) => (
                            <div
                              key={item.id}
                              className="flex items-start justify-between gap-3 rounded-[10px] border px-3 py-2.5"
                              style={{ background: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
                            >
                              <div className="min-w-0 flex-1 space-y-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="truncate text-[12.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                                    {item.name}
                                  </span>
                                  {item.isBuiltinHsocial && (
                                    <span className="rounded-full px-1.5 py-0.2 text-[10px] font-medium" style={{ background: 'var(--fox-soft)', color: 'var(--fox-ink)' }}>
                                      {t('工作台内置', 'Built-in')}
                                    </span>
                                  )}
                                </div>
                                <div className="flex flex-wrap items-center gap-1">
                                  {item.sources.map((src) => (
                                    <span
                                      key={`${src.agentId}:${src.configPath}`}
                                      title={src.configPath}
                                      className="inline-flex items-center gap-1 rounded-full border px-2 py-0.2 text-[10px]"
                                      style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)', color: 'var(--text-secondary)' }}
                                    >
                                      <AgentMark agentId={src.agentId} size={10} />
                                      <span>{src.agentName}</span>
                                    </span>
                                  ))}
                                </div>
                              </div>
                              <span
                                className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium"
                                style={{ background: 'var(--success-tint)', color: 'var(--success)' }}
                              >
                                <Check size={10.5} />
                                {item.isBuiltinHsocial ? t('已挂载', 'Active') : t('已共用', 'Shared')}
                              </span>
                            </div>
                          ))}
                        </div>
                      </details>
                    )}

                    {installedData.local.skills.length > 0 && (
                      <div className="space-y-2.5">
                        {category === 'all' && (
                          <SubBlockLabel
                            icon={<BookOpen size={13} />}
                            label={t('项目与本机技能', 'Project & Local Skills')}
                            count={installedData.local.skills.length}
                          />
                        )}
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                          {installedData.local.skills.map(renderSkillCard)}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </section>
            )}

            {!installedHasAny && sourceFilter === 'all' && (
              <div className="rounded-[12px] border p-8 text-center text-[13px]" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}>
                {t('当前筛选条件下暂无已安装项。', 'No installed items match your current filters.')}
              </div>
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

      {/* Secret Env Modal (supports both new catalog MCP add with Key & editing existing server keys) */}
      {(secretModalServer || pendingCatalogMcp) && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4"
          onClick={() => {
            setSecretModalServer(null)
            setPendingCatalogMcp(null)
          }}
        >
          <div
            className="w-full max-w-[460px] rounded-[14px] border p-5 shadow-2xl"
            style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-2 flex items-center justify-between">
              <h4 className="text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                {pendingCatalogMcp
                  ? t(
                      `配置密钥并添加 · ${isEn ? pendingCatalogMcp.enName : pendingCatalogMcp.name}`,
                      `Set Keys & Add · ${pendingCatalogMcp.enName}`,
                    )
                  : t(`配置本地密钥 · ${secretModalServer?.name || ''}`, `Local Secrets · ${secretModalServer?.name || ''}`)}
              </h4>
              <button
                type="button"
                onClick={() => {
                  setSecretModalServer(null)
                  setPendingCatalogMcp(null)
                }}
                className="hs-icon-btn !h-7 !w-7"
              >
                <X size={14} />
              </button>
            </div>
            <p className="mb-3.5 text-[12px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
              {t(
                '密钥仅保存于本机 0600 私有配置文件（支持 ${ENV_VAR} 引用），绝不上传或向界面回传明文。',
                'Keys are stored strictly on this machine (mode 0600, supports ${ENV_VAR}) and never uploaded.',
              )}
            </p>
            <div className="space-y-2.5">
              {Object.keys(secretDrafts).map((k) => {
                const isAlreadySaved = Boolean(secretModalServer && secretModalServer.envKeys.includes(k) && !(secretModalServer.missingEnvKeys || []).includes(k))
                return (
                  <div key={k}>
                    <div className="mb-1 flex items-center justify-between gap-2">
                      <label className="font-mono-code text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                        {k}
                      </label>
                      {isAlreadySaved && (
                        <span className="text-[10.5px]" style={{ color: 'var(--success)' }}>
                          {t('已保存（留空保持不变）', 'Saved (leave blank to keep)')}
                        </span>
                      )}
                    </div>
                    <input
                      type="password"
                      value={secretDrafts[k] || ''}
                      onChange={(e) => setSecretDrafts((prev) => ({ ...prev, [k]: e.target.value }))}
                      placeholder={
                        isAlreadySaved
                          ? t('输入新密钥以覆盖，或留空保持不变', 'Enter new value to replace, or leave blank')
                          : t('粘贴 API Key / Token 或 ${ENV_VAR}', 'Paste API key / token or ${ENV_VAR}')
                      }
                      className="font-mono-code h-8.5 w-full rounded-[8px] border px-2.5 text-[12px] outline-none"
                      style={{ background: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
                    />
                  </div>
                )
              })}
            </div>
            <div className="mt-4 flex items-center justify-between gap-2">
              {pendingCatalogMcp ? (
                <button
                  type="button"
                  disabled={savingSecrets}
                  onClick={() => void handleInstallCatalogMcp(pendingCatalogMcp, {})}
                  className="text-[12px] transition hover:underline"
                  style={{ color: 'var(--text-tertiary)' }}
                >
                  {t('先添加，稍后填', 'Add without key for now')}
                </button>
              ) : (
                <span />
              )}
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setSecretModalServer(null)
                    setPendingCatalogMcp(null)
                  }}
                  className="hs-btn-ghost !h-8 !px-3 text-[12.5px]"
                >
                  {t('取消', 'Cancel')}
                </button>
                <button
                  type="button"
                  disabled={savingSecrets}
                  onClick={() => void handleSaveSecrets()}
                  className="hs-btn-primary flex items-center gap-1.5 !h-8 !px-3.5 text-[12.5px]"
                >
                  {savingSecrets && <Loader2 size={13} className="animate-spin" />}
                  <span>{pendingCatalogMcp ? t('保存 Key 并添加', 'Save Key & Add') : t('保存 Key', 'Save Keys')}</span>
                </button>
              </div>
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
