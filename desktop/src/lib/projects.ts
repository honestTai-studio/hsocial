export interface ProjectItem {
  id: string
  name: string
  description?: string
  createdAt: string
  updatedAt: string
}

const PROJECTS_KEY = 'hsocial-projects-v1'
const SESSION_PROJECTS_KEY = 'hsocial-session-projects-v1'

export function loadProjects(): ProjectItem[] {
  try {
    const raw = localStorage.getItem(PROJECTS_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((item): item is ProjectItem => Boolean(item && typeof item.id === 'string' && typeof item.name === 'string' && item.name.trim()))
      .map((item) => ({
        id: item.id,
        name: item.name.trim().slice(0, 60),
        description: typeof item.description === 'string' ? item.description.trim().slice(0, 240) : undefined,
        createdAt: typeof item.createdAt === 'string' ? item.createdAt : new Date().toISOString(),
        updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : new Date().toISOString(),
      }))
  } catch {
    return []
  }
}

export function saveProjects(items: ProjectItem[]): void {
  try {
    localStorage.setItem(PROJECTS_KEY, JSON.stringify(items.slice(0, 100)))
  } catch {}
}

export function loadSessionProjectMap(): Record<string, string> {
  try {
    const raw = localStorage.getItem(SESSION_PROJECTS_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof k === 'string' && typeof v === 'string' && v) {
        out[k] = v
      }
    }
    return out
  } catch {
    return {}
  }
}

export function saveSessionProjectMap(map: Record<string, string>): void {
  try {
    localStorage.setItem(SESSION_PROJECTS_KEY, JSON.stringify(map))
  } catch {}
}

export function createProjectRecord(name: string, description?: string): ProjectItem {
  const now = new Date().toISOString()
  const rand = Math.random().toString(36).slice(2, 8)
  return {
    id: `proj_${Date.now().toString(36)}_${rand}`,
    name: name.trim().slice(0, 60),
    ...(description?.trim() ? { description: description.trim().slice(0, 240) } : {}),
    createdAt: now,
    updatedAt: now,
  }
}
