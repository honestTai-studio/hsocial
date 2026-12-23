import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { describe, expect, it } from 'vitest'
import { appBundleOf, launchQuietly } from '../src/browser/quiet-launch.js'

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

describe('starting headless Chrome without a Dock icon', () => {
  it('only takes over the main program of a macOS app', () => {
    expect(appBundleOf(CHROME, 'darwin')).toBe('/Applications/Google Chrome.app')
    expect(appBundleOf('/Applications/Google Chrome.app/Contents/MacOS/wrapper', 'darwin')).toBeNull()
    expect(appBundleOf('/opt/homebrew/bin/chromium', 'darwin')).toBeNull()
    expect(appBundleOf(CHROME, 'linux')).toBeNull()
  })

  it('falls back to an ordinary start when the system cannot do it', async () => {
    for (const out of ['', 'unsupported', 'failed', '0', '-1', '1']) {
      expect(await launchQuietly(CHROME, [], async () => out, 'darwin')).toBeNull()
    }
    let asked = false
    expect(await launchQuietly('/usr/bin/google-chrome', [], async () => { asked = true; return '42' }, 'linux')).toBeNull()
    expect(asked).toBe(false)
  })

  it.skipIf(process.platform === 'win32')('passes the arguments on and notices when the process ends', async () => {
    const child = spawn('sleep', ['30'], { stdio: 'ignore' })
    let seen: unknown
    const proc = await launchQuietly(CHROME, ['--headless=new', 'about:blank'], async (app, args) => { seen = [app, args]; return `${child.pid}\n` }, 'darwin')
    expect(seen).toEqual(['/Applications/Google Chrome.app', ['--headless=new', 'about:blank']])
    expect(proc?.pid).toBe(child.pid)
    expect(proc?.exitCode).toBeNull()
    const ended = once(proc as never, 'exit')
    proc?.kill('SIGTERM')
    await ended
    expect(proc?.exitCode).toBe(0)
  })
})
