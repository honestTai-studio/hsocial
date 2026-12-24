// When a routine runs, and which agent does the assistant's work.
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
const HOUR_MS = 60 * 60_000
const DAY_MS = 24 * HOUR_MS

/** `{ time: 'HH:MM', days?: number[], date?: 'YYYY-MM-DD' }` or `{ everyHours: n }`. Null when it makes no sense. */
export function parseSchedule(raw) {
  if (!raw || typeof raw !== 'object') return null
  const every = Number(raw.everyHours)
  if (Number.isInteger(every) && every >= 1 && every <= 24) return { everyHours: every }
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(raw.time ?? '').trim())
  if (!m) return null
  const time = `${m[1].padStart(2, '0')}:${m[2]}`
  if (raw.date) {
    const date = String(raw.date)
    const at = new Date(`${date}T${time}:00`)
    // JavaScript turns 02-31 into March. That is not what was asked for.
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(at.getTime()) || at.getDate() !== Number(date.slice(8))) return null
    return { time, date }
  }
  const days = Array.isArray(raw.days) ? [...new Set(raw.days.map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort() : []
  if (Array.isArray(raw.days) && raw.days.length && !days.length) return null
  return { time, ...(days.length && days.length < 7 ? { days } : {}) }
}

export function scheduleText(s) {
  if (s.everyHours) return s.everyHours === 1 ? '每小时' : `每 ${s.everyHours} 小时`
  if (s.date) return `${Number(s.date.slice(5, 7))} 月 ${Number(s.date.slice(8))} 日 ${s.time}`
  if (!s.days) return `每天 ${s.time}`
  if (s.days.join() === '1,2,3,4,5') return `工作日 ${s.time}`
  if (s.days.join() === '0,6') return `周末 ${s.time}`
  return `每${[...s.days].sort((a, b) => (a || 7) - (b || 7)).map((d) => WEEKDAYS[d]).join('、')} ${s.time}`
}

/** The first moment after `from`, in this computer's time zone. Null when it never comes again. */
export function nextRun(s, from = Date.now()) {
  if (s.everyHours) return from + s.everyHours * HOUR_MS
  if (s.date) {
    const at = new Date(`${s.date}T${s.time}:00`).getTime()
    return at > from ? at : null
  }
  const [h, m] = s.time.split(':').map(Number)
  for (let i = 0; i <= 7; i++) {
    const day = new Date(from)
    // Setting the date keeps the wall-clock time across daylight saving changes.
    day.setDate(day.getDate() + i)
    day.setHours(h, m, 0, 0)
    if (day.getTime() > from && (!s.days || s.days.includes(day.getDay()))) return day.getTime()
  }
  return null
}

/** Late is fine after sleep, but nobody wants yesterday's morning briefing. */
export const stillUseful = (dueAt, now) => now - dueAt < DAY_MS / 4

/**
 * The agent that does the next piece of work. Keep the one that knows the
 * conversation while it works; otherwise the one with the most left to use.
 */
export function pickAgent({ installed, current = '', preferred = '', quotas = [], failed = '', signIns = {} }) {
  const usable = installed.filter((id) => id !== failed && signIns[id] !== false)
  const pool = usable.length ? usable : installed
  if (!pool.length) return ''
  const left = (id) => {
    const windows = quotas.find((q) => q.agentId === id && q.status !== 'error')?.windows ?? []
    const values = windows.map((w) => w.remainingPercent).filter((v) => typeof v === 'number')
    return values.length ? Math.min(...values) : null
  }
  const spent = (id) => (left(id) ?? 100) <= 3
  for (const id of [current, preferred]) if (id && pool.includes(id) && !spent(id)) return id
  // Unknown is treated as half full: API keys have no quota to read.
  return [...pool].sort((a, b) => (left(b) ?? 50) - (left(a) ?? 50))[0]
}
