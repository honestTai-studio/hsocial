/**
 * What a catalogue entry really is, whatever name or version it carries: its address or its package.
 * Options are left out on purpose, so a server the user already runs with its own settings counts as added.
 */
export function mcpIdentity({ url = '', command = '', args = [] }: { url?: string; command?: string; args?: string[] }): string {
  const target = url || (args.includes('mcp-remote') ? args.find((arg) => /^https?:\/\//i.test(arg)) : '')
  if (target) return `url:${target.toLowerCase().replace(/\/+$/, '')}`
  const program = command.split(/[\\/]/).pop()!.replace(/\.(?:cmd|exe)$/i, '').toLowerCase()
  if (['npx', 'bunx', 'pnpx', 'uvx', 'pipx'].includes(program)) {
    const pkg = args.find((arg) => !arg.startsWith('-') && !['run', 'dlx', 'exec'].includes(arg)) ?? ''
    return `pkg:${pkg.replace(/(.)@[^/@]*$/, '$1').toLowerCase()}`
  }
  return `run:${program} ${args.join(' ')}`.trim()
}

/** One card per server, first entry wins, marked as added when the machine already has it. */
export function uniqueCatalog<T extends { id: string; url?: string; command: string; args: string[]; installed: boolean }>(
  items: T[],
  added: { catalogId?: string | null; url?: string; command: string; args: string[] }[],
): T[] {
  const have = new Set(added.map(mcpIdentity))
  const ids = new Set(added.map((item) => item.catalogId).filter(Boolean))
  const cards = new Map<string, T>()
  for (const item of items) {
    const key = mcpIdentity(item)
    const installed = item.installed || have.has(key) || ids.has(item.id)
    if (!cards.has(key)) cards.set(key, { ...item, installed })
  }
  return [...cards.values()]
}
