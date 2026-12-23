import { getCurrentDesktopLang, type DesktopLang } from './i18n'

export interface PlatformVisual {
  short: string
  enShort?: string
  glyph: string
  category: 'social' | 'tech' | 'commerce' | 'utility'
  categoryLabel: string
  accent: string
  tint: string
  tileBg: string
  tileFg: string
  tagline: string
  enTagline?: string
}

const VISUALS: Record<string, PlatformVisual> = {
  tiktok: {
    short: 'TikTok',
    enShort: 'TikTok',
    glyph: 'TT',
    category: 'social',
    categoryLabel: '社媒与视频',
    accent: '#0d8a91',
    tint: 'rgb(13 138 145 / 12%)',
    tileBg: 'linear-gradient(145deg, #161823, #0f5f66)',
    tileFg: '#ffffff',
    tagline: '短视频搜索、作者主页、评论拉取、趋势流与直播室',
    enTagline: 'Short video search, creator profiles, comments, feeds & live rooms',
  },
  x: {
    short: 'X',
    enShort: 'X (Twitter)',
    glyph: 'X',
    category: 'social',
    categoryLabel: '社媒与视频',
    accent: 'var(--text-primary)',
    tint: 'var(--bg-subtle)',
    tileBg: 'linear-gradient(145deg, #27272c, #0f0f12)',
    tileFg: '#ffffff',
    tagline: '推文搜索、时间线流、用户资料、书签管理与互动操作',
    enTagline: 'Tweet search, timelines, user profiles, bookmarks & interactions',
  },
  youtube: {
    short: 'YouTube',
    enShort: 'YouTube',
    glyph: 'YT',
    category: 'social',
    categoryLabel: '社媒与视频',
    accent: '#cc2923',
    tint: 'rgb(204 41 35 / 12%)',
    tileBg: 'linear-gradient(145deg, #ff2e26, #c61a14)',
    tileFg: '#ffffff',
    tagline: '频道视频搜索、多语字幕导出、评论区采集与播放列表',
    enTagline: 'Channel & video search, multilingual transcripts, comments & playlists',
  },
  multi: {
    short: '多平台汇总',
    enShort: 'Multi-Platform',
    glyph: '汇',
    category: 'utility',
    categoryLabel: '聚合与监控',
    accent: 'var(--send)',
    tint: 'var(--fox-soft)',
    tileBg: 'linear-gradient(145deg, #fa6b2e, #e0460b)',
    tileFg: '#ffffff',
    tagline: '定时任务与跨平台规则打分聚合精选数据集',
    enTagline: 'Scheduled routines & cross-platform scored datasets',
  },
}

export const CATEGORY_GROUPS: Array<{
  id: 'social' | 'tech' | 'commerce' | 'utility'
  label: string
  enLabel: string
  color: string
}> = [
  { id: 'social', label: '社媒与视频', enLabel: 'Social & Video', color: '#2f6fe4' },
  { id: 'tech', label: '技术社区', enLabel: 'Tech & Dev', color: '#1f9d63' },
  { id: 'commerce', label: '电商与闲置', enLabel: 'Commerce', color: '#f2581b' },
  { id: 'utility', label: '出行与工具', enLabel: 'Tools & More', color: '#7c4dff' },
]

export function getPlatformVisual(id: string, fallbackName?: string, lang?: DesktopLang): PlatformVisual {
  const activeLang = lang ?? getCurrentDesktopLang()
  const base = VISUALS[id]
  if (base) {
    if (activeLang === 'en') {
      const catGroup = CATEGORY_GROUPS.find((g) => g.id === base.category)
      return {
        ...base,
        short: base.enShort || base.short,
        tagline: base.enTagline || base.tagline,
        categoryLabel: catGroup?.enLabel || base.categoryLabel,
      }
    }
    return base
  }
  return {
    short: fallbackName || id,
    glyph: (fallbackName || id).slice(0, 2).toUpperCase(),
    category: 'utility',
    categoryLabel: activeLang === 'en' ? 'Extension' : '扩展平台',
    accent: 'var(--text-secondary)',
    tint: 'var(--bg-subtle)',
    tileBg: 'linear-gradient(145deg, #52525b, #3f3f46)',
    tileFg: '#ffffff',
    tagline:
      activeLang === 'en'
        ? 'Additional platform'
        : '扩展平台',
  }
}

export function formatCount(n: number | null | undefined, lang?: DesktopLang): string {
  if (n == null || Number.isNaN(n)) return '—'
  const activeLang = lang ?? getCurrentDesktopLang()
  if (activeLang === 'en') {
    if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
    if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
    return String(n)
  }
  if (n >= 100000000) return `${(n / 100000000).toFixed(1)}亿`
  if (n >= 10000) return `${(n / 10000).toFixed(1)}万`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

export function formatRelativeTime(iso: string | null | undefined, lang?: DesktopLang): string {
  if (!iso) return ''
  const ts = Date.parse(iso)
  if (Number.isNaN(ts)) return iso
  const activeLang = lang ?? getCurrentDesktopLang()
  const diff = Date.now() - ts
  if (activeLang === 'en') {
    if (diff < 60_000) return 'just now'
    if (diff < 3600_000) return `${Math.floor(diff / 60_000)}m ago`
    if (diff < 86400_000) return `${Math.floor(diff / 3600_000)}h ago`
    if (diff < 86400_000 * 30) return `${Math.floor(diff / 86400_000)}d ago`
    return iso.slice(0, 10)
  }
  if (diff < 60_000) return '刚刚'
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86400_000) return `${Math.floor(diff / 3600_000)} 小时前`
  if (diff < 86400_000 * 30) return `${Math.floor(diff / 86400_000)} 天前`
  return iso.slice(0, 10)
}

const sensitiveKey = /cookie|token|pass(?:word|wd)?$|secret|authorization|api[-_]?key|private[-_]?key/i

export function displayValue(value: string, key = ''): string {
  if (sensitiveKey.test(key)) return '***'
  return value
    .replace(/(\/\/)[^/\s?#]+@/g, '$1***@')
    .replace(/((?:cookie|authorization)\s*[:=]\s*)[^\r\n]*/gi, '$1***')
    .replace(/([\w.-]*(?:token|password|passwd|secret|api[-_]?key|private[-_]?key)\s*[:=]\s*)[^&#\s]*/gi, '$1***')
}

export function displayJson(data: unknown): string {
  return JSON.stringify(data, (key, value) => {
    if (sensitiveKey.test(key)) return '***'
    return typeof value === 'string' ? displayValue(value) : value
  }, 2)
}
