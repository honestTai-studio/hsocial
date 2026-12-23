import { redact } from '../../dist/core/log.js'

export const DEFAULT_SCORING_RULE = {
  weights: {
    likes: 0.35,
    comments: 0.25,
    collects: 0.25,
    shares: 0.15,
  },
  keywordBoost: 15,
  recencyBoost: 10,
  minLikes: 0,
  minScore: 0,
  topN: 30,
  dedupe: true,
  customRulePrompt: '',
}

function num(v) {
  if (v == null || v === '') return 0
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0
  const s = String(v).trim().replace(/,/g, '')
  const m = /^(-?\d+(?:\.\d+)?)\s*([万wW亿kKmM千]?)\+?$/.exec(s)
  if (!m) {
    const parsed = Number(s)
    return Number.isFinite(parsed) ? parsed : 0
  }
  const base = Number(m[1])
  const unitMap = { 万: 1e4, w: 1e4, W: 1e4, 亿: 1e8, k: 1e3, K: 1e3, m: 1e6, M: 1e6, 千: 1e3 }
  const mult = m[2] ? unitMap[m[2]] || 1 : 1
  return Number.isFinite(base) ? Math.round(base * mult) : 0
}

function str(v) {
  if (v == null) return ''
  if (typeof v === 'string') return publicText(v)
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  return ''
}

const INTERNAL_LEAK_RE =
  /(?:\b[a-z]:[\\/]|\\\\|file:|(?:^|[\s(])\/[a-z0-9._-]+\/|\/(?:Users|home|usr|var|opt|tmp|etc)\/|node_modules|browser_(?:connect|capture_session|launch)|\b(?:CLI|ACP|MCP|hsocial)\b|hsocial_|mcp__|--[a-z0-9-]+|\bat\s+\S+\s*\(|stack:|stderr|spawn\s+)/i

export function publicText(value) {
  if (typeof value !== 'string') return ''
  const text = String(redact(value)).trim()
  if (INTERNAL_LEAK_RE.test(text) || /(?:bearer\s+|(?:cookie|token|password|secret|authorization)\s*[:=]|-----BEGIN .*PRIVATE KEY|:\/\/[^/\s]+@)/i.test(text)) return ''
  return text
}

const SAFE_CHINESE_BUSINESS_ERR_RE =
  /^[\u4e00-\u9fa5A-Za-z0-9\s，。！？：；（）()「」『』“”‘’·、/%+\-_:@.,]{2,180}$/

export function sanitizePublicBusinessError(rawMsg, fallback = '操作失败，请稍后重试') {
  const s = publicText(rawMsg)
  if (!s || s.includes('\n') || INTERNAL_LEAK_RE.test(s)) return fallback
  // Only allow clean, single-line Chinese business phrasing without CLI syntax or stack dumps
  if (!/[\u4e00-\u9fa5]/.test(s) || !SAFE_CHINESE_BUSINESS_ERR_RE.test(s)) return fallback
  return s.slice(0, 180)
}

export const SPOOL_COLLECTION_KEYS = [
  'items',
  'actions',
  'groups',
  'messages',
  'list',
  'records',
  'comments',
  'users',
  'friends',
  'conversations',
]

export function extractCollectionFromData(data) {
  if (Array.isArray(data)) return { key: null, items: data }
  if (data && typeof data === 'object') {
    for (const key of SPOOL_COLLECTION_KEYS) {
      if (Array.isArray(data[key])) return { key, items: data[key] }
    }
  }
  return null
}

function pickCleanAuthor(obj) {
  if (!obj || typeof obj !== 'object') return null
  const out = {}
  const id = str(obj.id || obj.uid || obj.user_id)
  const name = str(obj.name || obj.nickname)
  const handle = str(obj.handle || obj.screen_name)
  const url = str(obj.url)
  const avatar = str(obj.avatar)
  if (id) out.id = id
  if (name) out.name = name
  if (handle) out.handle = handle
  if (url) out.url = url
  if (avatar) out.avatar = avatar
  return Object.keys(out).length > 0 ? out : null
}

function pickCleanMedia(media) {
  if (!Array.isArray(media) || media.length === 0) return null
  const list = []
  for (const m of media.slice(0, 20)) {
    if (!m || typeof m !== 'object') continue
    const item = {}
    if (str(m.type)) item.type = str(m.type)
    if (str(m.url)) item.url = str(m.url)
    if (str(m.cover)) item.cover = str(m.cover)
    if (typeof m.duration === 'number' && Number.isFinite(m.duration)) item.duration = m.duration
    if (typeof m.width === 'number' && Number.isFinite(m.width)) item.width = m.width
    if (typeof m.height === 'number' && Number.isFinite(m.height)) item.height = m.height
    if (Object.keys(item).length > 0) list.push(item)
  }
  return list.length > 0 ? list : null
}

function pickCleanPrice(price) {
  if (price == null || price === '') return null
  if (typeof price === 'number' && Number.isFinite(price)) return price
  if (typeof price === 'string') return str(price).slice(0, 64)
  if (typeof price === 'object' && !Array.isArray(price)) {
    const amount = num(price.amount)
    const currency = str(price.currency)
    return currency ? { amount, currency } : amount
  }
  return null
}

const SEAT_NAMES = new Set([
  '商务座', '特等座', '一等座', '优选一等座', '二等座', '高级软卧', '软卧', '动卧',
  '一等卧', '二等卧', '硬卧', '软座', '硬座', '无座', '其他',
])

function pickCleanSeats(seats) {
  if (!seats || typeof seats !== 'object' || Array.isArray(seats)) return null
  const out = {}
  const isPrimitive = (x) => (typeof x === 'string' && publicText(x) === x) || (typeof x === 'number' && Number.isFinite(x)) || typeof x === 'boolean'
  for (const [k, v] of Object.entries(seats)) {
    if (!SEAT_NAMES.has(k)) continue
    if (isPrimitive(v)) {
      out[k] = typeof v === 'string' ? v.slice(0, 40) : v
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      const mini = {}
      if (isPrimitive(v.count)) mini.count = v.count
      if (isPrimitive(v.price)) mini.price = v.price
      if (isPrimitive(v.status)) mini.status = typeof v.status === 'string' ? v.status.slice(0, 32) : v.status
      if (Object.keys(mini).length > 0) out[k] = mini
    }
  }
  return Object.keys(out).length > 0 ? out : null
}

const PUBLIC_SCALAR_BUSINESS_FIELDS = [
  'status',
  'category',
  'summary',
  'word',
  'keyword',
  'rank',
  'hot',
  'heat',
  'name',
  'nickname',
  'bio',
  'description',
  'remark',
  'message',
  'city',
  'venue',
  'avatar',
  'member_count',
  'item_id',
  'conversation_id',
  'group_id',
  'user_id',
  'uin',
  'qq',
  'role',
  'card',
  'email',
  'peer_type',
  'unread_count',
  'last_message',
  'updated_at',
  'score',
  'train_code',
  'to',
  'depart_time',
  'arrive_time',
  'duration',
  'exported',
  'handle',
]

const RECORD_KINDS = new Set([
  'user', 'friend', 'message', 'comment', 'group', 'product', 'ticket', 'torrent', 'order',
  'content', 'post', 'hotspot', 'live', 'record',
])

export function detectRecordKind(raw, resource = '', action = '', recordKind = '') {
  for (const kind of [raw?.kind, raw?._structured?.kind]) {
    if (RECORD_KINDS.has(kind)) return kind
  }
  if (recordKind !== 'record' && RECORD_KINDS.has(recordKind)) return recordKind
  if (resource === 'user' && action === 'items') return 'post'
  if (RECORD_KINDS.has(resource)) return resource
  if (!raw || typeof raw !== 'object') return 'record'
  if (resource === 'keyword' || action === 'hot' || ('word' in raw && ('hot' in raw || 'heat' in raw || 'rank' in raw))) {
    return 'hotspot'
  }
  if ('train_code' in raw) return 'ticket'
  if ('item_id' in raw && 'text' in raw) return 'comment'
  if ('member_count' in raw && ('name' in raw || 'group_name' in raw)) return 'group'
  if (resource === 'msg' || 'conversation_id' in raw) return 'message'
  if (resource === 'member' || ('bio' in raw && 'handle' in raw)) {
    return 'user'
  }
  if (raw.stats?.viewers != null) return 'live'
  if ('title' in raw || 'text' in raw || resource === 'item' || resource === 'feed') return 'post'
  return 'record'
}

/**
 * Normalizes any raw hsocial CLI item (from any of the 19 platforms or resources)
 * into a guaranteed-consistent structured object while preserving original fields.
 */
export function normalizeStructuredItem(raw, ctx = {}, index = 0) {
  const safeRaw = raw && typeof raw === 'object' ? redact(raw) : { value: raw }
  const platformId = str(safeRaw._platform || ctx.platformId || 'unknown')
  const resource = str(ctx.resource || '')
  const action = str(ctx.action || '')
  const kind = detectRecordKind(safeRaw, resource, action, ctx.recordKind)

  const stats = safeRaw.stats && typeof safeRaw.stats === 'object' ? safeRaw.stats : {}
  const authorObj =
    safeRaw.author && typeof safeRaw.author === 'object'
      ? safeRaw.author
      : safeRaw.from && typeof safeRaw.from === 'object'
        ? safeRaw.from
        : safeRaw.host && typeof safeRaw.host === 'object'
          ? safeRaw.host
          : safeRaw.peer && typeof safeRaw.peer === 'object'
            ? safeRaw.peer
            : null

  const id =
    str(safeRaw.id || safeRaw.aweme_id || safeRaw.bvid || safeRaw.note_id || safeRaw.group_id || safeRaw.train_code || safeRaw.name || safeRaw.word) ||
    `${platformId}_${resource || 'item'}_${index + 1}`

  let title = ''
  let summary = ''
  if (kind === 'ticket') {
    const from = str(safeRaw.from)
    const to = str(safeRaw.to)
    title = `${str(safeRaw.train_code)} ${from} → ${to}`.trim()
    summary = `${str(safeRaw.depart || safeRaw.depart_time)} - ${str(safeRaw.arrive || safeRaw.arrive_time)} (${str(safeRaw.duration)})`.trim()
  } else if (kind === 'hotspot') {
    title = str(safeRaw.word || safeRaw.text || safeRaw.keyword || safeRaw.title || safeRaw.name)
    summary = str(safeRaw.tag || safeRaw.category || safeRaw.summary || '')
  } else if (kind === 'user' || kind === 'friend') {
    title = str(safeRaw.name || safeRaw.nickname || safeRaw.handle || id)
    summary = str(safeRaw.bio || safeRaw.description || '')
  } else if (kind === 'group') {
    title = str(safeRaw.name || safeRaw.group_name || id)
    summary = str(safeRaw.remark || safeRaw.group_remark || '')
  } else {
    title =
      str(safeRaw.title || safeRaw.word || safeRaw.keyword || safeRaw.name) ||
      str(safeRaw.text || safeRaw.summary || safeRaw.desc || safeRaw.message).slice(0, 72) ||
      id
    summary = str(safeRaw.text || safeRaw.summary || safeRaw.bio || safeRaw.desc || safeRaw.message || safeRaw.remark)
  }

  const prior = safeRaw._structured
  if (prior?.kind === kind) {
    title = str(prior.title) || title
    summary = str(prior.summary) || summary
  }
  const authorName =
    str(authorObj?.name || authorObj?.nickname || safeRaw.author_name || prior?.authorName) ||
    (kind === 'user' ? str(safeRaw.name || safeRaw.handle) : '') ||
    (kind === 'ticket' ? str(safeRaw.train_code) : '')

  const authorAvatar = str(authorObj?.avatar || safeRaw.avatar) || null
  const cover =
    str(
      safeRaw.cover ||
        safeRaw.thumbnail ||
        safeRaw.pic ||
        (Array.isArray(safeRaw.media) && safeRaw.media[0]?.type === 'image' ? safeRaw.media[0]?.url : '') ||
        authorAvatar,
    ) || null

  const url = str(safeRaw.url || authorObj?.url) || null
  const publishedAt = str(safeRaw.created_at || safeRaw.updated_at || safeRaw.publish_time) || null

  const likes = num(stats.likes ?? safeRaw.likes ?? safeRaw.digg_count ?? safeRaw.like_count)
  const comments = num(stats.comments ?? stats.replies ?? safeRaw.comments ?? safeRaw.comment_count)
  const collects = num(stats.collects ?? safeRaw.collects ?? safeRaw.collect_count ?? safeRaw.favorite_count)
  const shares = num(stats.shares ?? safeRaw.shares ?? safeRaw.share_count ?? safeRaw.reposts)
  const views = num(stats.views ?? stats.viewers ?? safeRaw.views ?? safeRaw.play_count ?? safeRaw.view_count)
  const heat = num(safeRaw.heat ?? safeRaw.hot ?? safeRaw.hot_value ?? safeRaw.score ?? prior?.metrics?.heat)
  const members = num(safeRaw.member_count ?? stats.followers ?? safeRaw.followers)

  const priceVal =
    safeRaw.price && typeof safeRaw.price === 'object'
      ? num(safeRaw.price.amount)
      : num(safeRaw.price)

  const metrics = {
    likes,
    comments,
    collects,
    shares,
    views,
    heat,
    members,
    price: priceVal || null,
  }

  // Strictly whitelisted public business fields ONLY — NEVER spread `...safeRaw` so
  // nested upstream diagnostics, traces, headers, tokens, or internal paths cannot leak.
  const projected = {
    id,
    kind,
    title: safeRaw.title != null ? str(safeRaw.title) : title || null,
    text: safeRaw.text != null ? str(safeRaw.text) : summary || null,
    url,
    cover,
    ...(publishedAt ? { created_at: publishedAt } : {}),
    _platform: platformId,
    _structured: {
      kind,
      id,
      platformId,
      title: title || id,
      summary: summary.slice(0, 360),
      authorName: authorName || null,
      url,
      cover,
      publishedAt,
      metrics,
      queryKeyword: str(ctx.queryKeyword || ctx.queryHint || prior?.queryKeyword) || null,
    },
  }

  const cleanAuthor = pickCleanAuthor(authorObj)
  if (cleanAuthor) projected.author = cleanAuthor

  const cleanStats = {}
  if (likes || stats.likes != null) cleanStats.likes = likes
  if (comments || stats.comments != null || stats.replies != null) cleanStats.comments = comments
  if (collects || stats.collects != null) cleanStats.collects = collects
  if (shares || stats.shares != null) cleanStats.shares = shares
  if (views || stats.views != null || stats.viewers != null) cleanStats.views = views
  if (stats.followers != null || safeRaw.followers != null) cleanStats.followers = num(stats.followers ?? safeRaw.followers)
  if (Object.keys(cleanStats).length > 0) projected.stats = cleanStats

  const cleanMedia = pickCleanMedia(safeRaw.media)
  if (cleanMedia) projected.media = cleanMedia

  const cleanPrice = pickCleanPrice(safeRaw.price)
  if (cleanPrice != null) projected.price = cleanPrice

  if (Array.isArray(safeRaw.tags)) {
    const cleanTags = safeRaw.tags.map((t) => str(t)).filter(Boolean).slice(0, 20)
    if (cleanTags.length > 0) projected.tags = cleanTags
  }

  if (typeof safeRaw.from === 'string' && str(safeRaw.from)) {
    projected.from = str(safeRaw.from)
  } else if (safeRaw.from && typeof safeRaw.from === 'object') {
    const cleanFrom = pickCleanAuthor(safeRaw.from)
    if (cleanFrom) projected.from = cleanFrom
  }

  const cleanSeats = pickCleanSeats(safeRaw.seats)
  if (cleanSeats) projected.seats = cleanSeats

  for (const field of PUBLIC_SCALAR_BUSINESS_FIELDS) {
    const val = safeRaw[field]
    if (val === undefined || val === null || val === '') continue
    if (typeof val === 'string' && str(val)) projected[field] = str(val).slice(0, 2000)
    else if (typeof val === 'number' && Number.isFinite(val)) projected[field] = val
    else if (typeof val === 'boolean') projected[field] = val
  }

  if (typeof safeRaw._score === 'number' && Number.isFinite(safeRaw._score)) {
    projected._score = safeRaw._score
  } else if (safeRaw._score && typeof safeRaw._score === 'object') {
    projected._score = {
      total: Number(safeRaw._score.total) || 0,
      rank: Number(safeRaw._score.rank) || 0,
      breakdown: Array.isArray(safeRaw._score.breakdown)
        ? safeRaw._score.breakdown.map((b) => str(b)).filter(Boolean).slice(0, 8)
        : [],
    }
  }

  if (typeof safeRaw._scoreReason === 'string' && safeRaw._scoreReason.trim()) {
    projected._scoreReason = str(safeRaw._scoreReason).slice(0, 240)
  }

  return projected
}

export function sanitizeDatasetSummary(summary, items = [], meta = {}) {
  const safeNum = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  // The dashboard can retain a sample of a larger collection. Only compare exact totals for complete sets.
  const expected = summarizeStructuredItems(items, meta)
  const sampled = meta.count > items.length && summary?.totalCount === meta.count
  const compatible = (values, actual) => values && !Array.isArray(values) &&
    Object.entries(actual).every(([key, value]) => Number.isFinite(values[key]) &&
      (sampled ? values[key] >= 0 : values[key] === value))
  const valid = summary?.recordKind === expected.recordKind &&
    (sampled || summary.totalCount === expected.totalCount) &&
    compatible(summary.totals, expected.totals) && compatible(summary.averages, expected.averages) &&
    (!sampled || Object.entries(expected.totals).every(([key, value]) => summary.totals[key] >= value))
  const src = valid ? summary : expected

  const totalsSrc = src.totals && typeof src.totals === 'object' ? src.totals : {}
  const avgSrc = src.averages && typeof src.averages === 'object' ? src.averages : {}

  return {
    recordKind: str(src.recordKind || 'record') || 'record',
    totalCount: safeNum(src.totalCount),
    platforms:
      src.platforms && typeof src.platforms === 'object' && !Array.isArray(src.platforms)
        ? Object.fromEntries(
            Object.entries(src.platforms)
              .slice(0, 24)
              .map(([k, v]) => [str(k).slice(0, 32), safeNum(v)])
              .filter(([k]) => Boolean(k)),
          )
        : {},
    totals: {
      likes: safeNum(totalsSrc.likes),
      comments: safeNum(totalsSrc.comments),
      collects: safeNum(totalsSrc.collects),
      shares: safeNum(totalsSrc.shares),
      views: safeNum(totalsSrc.views),
      heat: safeNum(totalsSrc.heat),
    },
    averages: {
      likes: safeNum(avgSrc.likes),
      comments: safeNum(avgSrc.comments),
      collects: safeNum(avgSrc.collects),
      score: safeNum(avgSrc.score),
    },
    maxScore: safeNum(src.maxScore),
    topAuthors: Array.isArray(src.topAuthors)
      ? src.topAuthors
          .slice(0, 12)
          .map((a) =>
            a && typeof a === 'object'
              ? { name: str(a.name).slice(0, 60), count: safeNum(a.count), likes: safeNum(a.likes) }
              : null,
          )
          .filter((x) => x && x.name)
      : [],
    topItems: Array.isArray(src.topItems)
      ? src.topItems
          .slice(0, 10)
          .map((it, idx) =>
            it && typeof it === 'object'
              ? {
                  rank: safeNum(it.rank) || idx + 1,
                  id: str(it.id || String(idx + 1)).slice(0, 80),
                  platformId: str(it.platformId || meta.platformId || 'unknown').slice(0, 32),
                  title: str(it.title).slice(0, 120),
                  authorName: it.authorName ? str(it.authorName).slice(0, 60) : null,
                  primaryMetric: str(it.primaryMetric).slice(0, 48),
                  likes: safeNum(it.likes),
                  comments: safeNum(it.comments),
                  collects: safeNum(it.collects),
                  score: safeNum(it.score),
                  scoreReason: it.scoreReason ? str(it.scoreReason).slice(0, 200) : null,
                  url: it.url ? str(it.url).slice(0, 500) : null,
                }
              : null,
          )
          .filter(Boolean)
      : [],
  }
}

/**
 * Re-project any existing or newly ingested record through the strict public business whitelist.
 */
export function projectPublicItem(raw, ctx = {}, index = 0) {
  return normalizeStructuredItem(raw, ctx, index)
}

/**
 * Applies quantitative scoring, filtering, deduplication, and ranking to normalized items.
 */
export function scoreAndRankItems(items, ruleInput = {}, keywords = []) {
  if (!Array.isArray(items) || items.length === 0) return []
  const rule = {
    ...DEFAULT_SCORING_RULE,
    ...ruleInput,
    weights: {
      ...DEFAULT_SCORING_RULE.weights,
      ...(ruleInput?.weights || {}),
    },
  }

  const kwList = (Array.isArray(keywords) ? keywords : [])
    .map((k) => str(k).toLowerCase())
    .filter(Boolean)

  // Optional deduplication by URL or normalized (platform + title)
  let working = items
  if (rule.dedupe !== false) {
    const seen = new Set()
    working = []
    for (const it of items) {
      const st = it._structured || {}
      const key = st.url
        ? `url:${st.url}`
        : `pt:${st.platformId || it._platform || ''}:${str(st.title || it.title || it.id).toLowerCase()}`
      if (key && seen.has(key)) continue
      if (key) seen.add(key)
      working.push(it)
    }
  }

  // Compute max engagement benchmarks in batch for smooth 0-100 log-normalized scoring
  const logMetric = (n) => Math.log10(Math.max(0, n) + 1)
  let maxWeightedLog = 0.001

  const rawWeighted = working.map((it) => {
    const m = it._structured?.metrics || {}
    const w = rule.weights
    const engagementLog =
      logMetric(m.likes) * Number(w.likes ?? 0.35) +
      logMetric(m.comments) * Number(w.comments ?? 0.25) +
      logMetric(m.collects) * Number(w.collects ?? 0.25) +
      logMetric(m.shares + m.views * 0.05 + m.heat * 0.02 + m.members * 0.1) * Number(w.shares ?? 0.15)
    if (engagementLog > maxWeightedLog) maxWeightedLog = engagementLog
    return engagementLog
  })

  const nowMs = Date.now()
  const scored = working.map((it, idx) => {
    const st = it._structured || {}
    const m = st.metrics || {}
    const parts = []

    // Base engagement score: up to 75 pts (or 85 pts if no keywords configured)
    const cap = kwList.length > 0 ? 75 : 85
    const engScore = maxWeightedLog > 0.01 ? Math.round((rawWeighted[idx] / maxWeightedLog) * cap) : 50
    parts.push(`互动 ${engScore}`)

    // Keyword precision match boost
    let kwScore = 0
    if (kwList.length > 0) {
      const hay = `${st.title || ''} ${st.summary || ''}`.toLowerCase()
      const hits = kwList.filter((kw) => hay.includes(kw))
      if (hits.length > 0) {
        const maxBoost = Math.max(0, Number(rule.keywordBoost ?? 15))
        kwScore = Math.min(maxBoost, Math.round((hits.length / Math.min(kwList.length, 2)) * maxBoost))
        if (kwScore > 0) parts.push(`关键词命中 +${kwScore}`)
      }
    }

    // Recency boost (within 7 days)
    let recScore = 0
    if (st.publishedAt) {
      const ageHours = (nowMs - new Date(st.publishedAt).getTime()) / 3_600_000
      const maxRec = Math.max(0, Number(rule.recencyBoost ?? 10))
      if (Number.isFinite(ageHours) && ageHours >= 0 && ageHours <= 24) {
        recScore = maxRec
      } else if (Number.isFinite(ageHours) && ageHours > 24 && ageHours <= 168) {
        recScore = Math.round(maxRec * 0.5)
      }
      if (recScore > 0) parts.push(`时效 +${recScore}`)
    }

    // High save-to-like ratio bonus (practical value indicator)
    let ratioBonus = 0
    if (m.likes >= 20 && m.collects / m.likes >= 0.35) {
      ratioBonus = 5
      parts.push('高收藏率 +5')
    }

    const baseScore = Math.max(1, Math.min(100, engScore + kwScore + recScore + ratioBonus))
    const existingAiScore = typeof it._aiScore === 'number' ? it._aiScore : null
    const finalScore =
      existingAiScore !== null
        ? Math.max(1, Math.min(100, Math.round(baseScore * 0.45 + existingAiScore * 0.55)))
        : baseScore

    if (existingAiScore !== null) {
      parts.push(`AI 规则分 ${existingAiScore}`)
    }

    return {
      ...it,
      _baseScore: baseScore,
      _score: finalScore,
      _scoreReason: it._aiReason
        ? `${it._aiReason}（${parts.join(' · ')}）`
        : parts.join(' · '),
    }
  })

  // Apply thresholds only when explicitly configured (> 0)
  const minLikes = Number(rule.minLikes || 0)
  const minScore = Number(rule.minScore || 0)
  let filtered = scored.filter((it) => {
    const m = it._structured?.metrics || {}
    if (minLikes > 0 && (m.likes || 0) < minLikes) return false
    if (minScore > 0 && (it._score || 0) < minScore) return false
    return true
  })

  // Sort by score descending when rule sorting is requested, else keep natural rank with _score attached
  if (ruleInput && ruleInput.sortByScore !== false) {
    filtered.sort((a, b) => (b._score || 0) - (a._score || 0))
  }

  if (rule.topN && Number(rule.topN) > 0 && ruleInput?.applyTopN) {
    filtered = filtered.slice(0, Number(rule.topN))
  }

  return filtered.map((it, i) => ({
    ...it,
    _rank: i + 1,
  }))
}

/**
 * Generates structured statistical summary for any dataset so UI & AI reports
 * can immediately render metrics, top authors, and top ranked records.
 */
export function summarizeStructuredItems(items, meta = {}) {
  const safeItems = Array.isArray(items) ? items : []
  const count = safeItems.length
  const totals = { likes: 0, comments: 0, collects: 0, shares: 0, views: 0, heat: 0 }
  let scoreSum = 0
  let maxScore = 0
  const authorMap = new Map()
  const platformCounts = new Map()
  let recordKind = 'record'

  for (let i = 0; i < count; i++) {
    const it = safeItems[i]
    const st = it._structured || {}
    if (i === 0 && st.kind) recordKind = st.kind
    const m = st.metrics || {}
    totals.likes += m.likes || 0
    totals.comments += m.comments || 0
    totals.collects += m.collects || 0
    totals.shares += m.shares || 0
    totals.views += m.views || 0
    totals.heat += m.heat || 0

    const sc = num(it._score?.total ?? it._score)
    scoreSum += sc
    if (sc > maxScore) maxScore = sc

    const pid = st.platformId || it._platform || meta.platformId || 'unknown'
    platformCounts.set(pid, (platformCounts.get(pid) || 0) + 1)

    if (st.authorName) {
      const prev = authorMap.get(st.authorName) || { name: st.authorName, count: 0, likes: 0 }
      prev.count += 1
      prev.likes += m.likes || 0
      authorMap.set(st.authorName, prev)
    }
  }

  const topAuthors = [...authorMap.values()]
    .sort((a, b) => b.likes - a.likes || b.count - a.count)
    .slice(0, 5)

  const rankedForPreview = [...safeItems]
    .sort((a, b) => Number(b._score || 0) - Number(a._score || 0))
    .slice(0, 5)
    .map((it, idx) => {
      const st = it._structured || {}
      const m = st.metrics || {}
      const primaryMetric =
        m.likes > 0
          ? `${m.likes} 赞`
          : m.heat > 0
            ? `热度 ${m.heat}`
            : m.views > 0
              ? `${m.views} 播放`
              : m.members > 0
                ? `${m.members} 成员`
                : m.comments > 0
                  ? `${m.comments} 评`
                  : ''
      return {
        rank: it._rank || idx + 1,
        id: st.id || it.id || String(idx + 1),
        platformId: st.platformId || it._platform || meta.platformId || 'unknown',
        title: st.title || str(it.title || it.text || it.id).slice(0, 64),
        authorName: st.authorName || null,
        primaryMetric,
        likes: m.likes || 0,
        comments: m.comments || 0,
        collects: m.collects || 0,
        score: num(it._score?.total ?? it._score),
        scoreReason: it._scoreReason || null,
        url: st.url || it.url || null,
      }
    })

  return {
    recordKind,
    totalCount: count,
    platforms: Object.fromEntries(platformCounts),
    totals,
    averages: {
      likes: count > 0 ? Math.round(totals.likes / count) : 0,
      comments: count > 0 ? Math.round(totals.comments / count) : 0,
      collects: count > 0 ? Math.round(totals.collects / count) : 0,
      score: count > 0 ? Math.round(scoreSum / count) : 0,
    },
    maxScore,
    topAuthors,
    topItems: rankedForPreview,
  }
}

/**
 * Builds a unified cross-platform aggregation across ALL collected datasets (ACP + CLI + Routines).
 */
export function buildGlobalAggregation(datasets = [], hotSnapshots = {}) {
  const byPlatform = new Map()
  const allItems = []
  const seenGlobal = new Set()

  for (const ds of datasets) {
    if (!ds || !Array.isArray(ds.items)) continue
    const pid = ds.platformId || 'unknown'
    const pStat = byPlatform.get(pid) || {
      platformId: pid,
      datasetCount: 0,
      itemCount: 0,
      totalLikes: 0,
      totalComments: 0,
      totalCollects: 0,
      scoreSum: 0,
    }
    pStat.datasetCount += 1
    pStat.itemCount += ds.count || ds.items.length

    for (const it of ds.items) {
      const st = it._structured || {}
      const itemPid = st.platformId || it._platform || pid
      const m = st.metrics || {}
      pStat.totalLikes += m.likes || 0
      pStat.totalComments += m.comments || 0
      pStat.totalCollects += m.collects || 0
      pStat.scoreSum += num(it._score?.total ?? it._score)

      const dedupeKey = st.url
        ? `u:${st.url}`
        : `k:${itemPid}:${str(st.title || it.title || it.id).toLowerCase()}`
      if (dedupeKey && seenGlobal.has(dedupeKey)) continue
      if (dedupeKey) seenGlobal.add(dedupeKey)

      allItems.push({
        ...it,
        _platform: itemPid,
        _datasetId: ds.id,
        _datasetTitle: ds.title,
        _collectedAt: ds.createdAt,
        _source: ds.source,
      })
    }
    byPlatform.set(pid, pStat)
  }

  const platformBreakdown = [...byPlatform.values()]
    .map((p) => ({
      platformId: p.platformId,
      datasetCount: p.datasetCount,
      itemCount: p.itemCount,
      totalLikes: p.totalLikes,
      totalComments: p.totalComments,
      totalCollects: p.totalCollects,
      avgScore: p.itemCount > 0 ? Math.round(p.scoreSum / Math.min(p.itemCount, 120 * p.datasetCount)) : 0,
    }))
    .sort((a, b) => b.itemCount - a.itemCount)

  const topLeaderboard = [...allItems]
    .sort((a, b) => Number(b._score || 0) - Number(a._score || 0))
    .slice(0, 60)
    .map((it, idx) => ({
      ...it,
      _globalRank: idx + 1,
    }))

  const hotCount = Object.values(hotSnapshots || {}).reduce(
    (sum, s) => sum + (Array.isArray(s?.keywords) ? s.keywords.length : 0),
    0,
  )

  return {
    uniqueItemCount: allItems.length,
    hotKeywordCount: hotCount,
    platformBreakdown,
    topLeaderboard,
  }
}

/**
 * Builds a compact, 100% valid JSON envelope for ACP Agent stdout when the raw CLI
 * output is very large (> 10 KB), preventing bash tool output truncation & agent re-runs
 * while giving the LLM full structured items + statistical digest to write its report!
 */
export function buildCompactEnvelopeForAgent(rawStdout) {
  const trimmed = String(rawStdout || '').trim()
  if (!trimmed || trimmed.length <= 10_500) return rawStdout
  try {
    const env = JSON.parse(trimmed)
    if (!env || typeof env !== 'object' || !env.ok || !Array.isArray(env.data)) {
      return rawStdout
    }
    const ctx = {
      platformId: env.platform || 'unknown',
      resource: env.resource || '',
      action: env.action || '',
    }
    const normalized = env.data.map((raw, idx) => normalizeStructuredItem(raw, ctx, idx))
    const scored = scoreAndRankItems(normalized, { sortByScore: false })
    const summary = summarizeStructuredItems(scored, ctx)
    const compactData = scored.slice(0, 30).map((it, idx) => {
      const st = it._structured || {}
      return {
        rank: idx + 1,
        id: st.id,
        title: st.title,
        text: st.summary ? st.summary.slice(0, 140) : null,
        author: st.authorName,
        created_at: st.publishedAt,
        url: st.url,
        metrics: st.metrics,
        score: it._score,
      }
    })
    return (
      JSON.stringify({
        ok: true,
        platform: env.platform,
        endpoint: env.endpoint,
        recordKind: summary.recordKind,
        account: env.account,
        _board_synced: true,
        _note: `完整 ${env.data.length} 条结构化数据已自动入库并回显到右侧看板；此处展示统计汇总与前 ${compactData.length} 条核心字段，请勿重复执行同一采集命令，直接输出分析报告。`,
        summary_stats: {
          total_count: summary.totalCount,
          totals: summary.totals,
          averages: summary.averages,
          top_authors: summary.topAuthors,
        },
        data: compactData,
        page: env.page,
        error: null,
      }) + '\n'
    )
  } catch {
    return rawStdout
  }
}
