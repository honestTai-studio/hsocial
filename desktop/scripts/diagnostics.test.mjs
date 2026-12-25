import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { appendCrashLine } from '../bridge/crash-guard.mjs'
import { DiagnosticsManager, sanitizeDiagnosticText } from '../bridge/diagnostics.mjs'

function makeTempHome() {
  return mkdtempSync(join(tmpdir(), 'hsocial-diag-test-'))
}

function makeFakeSpawn(responses) {
  let idx = 0
  const calls = []
  const spawnImpl = (cmd, args) => {
    const spec = responses[Math.min(idx++, responses.length - 1)]
    const child = new EventEmitter()
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = () => {}
    let stdinData = ''
    child.stdin.on('data', (chunk) => { stdinData += chunk.toString('utf8') })
    child.stdin.on('finish', () => {
      calls.push({ cmd, args, stdin: stdinData })
      setImmediate(() => {
        if (spec.error) {
          child.emit('error', spec.error)
          return
        }
        if (spec.stdout) child.stdout.write(spec.stdout)
        if (spec.stderr) child.stderr.write(spec.stderr)
        child.stdout.end()
        child.stderr.end()
        child.emit('close', spec.code ?? 0)
      })
    })
    return child
  }
  return { spawnImpl, calls }
}

test('sanitizeDiagnosticText redacts secrets, home paths, emails, proxy credentials, and private IPs', () => {
  const input = [
    'Error at /Users/alice/Documents/secret-proj/app.ts:42',
    'Win path: C:\\Users\\carol\\AppData\\hsocial.json',
    'Linux path: /home/bob/.hsocial/config.toml',
    'Key: sk-proj-abcdefghijklmnopqrstuvwxyz123456',
    'GitHub: ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
    'Header: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def',
    'Proxy: http://myuser:mypassword@192.168.1.42:7897',
    'Contact: alice@example.com on 10.20.30.40',
  ].join('\n')

  const { text, stats } = sanitizeDiagnosticText(input, { home: '/Users/alice' })
  assert.ok(!text.includes('alice'), 'username leaked')
  assert.ok(!text.includes('carol'), 'windows username leaked')
  assert.ok(!text.includes('bob'), 'linux username leaked')
  assert.ok(!text.includes('sk-proj-'), 'API key leaked')
  assert.ok(!text.includes('ghp_'), 'GitHub token leaked')
  assert.ok(!text.includes('eyJhbGci'), 'Bearer token leaked')
  assert.ok(!text.includes('mypassword'), 'proxy password leaked')
  assert.ok(!text.includes('192.168.1.42'), 'private IP leaked')
  assert.ok(!text.includes('10.20.30.40'), 'private IP leaked')
  assert.ok(!text.includes('alice@example.com'), 'email leaked')
  assert.ok(text.includes('<HOME>'))
  assert.ok(text.includes('[REDACTED]'))
  assert.ok(stats.pathsScrubbed >= 3)
  assert.ok(stats.secretsScrubbed >= 5)
})

test('appendCrashLine enforces 0600 permissions, skips symlinks, and rotates past 256 KiB', () => {
  const home = makeTempHome()
  try {
    const dir = join(home, 'state', 'crash-reports')
    const file = join(dir, 'test.jsonl')
    appendCrashLine(file, JSON.stringify({ id: '1', msg: 'first' }))
    if (process.platform !== 'win32') {
      const mode = statSync(file).mode & 0o777
      assert.equal(mode, 0o600)
    }

    // Symlink target must never be overwritten
    const victim = join(home, 'victim.txt')
    writeFileSync(victim, 'untouched', 'utf8')
    const link = join(dir, 'symlink.jsonl')
    symlinkSync(victim, link)
    appendCrashLine(link, 'malicious-line')
    assert.equal(readFileSync(victim, 'utf8'), 'untouched')

    // Rotation at >256 KiB
    writeFileSync(file, 'x'.repeat(270 * 1024), 'utf8')
    appendCrashLine(file, 'fresh-line')
    const content = readFileSync(file, 'utf8')
    assert.equal(content, 'fresh-line\n')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('DiagnosticsManager collects, merges, filters, paginates, acknowledges, and clears crash logs', async () => {
  const home = makeTempHome()
  try {
    const mgr = new DiagnosticsManager({ homeDir: home })
    const now = Date.now()
    const crashDir = join(home, 'state', 'crash-reports')
    mkdirSync(crashDir, { recursive: true, mode: 0o700 })

    // Seed native + bridge + legacy bridge entries
    writeFileSync(
      join(crashDir, 'native-panics.jsonl'),
      `${JSON.stringify({
        id: 'nat_1',
        at: new Date(now - 5000).toISOString(),
        layer: 'native',
        kind: 'rust_panic',
        title: 'panic at /Users/alice/lib.rs:10',
        message: 'panic at /Users/alice/lib.rs:10',
        stack: 'stack trace token=sk-ant-1234567890abcdef123456',
      })}\n`,
      'utf8',
    )
    writeFileSync(
      join(crashDir, 'bridge-crashes.jsonl'),
      `${JSON.stringify({
        id: 'br_1',
        at: new Date(now - 10_000).toISOString(),
        layer: 'bridge',
        kind: 'unhandledRejection',
        title: 'ECONNRESET',
        message: 'ECONNRESET',
        stack: 'Error: ECONNRESET',
      })}\n`,
      'utf8',
    )
    writeFileSync(
      join(home, 'state', 'bridge-errors.log'),
      `${new Date(now - 20_000).toISOString()} LegacyError: socket hang up\n`,
      'utf8',
    )

    // Record UI error + test burst throttle and dedupe
    const r1 = mgr.recordUiError({ kind: 'errorBoundary', title: 'Render boom', message: 'Cannot read x', stack: 'at /Users/alice/App.tsx:1' })
    assert.equal(r1.recorded, true)
    const rBurst = mgr.recordUiError({ kind: 'error', title: 'Too fast', message: 'burst' })
    assert.equal(rBurst.throttled, true)

    // List all, pageSize=2
    const page1 = await mgr.listCrashLogs({ layer: 'all', page: 1, pageSize: 2 })
    assert.equal(page1.total, 4)
    assert.equal(page1.totalPages, 2)
    assert.equal(page1.items.length, 2)
    assert.deepEqual(page1.counts, { all: 4, ui: 1, bridge: 2, native: 1 })
    assert.ok(page1.unacknowledgedCrash, 'severe crash should surface as unacknowledged')
    assert.equal(page1.items[0].layer, 'ui')
    assert.ok(!page1.items[0].stack.includes('/Users/alice'))

    // Layer filter
    const nativeOnly = await mgr.listCrashLogs({ layer: 'native', page: 1, pageSize: 10 })
    assert.equal(nativeOnly.total, 1)
    assert.ok(!nativeOnly.items[0].stack.includes('sk-ant-'))

    // Acknowledge clears banner
    await mgr.acknowledgeCrashNotice()
    const afterAck = await mgr.listCrashLogs({ layer: 'all', page: 1, pageSize: 10 })
    assert.equal(afterAck.unacknowledgedCrash, null)

    // Clear logs wipes files
    await mgr.clearCrashLogs()
    const afterClear = await mgr.listCrashLogs({ layer: 'all', page: 1, pageSize: 10 })
    assert.equal(afterClear.total, 0)
    assert.equal(lstatSync(join(home, 'state', 'crash-ack.json')).isFile(), true)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('DiagnosticsManager builds redacted preview & handles URL truncation and gh auth status', async () => {
  const home = makeTempHome()
  try {
    const mgrAuth = new DiagnosticsManager({
      homeDir: home,
      execFileImpl: async () => ({
        stdout: 'github.com\n  ✓ Logged in to github.com account honestTai (keyring)\n',
        stderr: '',
      }),
    })
    const statusOk = await mgrAuth.getGhStatus()
    assert.deepEqual(statusOk, { installed: true, authenticated: true, account: 'honestTai' })

    const mgrMissing = new DiagnosticsManager({
      homeDir: home,
      execFileImpl: async () => {
        const e = new Error('not found')
        e.code = 'ENOENT'
        throw e
      },
    })
    assert.deepEqual(await mgrMissing.getGhStatus(), { installed: false, authenticated: false, account: null })

    mgrAuth.recordUiError({
      kind: 'error',
      title: 'Token leak test',
      message: 'Bearer secret_token_1234567890 at /Users/alice/foo',
      stack: 'stack /Users/alice/foo',
    })

    const preview = await mgrAuth.buildIssuePreview({
      kind: 'crash',
      title: 'Crashed on /Users/alice/repo',
      description: 'My key sk-proj-1234567890abcdefghijklmnop failed',
      includeEnv: true,
      includeCrashes: true,
      includeSession: true,
      includeDoctor: true,
      sessionInfo: { sessionId: 'sess_123', remoteSessionId: 'cli_999', agentId: 'claude-code', modelId: 'claude-sonnet' },
      doctorChecks: [{ name: 'node', ok: true }],
      appVersion: '0.7.1',
      agents: [{ id: 'claude-code', name: 'Claude Code', installed: true, installedVersion: '2.1.0' }],
    })
    assert.equal(preview.repo, 'honestTai/hsocial')
    assert.ok(preview.title.startsWith('[Crash] '))
    assert.ok(!preview.body.includes('/Users/alice'))
    assert.ok(!preview.body.includes('sk-proj-'))
    assert.ok(!preview.body.includes('secret_token_1234567890'))
    assert.ok(preview.body.includes('sess_123'))
    assert.ok(preview.body.includes('cli_999'))
    assert.equal(preview.attachedCrashCount, 1)
    assert.equal(preview.truncatedForUrl, false)
    assert.ok(preview.webUrl.startsWith('https://github.com/honestTai/hsocial/issues/new?'))

    const longPreview = await mgrAuth.buildIssuePreview({
      kind: 'bug',
      title: 'Long log',
      description: 'A'.repeat(5500),
      includeCrashes: false,
    })
    assert.equal(longPreview.truncatedForUrl, true)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('DiagnosticsManager.submitViaGh requires confirm=true and falls back if repo labels are absent', async () => {
  const home = makeTempHome()
  try {
    const { spawnImpl, calls } = makeFakeSpawn([
      { code: 1, stderr: "could not add label: 'crash' not found" },
      { code: 0, stdout: 'https://github.com/honestTai/hsocial/issues/42\n' },
    ])
    const mgr = new DiagnosticsManager({ homeDir: home, spawnImpl })

    await assert.rejects(
      () => mgr.submitViaGh({ title: '[Bug] test', body: 'details', confirm: false }),
      (err) => err.code === 'CONFIRM_REQUIRED',
    )
    assert.equal(calls.length, 0)

    const result = await mgr.submitViaGh({
      title: '[Crash] Crash at /Users/alice/app',
      body: 'Body with key sk-proj-abcdefghijklmnopqrstuvwxyz12345',
      labels: ['bug', 'crash'],
      confirm: true,
    })
    assert.deepEqual(result, {
      ok: true,
      url: 'https://github.com/honestTai/hsocial/issues/42',
      number: 42,
    })
    assert.equal(calls.length, 2, 'should retry once without labels when label is missing')
    assert.ok(calls[0].args.includes('--label'))
    assert.ok(!calls[1].args.includes('--label'))
    assert.ok(!calls[1].stdin.includes('sk-proj-'), 'stdin body must be redacted')
    assert.ok(!calls[1].args.join(' ').includes('/Users/alice'), 'title arg must be redacted')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
