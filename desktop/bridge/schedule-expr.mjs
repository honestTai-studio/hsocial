// Zero-dependency timezone-aware schedule expression parser & next-run calculator.
// Supports:
// - Standard 5-field Cron (`min hour dom month dow`) + @hourly/@daily/@weekly/@monthly
// - Interval triggers (`everyMinutes` + optional `activeWindow` with days & HH:MM range)
// - One-shot triggers (`once` at ISO timestamp or local wall-clock time in IANA timezone)
// - Legacy `bot-routines.mjs` schedule conversion for lossless migration

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS
const MAX_SEARCH_YEARS = 5

const WEEKDAYS_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
const WEEKDAYS_EN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const DOW_NAME_TO_NUM = {
  SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6,
}
const MONTH_NAME_TO_NUM = {
  JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
  JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
}
const CRON_ALIASES = {
  '@hourly': '0 * * * *',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@weekly': '0 0 * * 0',
  '@monthly': '0 0 1 * *',
}
const FMT_CACHE = new Map()

export function defaultTimeZone() {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
    if (tz && isValidTimeZone(tz)) return tz
  } catch {}
  return 'UTC'
}

export function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || !tz.trim() || tz.length > 64) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz.trim() })
    return true
  } catch {
    return false
  }
}

export function normalizeTimeZone(tz, fallback = defaultTimeZone()) {
  const s = typeof tz === 'string' ? tz.trim() : ''
  if (s && isValidTimeZone(s)) return s
  return isValidTimeZone(fallback) ? fallback : 'UTC'
}

function getFormatter(timeZone) {
  let fmt = FMT_CACHE.get(timeZone)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
    if (FMT_CACHE.size > 32) FMT_CACHE.clear()
    FMT_CACHE.set(timeZone, fmt)
  }
  return fmt
}

/** Extract wall-clock date/time components in the given IANA timezone. */
export function zonedParts(epochMs, timeZone = defaultTimeZone()) {
  const parts = getFormatter(timeZone).formatToParts(new Date(epochMs))
  let year = 0, month = 0, day = 0, hour = 0, minute = 0, dow = 0
  for (const p of parts) {
    if (p.type === 'year') year = Number(p.value)
    else if (p.type === 'month') month = Number(p.value)
    else if (p.type === 'day') day = Number(p.value)
    else if (p.type === 'hour') hour = Number(p.value) === 24 ? 0 : Number(p.value)
    else if (p.type === 'minute') minute = Number(p.value)
    else if (p.type === 'weekday') dow = DOW_NAME_TO_NUM[p.value.slice(0, 3).toUpperCase()] ?? 0
  }
  return { year, month, day, hour, minute, dow }
}

/**
 * Convert a wall-clock tuple `{ year, month, day, hour, minute }` in `timeZone`
 * into an epoch millisecond timestamp. Iteratively resolves UTC offset (DST-safe).
 */
export function wallClockToEpochMs({ year, month, day, hour = 0, minute = 0 }, timeZone = defaultTimeZone()) {
  const targetUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0)
  let guess = targetUtc
  for (let i = 0; i < 4; i++) {
    const p = zonedParts(guess, timeZone)
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0, 0)
    const diff = targetUtc - asUtc
    if (diff === 0) return guess
    guess += diff
  }
  return guess
}

export function formatZonedTime(epochMs, timeZone = defaultTimeZone()) {
  const p = zonedParts(epochMs, timeZone)
  const pad = (n) => String(n).padStart(2, '0')
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`
}

function parseFieldToken(token, min, max, nameMap, normalizeVal) {
  const raw = token.trim().toUpperCase()
  if (!raw) throw new Error('Cron 字段包含空项')
  const [rangePart, stepPart, extra] = raw.split('/')
  if (extra !== undefined) throw new Error(`无效的 Cron 步长：${token}`)
  let step = 1
  if (stepPart !== undefined) {
    if (!/^\d+$/.test(stepPart)) throw new Error(`无效的 Cron 步长：${token}`)
    step = Number(stepPart)
    if (!Number.isInteger(step) || step < 1 || step > max - min + 1) {
      throw new Error(`Cron 步长超出范围：${token}`)
    }
  }
  const parseAtom = (val) => {
    const v = val.trim().toUpperCase()
    if (nameMap && Object.hasOwn(nameMap, v)) return nameMap[v]
    if (!/^\d+$/.test(v)) throw new Error(`无效的 Cron 数值：${token}`)
    const num = Number(v)
    if (normalizeVal) {
      const mapped = normalizeVal(num)
      if (mapped === null) throw new Error(`Cron 数值超出范围：${token}`)
      return mapped
    }
    if (num < min || num > max) throw new Error(`Cron 数值超出范围（${min}-${max}）：${token}`)
    return num
  }
  const out = []
  if (rangePart === '*') {
    for (let i = min; i <= max; i += step) out.push(i)
    return out
  }
  if (rangePart.includes('-')) {
    const [aStr, bStr, extraDash] = rangePart.split('-')
    if (extraDash !== undefined || !aStr || !bStr) throw new Error(`无效的 Cron 区间：${token}`)
    let a = parseAtom(aStr)
    let b = parseAtom(bStr)
    // Allow 5-0 or FRI-SUN wrap-around on dow? Prefer explicit validation unless b===0 when 7 was mapped.
    if (nameMap === DOW_NAME_TO_NUM && b === 0 && Number(bStr) === 7) b = 7
    if (a > b) throw new Error(`Cron 区间起点大于终点：${token}`)
    for (let i = a; i <= b; i += step) {
      out.push(normalizeVal ? normalizeVal(i) : i)
    }
    return out
  }
  const single = parseAtom(rangePart)
  if (stepPart !== undefined) {
    for (let i = single; i <= max; i += step) out.push(normalizeVal ? normalizeVal(i) : i)
    return out
  }
  return [single]
}

function parseCronField(fieldStr, min, max, nameMap = null, normalizeVal = null) {
  const clean = String(fieldStr || '').trim()
  if (!clean) throw new Error('Cron 表达式缺少字段')
  const isWildcard = clean === '*'
  const values = new Set()
  for (const part of clean.split(',')) {
    for (const v of parseFieldToken(part, min, max, nameMap, normalizeVal)) {
      values.add(v)
    }
  }
  if (values.size === 0) throw new Error(`Cron 字段未匹配任何值：${clean}`)
  const sorted = [...values].sort((a, b) => a - b)
  return { raw: clean, isWildcard, set: values, list: sorted }
}

/** Parse and validate a standard 5-field Cron expression (or @hourly/@daily/@weekly/@monthly). */
export function parseCronExpr(rawExpr) {
  const input = String(rawExpr || '').trim()
  if (!input || input.length > 120) {
    throw Object.assign(new Error('Cron 表达式为空或过长'), { code: 'USAGE' })
  }
  const expanded = CRON_ALIASES[input.toLowerCase()] || input
  const fields = expanded.split(/\s+/)
  if (fields.length !== 5) {
    throw Object.assign(new Error('Cron 表达式必须包含 5 个字段（分 时 日 月 周），例如 0 9 * * 1-5'), { code: 'USAGE' })
  }
  try {
    const minutes = parseCronField(fields[0], 0, 59)
    const hours = parseCronField(fields[1], 0, 23)
    const doms = parseCronField(fields[2], 1, 31)
    const months = parseCronField(fields[3], 1, 12, MONTH_NAME_TO_NUM)
    const dows = parseCronField(fields[4], 0, 6, DOW_NAME_TO_NUM, (n) => (n === 7 ? 0 : n >= 0 && n <= 6 ? n : null))
    return {
      expr: fields.join(' '),
      minutes,
      hours,
      doms,
      months,
      dows,
    }
  } catch (err) {
    throw Object.assign(new Error(err instanceof Error ? err.message : '无效的 Cron 表达式'), { code: 'USAGE' })
  }
}

function parseHHMM(raw) {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(raw ?? '').trim())
  if (!m) return null
  const hour = Number(m[1])
  const minute = Number(m[2])
  return {
    text: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
    hour,
    minute,
    totalMinutes: hour * 60 + minute,
  }
}

function normalizeActiveWindow(raw) {
  if (!raw || typeof raw !== 'object') return undefined
  const start = parseHHMM(raw.start)
  const end = parseHHMM(raw.end)
  if (!start || !end) {
    throw Object.assign(new Error('活跃时段起止时间格式应为 HH:MM（如 09:00 至 22:00）'), { code: 'USAGE' })
  }
  if (start.totalMinutes >= end.totalMinutes) {
    throw Object.assign(new Error('活跃时段结束时间必须晚于开始时间'), { code: 'USAGE' })
  }
  let days
  if (Array.isArray(raw.days) && raw.days.length > 0) {
    days = [...new Set(raw.days.map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort((a, b) => a - b)
    if (days.length === 0) throw Object.assign(new Error('活跃时段的星期范围无效'), { code: 'USAGE' })
    if (days.length === 7) days = undefined
  }
  return {
    start: start.text,
    end: end.text,
    ...(days ? { days } : {}),
  }
}

/**
 * Validate and normalize a Trigger object (`cron` | `interval` | `once`).
 * Throws an Error with `{ code: 'USAGE' }` if invalid.
 */
export function normalizeTrigger(raw, fallbackTz = defaultTimeZone()) {
  if (!raw || typeof raw !== 'object') {
    throw Object.assign(new Error('缺少定时触发规则 (trigger)'), { code: 'USAGE' })
  }
  const kind = String(raw.kind || '').trim()
  const tzInput = typeof raw.timezone === 'string' && raw.timezone.trim() ? raw.timezone.trim() : ''
  if (tzInput && !isValidTimeZone(tzInput)) {
    throw Object.assign(new Error(`不支持的时区：${tzInput}`), { code: 'USAGE' })
  }
  const timezone = tzInput || normalizeTimeZone(fallbackTz)

  if (kind === 'cron') {
    const parsed = parseCronExpr(raw.expr)
    const trigger = { kind: 'cron', expr: parsed.expr, timezone }
    // Verify it can match at least one calendar date (e.g. rejects Feb 30/31)
    if (nextTriggerTime(trigger, Date.now()) === null) {
      throw Object.assign(new Error(`Cron 表达式「${parsed.expr}」在未来 ${MAX_SEARCH_YEARS} 年内无有效触发日期`), { code: 'USAGE' })
    }
    return trigger
  }

  if (kind === 'interval') {
    const everyMinutes = Number(raw.everyMinutes)
    if (!Number.isInteger(everyMinutes) || everyMinutes < 1 || everyMinutes > 1440) {
      throw Object.assign(new Error('间隔定时 everyMinutes 必须为 1–1440 之间的整数分钟'), { code: 'USAGE' })
    }
    const activeWindow = raw.activeWindow ? normalizeActiveWindow(raw.activeWindow) : undefined
    return {
      kind: 'interval',
      everyMinutes,
      timezone,
      ...(activeWindow ? { activeWindow } : {}),
    }
  }

  if (kind === 'once') {
    const rawAt = String(raw.runAt || '').trim()
    if (!rawAt) throw Object.assign(new Error('单次定时缺少触发时间 runAt'), { code: 'USAGE' })
    let epochMs = Number.NaN
    // Wall-clock date-time without timezone offset (e.g. "2027-03-15T09:30" or "2027-03-15 09:30")
    const localMatch = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(rawAt)
    if (localMatch) {
      const year = Number(localMatch[1]), month = Number(localMatch[2]), day = Number(localMatch[3])
      const hour = Number(localMatch[4]), minute = Number(localMatch[5])
      const check = new Date(Date.UTC(year, month - 1, day))
      if (check.getUTCFullYear() !== year || check.getUTCMonth() + 1 !== month || check.getUTCDate() !== day || hour > 23 || minute > 59) {
        throw Object.assign(new Error(`单次定时日期无效：${rawAt}`), { code: 'USAGE' })
      }
      epochMs = wallClockToEpochMs({ year, month, day, hour, minute }, timezone)
    } else {
      epochMs = Date.parse(rawAt)
    }
    if (!Number.isFinite(epochMs)) {
      throw Object.assign(new Error(`单次定时时间格式无效：${rawAt}`), { code: 'USAGE' })
    }
    return {
      kind: 'once',
      runAt: new Date(epochMs).toISOString(),
      timezone,
      ...(raw.autoArchive === true ? { autoArchive: true } : {}),
    }
  }

  throw Object.assign(new Error(`不支持的定时触发类型：${kind || '(empty)'}`), { code: 'USAGE' })
}

function cronDayMatches(parsed, day, dow) {
  const domMatch = parsed.doms.set.has(day)
  const dowMatch = parsed.dows.set.has(dow)
  if (!parsed.doms.isWildcard && !parsed.dows.isWildcard) {
    return domMatch || dowMatch
  }
  return domMatch && dowMatch
}

function nextCronTime(expr, timeZone, fromMs) {
  const parsed = parseCronExpr(expr)
  const tz = normalizeTimeZone(timeZone)
  // Strictly after fromMs, aligned to next whole minute
  let cursor = Math.floor(fromMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS
  const maxMs = fromMs + MAX_SEARCH_YEARS * 366 * DAY_MS

  for (let iter = 0; iter < 5000 && cursor <= maxMs; iter++) {
    const p = zonedParts(cursor, tz)

    if (!parsed.months.set.has(p.month)) {
      const nextMonth = parsed.months.list.find((m) => m > p.month)
      const targetYear = nextMonth !== undefined ? p.year : p.year + 1
      const targetMonth = nextMonth !== undefined ? nextMonth : parsed.months.list[0]
      const next = wallClockToEpochMs({ year: targetYear, month: targetMonth, day: 1, hour: 0, minute: 0 }, tz)
      cursor = next > cursor ? next : cursor + DAY_MS
      continue
    }

    if (!cronDayMatches(parsed, p.day, p.dow)) {
      const nextDayDate = new Date(Date.UTC(p.year, p.month - 1, p.day + 1))
      const next = wallClockToEpochMs({
        year: nextDayDate.getUTCFullYear(),
        month: nextDayDate.getUTCMonth() + 1,
        day: nextDayDate.getUTCDate(),
        hour: 0,
        minute: 0,
      }, tz)
      cursor = next > cursor ? next : cursor + HOUR_MS
      continue
    }

    if (!parsed.hours.set.has(p.hour)) {
      const nextHour = parsed.hours.list.find((h) => h > p.hour)
      if (nextHour !== undefined) {
        const next = wallClockToEpochMs({ year: p.year, month: p.month, day: p.day, hour: nextHour, minute: 0 }, tz)
        cursor = next > cursor ? next : cursor + MINUTE_MS
      } else {
        const nextDayDate = new Date(Date.UTC(p.year, p.month - 1, p.day + 1))
        const next = wallClockToEpochMs({
          year: nextDayDate.getUTCFullYear(),
          month: nextDayDate.getUTCMonth() + 1,
          day: nextDayDate.getUTCDate(),
          hour: 0,
          minute: 0,
        }, tz)
        cursor = next > cursor ? next : cursor + HOUR_MS
      }
      continue
    }

    if (!parsed.minutes.set.has(p.minute)) {
      const nextMinute = parsed.minutes.list.find((m) => m > p.minute)
      if (nextMinute !== undefined) {
        const next = wallClockToEpochMs({ year: p.year, month: p.month, day: p.day, hour: p.hour, minute: nextMinute }, tz)
        cursor = next > cursor ? next : cursor + MINUTE_MS
      } else {
        // Move to next hour
        const next = cursor + (60 - p.minute) * MINUTE_MS
        cursor = next > cursor ? next : cursor + MINUTE_MS
      }
      continue
    }

    if (cursor > fromMs) return cursor
    cursor += MINUTE_MS
  }
  return null
}

function nextIntervalTime(trigger, fromMs) {
  const stepMs = trigger.everyMinutes * MINUTE_MS
  let candidate = fromMs + stepMs
  const win = trigger.activeWindow
  if (!win) return candidate

  const tz = normalizeTimeZone(trigger.timezone)
  const start = parseHHMM(win.start)
  const end = parseHHMM(win.end)
  if (!start || !end) return candidate

  for (let iter = 0; iter < 16; iter++) {
    const p = zonedParts(candidate, tz)
    const dayOk = !win.days || win.days.includes(p.dow)
    const mins = p.hour * 60 + p.minute
    if (dayOk && mins >= start.totalMinutes && mins <= end.totalMinutes) {
      return candidate
    }
    if (dayOk && mins < start.totalMinutes) {
      const winStart = wallClockToEpochMs({ year: p.year, month: p.month, day: p.day, hour: start.hour, minute: start.minute }, tz)
      candidate = winStart > fromMs ? winStart : candidate + MINUTE_MS
      continue
    }
    // Past today's window or excluded weekday -> jump to tomorrow's window start
    const nextDay = new Date(Date.UTC(p.year, p.month - 1, p.day + 1))
    const winStart = wallClockToEpochMs({
      year: nextDay.getUTCFullYear(),
      month: nextDay.getUTCMonth() + 1,
      day: nextDay.getUTCDate(),
      hour: start.hour,
      minute: start.minute,
    }, tz)
    candidate = winStart > candidate ? winStart : candidate + DAY_MS
  }
  return candidate
}

/**
 * Compute the next trigger epoch ms strictly after `fromMs`.
 * Returns `null` when the trigger will never fire again (e.g. past `once`).
 */
export function nextTriggerTime(trigger, fromMs = Date.now()) {
  if (!trigger || typeof trigger !== 'object') return null
  if (trigger.kind === 'once') {
    const ts = Date.parse(trigger.runAt)
    return Number.isFinite(ts) && ts > fromMs ? ts : null
  }
  if (trigger.kind === 'interval') {
    return nextIntervalTime(trigger, fromMs)
  }
  if (trigger.kind === 'cron') {
    return nextCronTime(trigger.expr, trigger.timezone, fromMs)
  }
  return null
}

/** Preview up to `count` upcoming trigger timestamps for UI and MCP validation. */
export function previewTriggerRuns(rawTrigger, count = 5, fromMs = Date.now()) {
  const trigger = normalizeTrigger(rawTrigger)
  const limit = Math.max(1, Math.min(20, Math.floor(Number(count) || 5)))
  const tz = normalizeTimeZone(trigger.timezone)
  const out = []
  let cursor = fromMs
  for (let i = 0; i < limit; i++) {
    const next = nextTriggerTime(trigger, cursor)
    if (next === null) break
    out.push({
      ts: next,
      iso: new Date(next).toISOString(),
      localText: formatZonedTime(next, tz),
      timezone: tz,
    })
    cursor = next
  }
  return out
}

function formatWeekdays(days, isEn) {
  const sorted = [...days].sort((a, b) => (a || 7) - (b || 7))
  const key = [...days].sort((a, b) => a - b).join(',')
  if (key === '1,2,3,4,5') return isEn ? 'Weekdays' : '工作日'
  if (key === '0,6') return isEn ? 'Weekends' : '周末'
  return isEn
    ? sorted.map((d) => WEEKDAYS_EN[d]).join(', ')
    : `每${sorted.map((d) => WEEKDAYS_ZH[d]).join('、')}`
}

/** Human-readable schedule summary in zh-CN or English. */
export function describeTrigger(trigger, locale = 'zh') {
  const isEn = String(locale || '').toLowerCase().startsWith('en')
  if (!trigger || typeof trigger !== 'object') return isEn ? 'Invalid schedule' : '无效定时'
  const tz = trigger.timezone || defaultTimeZone()

  if (trigger.kind === 'once') {
    const ts = Date.parse(trigger.runAt)
    if (!Number.isFinite(ts)) return isEn ? 'One-time' : '单次定时'
    const text = formatZonedTime(ts, tz)
    return isEn ? `Once · ${text}` : `单次 · ${text}`
  }

  if (trigger.kind === 'interval') {
    const m = Number(trigger.everyMinutes) || 60
    let base
    if (m % 60 === 0) {
      const h = m / 60
      base = isEn ? (h === 1 ? 'Every hour' : `Every ${h} hours`) : (h === 1 ? '每小时' : `每 ${h} 小时`)
    } else {
      base = isEn ? (m === 1 ? 'Every minute' : `Every ${m} min`) : `每 ${m} 分钟`
    }
    const win = trigger.activeWindow
    if (!win) return base
    const dayPrefix = win.days ? `${formatWeekdays(win.days, isEn)} ` : ''
    return isEn ? `${base} (${dayPrefix}${win.start}–${win.end})` : `${base}（${dayPrefix}${win.start}–${win.end}）`
  }

  if (trigger.kind === 'cron') {
    try {
      const p = parseCronExpr(trigger.expr)
      const pad = (n) => String(n).padStart(2, '0')
      if (p.minutes.list.length === 1 && p.hours.list.length === 1 && p.months.isWildcard) {
        const hhmm = `${pad(p.hours.list[0])}:${pad(p.minutes.list[0])}`
        if (p.doms.isWildcard && p.dows.isWildcard) {
          return isEn ? `Daily ${hhmm}` : `每天 ${hhmm}`
        }
        if (p.doms.isWildcard && !p.dows.isWildcard) {
          return `${formatWeekdays(p.dows.list, isEn)} ${hhmm}`
        }
        if (!p.doms.isWildcard && p.dows.isWildcard && p.doms.list.length === 1) {
          const dom = p.doms.list[0]
          return isEn ? `Monthly day ${dom} ${hhmm}` : `每月 ${dom} 日 ${hhmm}`
        }
      }
      if (p.minutes.list.length === 1 && p.hours.isWildcard && p.doms.isWildcard && p.months.isWildcard && p.dows.isWildcard) {
        return isEn ? `Hourly :${pad(p.minutes.list[0])}` : `每小时 :${pad(p.minutes.list[0])}`
      }
      return `Cron: ${p.expr}`
    } catch {
      return `Cron: ${String(trigger.expr || '')}`
    }
  }

  return isEn ? 'Custom schedule' : '自定义定时'
}

/** Convert legacy `bot-routines.mjs` schedule object into unified Trigger. */
export function legacyScheduleToTrigger(schedule, timezone = defaultTimeZone()) {
  const tz = normalizeTimeZone(timezone)
  if (!schedule || typeof schedule !== 'object') return null
  if (Number.isInteger(schedule.everyHours) && schedule.everyHours >= 1 && schedule.everyHours <= 24) {
    return { kind: 'interval', everyMinutes: schedule.everyHours * 60, timezone: tz }
  }
  const time = parseHHMM(schedule.time)
  if (!time) return null
  if (schedule.date && /^\d{4}-\d{2}-\d{2}$/.test(String(schedule.date))) {
    const [y, m, d] = String(schedule.date).split('-').map(Number)
    const ts = wallClockToEpochMs({ year: y, month: m, day: d, hour: time.hour, minute: time.minute }, tz)
    return { kind: 'once', runAt: new Date(ts).toISOString(), timezone: tz }
  }
  const days = Array.isArray(schedule.days) && schedule.days.length > 0 && schedule.days.length < 7
    ? [...new Set(schedule.days.map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort((a, b) => a - b)
    : null
  const dowExpr = days && days.length ? days.join(',') : '*'
  return { kind: 'cron', expr: `${time.minute} ${time.hour} * * ${dowExpr}`, timezone: tz }
}
