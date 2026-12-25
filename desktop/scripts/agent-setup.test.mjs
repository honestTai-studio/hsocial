import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { AgentLogin, readPrompt } from '../bridge/agent-login.mjs'
import { createAgentLogin, readAccountLabel } from '../bridge/agent-signin.mjs'
import { runCodexServer } from '../bridge/codex-app-server.mjs'
import { MemoryStore } from '../bridge/memory-store.mjs'
import { pickModel, ProviderSwitch } from '../bridge/provider-switch.mjs'

const temp = async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hs-setup-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}
const json = (body, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })

test('a relay works from its bare address: path, model and switch are found', async (t) => {
  const dir = await temp(t), before = process.env.CODEX_HOME
  process.env.CODEX_HOME = join(dir, 'codex')
  t.after(() => { if (before === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = before })
  const asked = []
  const svc = new ProviderSwitch({ dir: join(dir, 'p'), ccSwitchDb: join(dir, 'none'), fetchImpl: async (url) => {
    asked.push(url)
    return url === 'https://api.relay.test/v1/models' ? json({ data: [{ id: 'gpt-5.4-mini' }, { id: 'gpt-image-2' }, { id: 'gpt-5.4' }, { id: 'claude-x' }] }) : json('<html>', url.endsWith('/models') ? 404 : 200)
  } })
  const state = await svc.connect('codex', { base: 'https://api.relay.test', key: 'k-1234' })
  assert.deepEqual(asked, ['https://api.relay.test/models', 'https://api.relay.test/v1/models'])
  const { current, items } = state.agents.codex
  assert.equal(items.length, 1)
  assert.equal(current, items[0].id)
  assert.deepEqual([items[0].name, items[0].base, items[0].models], ['relay.test', 'https://api.relay.test/v1', 'gpt-5.4'])
  assert.ok(!JSON.stringify(state).includes('k-1234'))
  assert.equal((await svc.card('codex', 'live')).key, 'k-1234')
  // Claude Code adds /v1 by itself, so the same relay is stored without it.
  assert.equal((await svc.test('claude-code', { base: 'https://api.relay.test/v1', key: 'k' })).base, 'https://api.relay.test')
})

test('a copied provider keeps the main model, and nothing but model names besides', async (t) => {
  const dir = await temp(t), before = process.env.CLAUDE_CONFIG_DIR
  t.after(() => { if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = before })
  const make = (name) => { process.env.CLAUDE_CONFIG_DIR = join(dir, name); return new ProviderSwitch({ dir: join(dir, `${name}-p`), ccSwitchDb: join(dir, 'none'), fetchImpl: async () => json({ data: [{ id: 'm' }] }) }) }
  const read = async (name) => JSON.parse(await readFile(join(dir, name, 'settings.json'), 'utf8')).env
  const env = { ANTHROPIC_BASE_URL: 'https://r.test', ANTHROPIC_AUTH_TOKEN: 'k', ANTHROPIC_MODEL: 'main', ANTHROPIC_DEFAULT_OPUS_MODEL: 'big', ANTHROPIC_CUSTOM_HEADERS: 'x: secret' }
  await mkdir(join(dir, 'a'), { recursive: true })
  await writeFile(join(dir, 'a', 'settings.json'), JSON.stringify({ env }))
  const card = await make('a').card('claude-code', 'live')
  assert.deepEqual(card.env, { ANTHROPIC_MODEL: 'main' })
  await make('b').connect('claude-code', { ...card, env: { ...card.env, NODE_OPTIONS: '--x', ANTHROPIC_CUSTOM_HEADERS: 'y' } })
  const got = await read('b')
  assert.deepEqual([got.ANTHROPIC_MODEL, got.ANTHROPIC_DEFAULT_OPUS_MODEL, got.NODE_OPTIONS, got.ANTHROPIC_CUSTOM_HEADERS], ['main', 'big', undefined, undefined])
})

test('a relay that rejects the key, or answers with a web page, is not connected', async (t) => {
  const dir = await temp(t)
  const make = (fetchImpl) => new ProviderSwitch({ dir, ccSwitchDb: join(dir, 'none'), fetchImpl })
  await assert.rejects(make(async () => json({}, 401)).connect('codex', { base: 'https://a.test', key: 'k' }), /不接受这个 Key/)
  await assert.rejects(make(async () => json('<html>')).connect('codex', { base: 'https://a.test', key: 'k' }), /请填写模型名/)
  await assert.rejects(make(async () => { throw new Error('x') }).connect('codex', { base: 'https://a.test', key: 'k' }), /连不上/)
})

test('the newest model of the agent’s own family is chosen', () => {
  assert.equal(pickModel('codex', ['claude-opus', 'gpt-5.5', 'openai/gpt-6.3', 'gpt-6.3-mini']), 'openai/gpt-6.3')
  assert.equal(pickModel('kimi', ['a', 'kimi-k3', 'k3.1-pro']), 'k3.1-pro')
  assert.equal(pickModel('opencode', ['first', 'second']), 'first')
  assert.equal(pickModel('codex', []), '')
})

test('sign-in pages and codes are read from what the official commands print', () => {
  assert.deepEqual(readPrompt('1. Open this link\n   \x1b[94mhttps://auth.openai.com/codex/device\x1b[0m\n2. Enter this one-time code \x1b[90m(expires)\x1b[0m\n   \x1b[94mABCD-12345\x1b[0m\n'),
    { url: 'https://auth.openai.com/codex/device', code: 'ABCD-12345' })
  assert.equal(readPrompt('see https://evil.example/claude.ai and https://claude.ai.evil.example/x').url, null)
  assert.equal(readPrompt('visit:\nhttps://claude.ai/oauth/authorize?code=true&x=1\nPaste code here').url, 'https://claude.ai/oauth/authorize?code=true&x=1')
})

function fakeChild() {
  const child = new EventEmitter()
  Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null, killed: 0 })
  child.kill = () => { child.killed += 1 }
  child.end = (code) => { child.exitCode = code; child.emit('close', code) }
  return child
}

test('signing in: the pasted code reaches the command, and only a real sign-in counts', async () => {
  let child, signed = false
  const done = []
  const login = new AgentLogin({
    resolveBinary: async () => '/bin/claude', signedIn: async () => signed, accountLabel: async () => 'alice@example.com', onSignedIn: async (id) => done.push(id),
    spawn: (_bin, args) => { child = fakeChild(); child.args = args; setTimeout(() => child.stdout.write('https://claude.ai/oauth/authorize?a=1\nPaste code: '), 10); return child },
  })
  await assert.rejects(login.start('gemini'), /API Key/)
  const first = await login.start('claude-code')
  assert.deepEqual([first.state, first.paste, first.url], ['waiting', true, 'https://claude.ai/oauth/authorize?a=1'])
  assert.throws(() => login.submit('claude-code', 'two words'), /不完整/)
  login.submit('claude-code', ' code#1 ')
  assert.equal(String(child.stdin.read()), 'code#1\n')
  child.end(0) // the command ended well but nothing was saved
  await new Promise((r) => setTimeout(r, 10))
  assert.equal((await login.status('claude-code')).state, 'error')
  assert.deepEqual(done, [])

  signed = true
  await login.start('claude-code')
  child.end(0)
  await new Promise((r) => setTimeout(r, 10))
  const last = await login.status('claude-code')
  assert.deepEqual([last.state, last.url, last.signedIn, last.account, done], ['done', null, true, 'alice@example.com', ['claude-code']])

  await login.start('codex', { remote: true })
  assert.deepEqual(child.args, ['login', '--device-auth'])
  assert.equal(login.cancel('codex').state, 'idle')
  assert.equal(child.killed, 1)
})

test('readAccountLabel extracts safe non-secret account identifiers for Antigravity, Claude, and Codex', async (t) => {
  const dir = await temp(t)
  await writeFile(join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'claude@example.com' } }))
  await mkdir(join(dir, '.codex'), { recursive: true })
  const jwtPayload = Buffer.from(JSON.stringify({ email: 'codex@example.com' })).toString('base64url')
  await writeFile(join(dir, '.codex', 'auth.json'), JSON.stringify({ tokens: { id_token: `hdr.${jwtPayload}.sig`, access_token: 'secret-never-returned' } }))
  await mkdir(join(dir, 'Library', 'Application Support', 'Antigravity'), { recursive: true })
  await writeFile(join(dir, 'Library', 'Application Support', 'Antigravity', 'app_storage.json'), JSON.stringify({ 'agy.onboarding.lastLoginUsername': 'agy@gmail.com' }))
  await mkdir(join(dir, 'AppData', 'Roaming', 'Antigravity'), { recursive: true })
  await writeFile(join(dir, 'AppData', 'Roaming', 'Antigravity', 'app_storage.json'), JSON.stringify({ 'agy.onboarding.lastLoginUsername': 'winagy@gmail.com' }))

  assert.equal(await readAccountLabel('claude-code', { home: dir, env: {} }), 'claude@example.com')
  assert.equal(await readAccountLabel('codex', { home: dir, env: {} }), 'codex@example.com')
  assert.equal(await readAccountLabel('antigravity', { home: dir, env: {}, platform: 'darwin' }), 'agy@gmail.com')
  assert.equal(await readAccountLabel('antigravity', { home: dir, env: {}, platform: 'win32' }), 'winagy@gmail.com')
  assert.equal(await readAccountLabel('kimi', { home: dir, env: {} }), null)

  let quotaCalls = 0
  let quotaStatus = 'ok'
  const agyLogin = createAgentLogin({
    acpHost: { agentBinary: () => '/fake/agy', spawnAgent: () => fakeChild(), onAgentConfigChanged() {} },
    providerSwitch: { active: async () => false, use: async () => {} },
    getQuotaReader: () => ({
      invalidate() {},
      async readAntigravity() { quotaCalls += 1; return { agentId: 'antigravity', status: quotaStatus } },
    }),
  })
  const st1 = await agyLogin.status('antigravity')
  assert.equal(st1.signedIn, true)
  assert.equal(quotaCalls, 1)
  quotaStatus = 'needs_login'
  const st2 = await agyLogin.status('antigravity')
  assert.equal(st2.signedIn, false)
  assert.equal(st2.account, null)
})

test('memory: shared, deduplicated, scoped to a project, never a secret', async (t) => {
  const dir = await temp(t)
  const a = await new MemoryStore({ dir }).init(), b = await new MemoryStore({ dir }).init()
  await a.save({ text: ' 默认用\n中文回复 ' })
  await b.save({ text: '用 pnpm', projectId: 'p1' })
  const { items } = await a.save({ text: '默认用 中文回复' })
  assert.equal(items.length, 2)
  assert.match(a.forPrompt(), /默认用 中文回复/)
  assert.doesNotMatch(a.forPrompt('p2'), /pnpm/)
  assert.match(a.forPrompt('p1'), /中文回复[\s\S]*pnpm/)
  assert.throws(() => a.save({ text: '' }), /请写下/)
  assert.throws(() => a.save({ text: `我的 key 是 sk-${'a1B2'.repeat(12)}` }), /密钥/)
  await a.enable(false)
  assert.equal(a.forPrompt('p1'), '')
  // Windows has no such permission bits; the file is private there because the user's folder is.
  if (process.platform !== 'win32') assert.equal((await stat(join(dir, 'memory.json'))).mode & 0o777, 0o600)
  assert.equal(JSON.parse(await readFile(join(dir, 'memory.json'), 'utf8')).items.length, 2)
})

test('Codex: a message joins the running turn; one that comes too late goes back to the queue', async () => {
  const child = fakeChild(), sent = []
  let steer
  child.stdin.on('data', (d) => { for (const line of String(d).trim().split('\n')) {
    const m = JSON.parse(line); sent.push(m)
    const reply = (result, error) => child.stdout.write(`${JSON.stringify({ id: m.id, result, error })}\n`)
    if (m.id === 1) reply({})
    if (m.id === 2) reply({ thread: { id: 't' }, cwd: process.cwd(), sandbox: { type: 'dangerFullAccess' } })
    if (m.id === 3) reply({ turn: { id: 'u' } })
    if (m.method === 'turn/steer') m.params.input[0].text === 'late' ? null : m.params.input[0].text === 'no' ? reply(undefined, { message: 'turn is over' }) : reply({ turnId: 'u' })
  } })
  const run = runCodexServer(child, { cwd: process.cwd(), sandbox: 'danger-full-access', prompt: 'x', onEvent() {}, approve: async () => false, abortCallbacks: [], onSteerable: (fn) => { steer = fn } })
  while (!steer) await new Promise((r) => setTimeout(r, 5))
  assert.equal(await steer('also this'), 'accepted')
  assert.deepEqual(sent.at(-1).params, { threadId: 't', expectedTurnId: 'u', input: [{ type: 'text', text: 'also this' }] })
  assert.equal(await steer('no'), 'deferred')
  const late = steer('late')
  child.stdout.write(`${JSON.stringify({ method: 'turn/completed', params: { threadId: 't', turn: { id: 'u', status: 'completed' } } })}\n`)
  await run
  assert.equal(await late, 'deferred')
  assert.equal(await steer('after'), 'deferred')
})
