import type { CustomMcpPlugin, MarketplaceOrigin, MarketplacePlatformItem, McpCatalogItem, WorkbenchProject } from '../types.ts'
import { mcpIdentity } from './mcp-identity.ts'

const HSOCIAL_AUTHOR_RE = /^hsocial(?:\s|$|官方|official|[-_])/i

const VENDOR_AUTHOR_MAP: Record<string, string> = {
  official: 'Model Context Protocol',
  'google.com': 'Google',
  'cloudflare.com': 'Cloudflare',
  'notion.com': 'Notion',
  'linear.app': 'Linear',
  getsentry: 'Sentry',
  'sentry.io': 'Sentry',
  stripe: 'Stripe',
  'stripe.com': 'Stripe',
  vercel: 'Vercel',
  'vercel.com': 'Vercel',
  figma: 'Figma',
  'figma.com': 'Figma',
  supabase: 'Supabase',
  'supabase.com': 'Supabase',
}

export function normalizeMarketplaceOrigin(raw?: string | null): MarketplaceOrigin | null {
  const v = String(raw || '').trim().toLowerCase()
  if (v === 'hsocial' || v === 'first_party' || v === 'first-party' || v === 'self_official') return 'hsocial'
  if (v === 'vendor' || v === 'third_party' || v === 'third-party' || v === 'official_vendor' || v === 'partner') return 'vendor'
  if (v === 'local' || v === 'project' || v === 'custom' || v === 'self' || v === 'user') return 'local'
  return null
}

export function isHsocialAuthor(author?: string | null, enAuthor?: string | null): boolean {
  const a = String(author || '').trim()
  const ea = String(enAuthor || '').trim()
  return HSOCIAL_AUTHOR_RE.test(a) || HSOCIAL_AUTHOR_RE.test(ea)
}

export function normalizeVendorAuthor(author?: string | null): string {
  const raw = String(author || '').trim()
  if (!raw) return 'Official'
  return VENDOR_AUTHOR_MAP[raw.toLowerCase()] ?? raw
}

export function classifyMarketplaceItem(
  item: Pick<MarketplacePlatformItem, 'origin' | 'author' | 'enAuthor' | 'builtin' | 'hasRemotePackage' | 'kind'>,
): MarketplaceOrigin {
  const explicit = normalizeMarketplaceOrigin(item.origin)
  if (explicit) return explicit
  if (item.builtin) return 'hsocial'
  if (isHsocialAuthor(item.author, item.enAuthor)) return 'hsocial'
  if (item.hasRemotePackage) return 'vendor'
  return 'local'
}

export function classifyMcpCatalogItem(
  item: Pick<McpCatalogItem, 'origin' | 'author'>,
): MarketplaceOrigin {
  const explicit = normalizeMarketplaceOrigin(item.origin)
  if (explicit) return explicit
  if (isHsocialAuthor(item.author)) return 'hsocial'
  return 'vendor'
}

export function classifyInstalledMcp(
  server: Pick<CustomMcpPlugin, 'catalogId' | 'url' | 'command' | 'args'>,
  catalog: McpCatalogItem[],
): { origin: MarketplaceOrigin; matchedCatalog: McpCatalogItem | null } {
  if (server.catalogId) {
    const byId = catalog.find((item) => item.id === server.catalogId)
    if (byId) {
      return { origin: classifyMcpCatalogItem(byId), matchedCatalog: byId }
    }
  }
  const serverKey = mcpIdentity({
    url: server.url || '',
    command: server.command || '',
    args: server.args || [],
  })
  const byIdentity = catalog.find(
    (item) =>
      mcpIdentity({
        url: item.url || '',
        command: item.command || '',
        args: item.args || [],
      }) === serverKey,
  )
  if (byIdentity) {
    return { origin: classifyMcpCatalogItem(byIdentity), matchedCatalog: byIdentity }
  }
  return { origin: 'local', matchedCatalog: null }
}

function normalizePathPrefix(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/\/+$/, '')
}

function pathTokenInside(token: string, projectPath: string): boolean {
  const normProj = normalizePathPrefix(projectPath)
  if (!normProj || normProj.length < 2) return false
  const normTok = normalizePathPrefix(String(token || '').trim())
  if (!normTok) return false
  if (normTok === normProj || normTok.startsWith(`${normProj}/`)) return true
  // Handle --flag=/path/to/project/file style arguments
  const eq = normTok.indexOf('=')
  if (eq > 0) {
    const rhs = normTok.slice(eq + 1)
    if (rhs === normProj || rhs.startsWith(`${normProj}/`)) return true
  }
  return false
}

export function detectLinkedProject(
  server: Pick<CustomMcpPlugin, 'projects' | 'command' | 'args'>,
  projects: Array<Pick<WorkbenchProject, 'id' | 'name' | 'path'>>,
): Pick<WorkbenchProject, 'id' | 'name' | 'path'> | null {
  if (!projects.length) return null
  if (Array.isArray(server.projects) && server.projects.length > 0) {
    for (const pid of server.projects) {
      const found = projects.find((p) => p.id === pid)
      if (found) return found
    }
  }
  const tokens = [server.command || '', ...(server.args || [])]
  const sorted = [...projects].sort((a, b) => normalizePathPrefix(b.path).length - normalizePathPrefix(a.path).length)
  for (const proj of sorted) {
    if (tokens.some((tok) => pathTokenInside(tok, proj.path))) {
      return proj
    }
  }
  return null
}
