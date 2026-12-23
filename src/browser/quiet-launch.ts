import { type ChildProcess, execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { basename } from 'node:path'

/** What the browser manager needs from Chrome, whether or not it is our child. */
export type ManagedProcess = Pick<ChildProcess, 'pid' | 'exitCode' | 'signalCode' | 'stderr' | 'once' | 'off' | 'kill' | 'unref'>

// macOS gives every directly spawned Chrome a Dock icon, and headless mode only takes it away about
// half a second later, so each start makes the whole Dock grow and shrink. Starting it through
// NSWorkspace as a UI element keeps it out of the Dock from the beginning. Chrome itself, its
// signature and its sandbox stay untouched.
const LAUNCH_SCRIPT = `
ObjC.import('AppKit')
function run(argv) {
  const config = $.NSWorkspaceOpenConfiguration.configuration
  if (!config.respondsToSelector('_setAdditionalLSOpenOptions:')) return 'unsupported'
  config.createsNewApplicationInstance = true
  config.activates = false
  config.addsToRecentItems = false
  config.arguments = $(argv.slice(1))
  config.performSelectorWithObject('_setAdditionalLSOpenOptions:', $({ _kLSOpenOptionUIElementLaunchKey: true }))
  let out = ''
  $.NSWorkspace.sharedWorkspace.openApplicationAtURLConfigurationCompletionHandler($.NSURL.fileURLWithPath(argv[0]), config, (app) => {
    out = app.isNil() ? 'failed' : String(app.processIdentifier)
  })
  const end = Date.now() + 8000
  while (!out && Date.now() < end) $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.02))
  return out
}`

/** The .app whose main program this is. Null for wrappers, plain binaries and other systems. */
export function appBundleOf(executable: string, platform: NodeJS.Platform = process.platform): string | null {
  if (platform !== 'darwin') return null
  const app = /^(\/.+\.app)\/Contents\/MacOS\/[^/]+$/.exec(executable)?.[1]
  return app && basename(app, '.app') === basename(executable) ? app : null
}

/** A process started by the system instead of by us: no pipes, and its exit has to be polled. */
class SystemStartedProcess extends EventEmitter {
  exitCode: number | null = null
  readonly signalCode = null
  readonly stderr = null

  constructor(readonly pid: number) {
    super()
    const timer = setInterval(() => {
      try {
        process.kill(pid, 0)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ESRCH') return
        clearInterval(timer)
        this.exitCode = 0
        this.emit('exit', 0, null)
      }
    }, 100)
    timer.unref()
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    try {
      return process.kill(this.pid, signal)
    } catch {
      return false
    }
  }

  unref(): void {}
}

function runLauncher(app: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', LAUNCH_SCRIPT, app, ...args], { timeout: 10_000 }, (err, stdout) => resolve(err ? '' : stdout))
  })
}

/** Start a windowless app without a Dock icon. Null means: start it the ordinary way. */
export async function launchQuietly(executable: string, args: string[], launcher = runLauncher, platform: NodeJS.Platform = process.platform): Promise<ManagedProcess | null> {
  const app = appBundleOf(executable, platform)
  if (!app) return null
  const pid = Number((await launcher(app, args)).trim())
  return Number.isInteger(pid) && pid > 1 ? (new SystemStartedProcess(pid) as unknown as ManagedProcess) : null
}
