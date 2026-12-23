const SHELLS = new Set(['bash', 'sh', 'zsh', 'shell', 'console', 'shellsession', 'terminal'])
const WINDOWS_SHELLS = new Set(['powershell', 'pwsh', 'ps1', 'shell', 'console', 'terminal'])

/** The script behind a code block's Run button, or null when the block is not a command for this system. */
export function runnableCommand(lang: string | undefined, content: string, windows = false): string | null {
  if (!(windows ? WINDOWS_SHELLS : SHELLS).has(String(lang || '').toLowerCase())) return null
  const lines = content.split('\n')
  // In a pasted session only the lines after a prompt are commands; the rest is output.
  const prompt = windows ? /^\s*(?:PS [^>\n]*)?>\s+/ : /^\s*\$\s+/
  const typed = lines.filter((line) => prompt.test(line))
  // A command continued over several lines cannot be told apart from its output.
  if (typed.some((line) => /[\\`]\s*$/.test(line))) return null
  const script = (typed.length ? typed.map((line) => line.replace(prompt, '')).join('\n') : content).trim()
  return script || null
}
