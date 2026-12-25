import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, beforeEach, test } from 'node:test'
import { parse } from 'smol-toml'

const root = await mkdtemp(join(tmpdir(), 'hsocial-providers-'))
const saved = {}
const ENV = { HOME: root, USERPROFILE: root, HSOCIAL_HOME: join(root, '.hsocial'), CLAUDE_CONFIG_DIR: join(root, '.claude'), CODEX_HOME: join(root, '.codex'), KIMI_CODE_HOME: join(root, '.kimi-code'), XDG_CONFIG_HOME: join(root, '.config') }
before(() => { for (const [k, v] of Object.entries(ENV)) { saved[k] = process.env[k]; process.env[k] = v } })
after(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  await rm(root, { recursive: true, force: true })
})
const { ProviderSwitch } = await import('../bridge/provider-switch.mjs')
const { withCodexProviderModel } = await import('../bridge/acp-host.mjs')

const KEY = 'sk-test-secret-1234', KEY2 = 'sk-test-other-5678'
const path = (...p) => join(root, ...p)
const put = async (file, text) => { await mkdir(dirname(file), { recursive: true }); await writeFile(file, text) }
const read = (...p) => readFile(path(...p), 'utf8')
const readJson = async (...p) => JSON.parse(await read(...p))
let svc, switched
beforeEach(async () => {
  for (const d of ['.hsocial', '.claude', '.codex', '.kimi-code', '.gemini', '.qwen', '.config', '.cc-switch']) await rm(path(d), { recursive: true, force: true })
  switched = []
  svc = new ProviderSwitch({ dir: path('.hsocial', 'providers'), ccSwitchDb: path('.cc-switch', 'cc-switch.db'), onSwitched: async (id) => switched.push(id) })
})
const add = async (agentId, provider) => (await svc.save(agentId, provider)).agents[agentId].items.at(-1)
const claude = (over = {}) => ({ name: 'DeepSeek', base: 'https://api.deepseek.com/anthropic/', key: KEY, models: { sonnet: 'ds', opus: 'ds-pro', haiku: 'ds' }, ...over })

test('Claude Code: switching changes only provider fields and going back restores the login', async () => {
  await put(path('.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['x'] }, env: { FOO: '1' }, model: 'opus', hooks: {} }))
  const item = await add('claude-code', claude())
  let state = (await svc.use('claude-code', item.id)).agents['claude-code']
  assert.equal(state.current, item.id)
  let s = await readJson('.claude', 'settings.json')
  assert.deepEqual(s.env, { FOO: '1', ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic', ANTHROPIC_AUTH_TOKEN: KEY, ANTHROPIC_DEFAULT_SONNET_MODEL: 'ds', ANTHROPIC_DEFAULT_OPUS_MODEL: 'ds-pro', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'ds', ANTHROPIC_DEFAULT_FABLE_MODEL: 'ds-pro' })
  assert.deepEqual([s.permissions, s.model, s.hooks], [{ allow: ['x'] }, 'opus', {}])
  if (process.platform !== 'win32') for (const f of [['.claude', 'settings.json'], ['.hsocial', 'providers', 'providers.json']]) assert.equal((await stat(path(...f))).mode & 0o777, 0o600)

  state = (await svc.use('claude-code', 'official')).agents['claude-code']
  assert.equal(state.current, 'official')
  s = await readJson('.claude', 'settings.json')
  assert.deepEqual(s, { permissions: { allow: ['x'] }, env: { FOO: '1' }, model: 'opus', hooks: {} })
  assert.deepEqual(switched, ['claude-code', 'claude-code'])
})

test('a configuration made elsewhere is kept as a card, with its own extra settings', async () => {
  await put(path('.claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://gw.example', ANTHROPIC_API_KEY: KEY2, ANTHROPIC_CUSTOM_HEADERS: 'X-Team: a', ANTHROPIC_MODEL: 'm1' } }))
  assert.equal((await svc.list()).agents['claude-code'].unsaved, 'gw.example')
  const item = await add('claude-code', claude())
  let state = (await svc.use('claude-code', item.id)).agents['claude-code']
  const kept = state.items.find((x) => x.name === 'gw.example')
  assert.ok(kept)
  assert.ok(!JSON.stringify(state).includes('X-Team'))
  // A new key keeps the headers, new models drop the stale model override.
  await svc.save('claude-code', { ...kept, key: 'sk-rotated-9999', models: { sonnet: 'm2', opus: '', haiku: '' } })
  await svc.use('claude-code', kept.id)
  assert.deepEqual((await readJson('.claude', 'settings.json')).env, { ANTHROPIC_CUSTOM_HEADERS: 'X-Team: a', ANTHROPIC_BASE_URL: 'https://gw.example', ANTHROPIC_API_KEY: 'sk-rotated-9999', ANTHROPIC_DEFAULT_SONNET_MODEL: 'm2' })
})

test('Codex: comments, MCP servers and hand-written providers survive', async () => {
  const original = '# my notes\nmodel = "gpt-5.4" # main\nmodel_provider = "team"\n\n[model_providers.team]\nname = "Team"\nbase_url = "https://team.example/v1"\nenv_key = "TEAM_KEY"\n\n[mcp_servers.a]\ncommand = "x" # keep\nargs = [\n  "one",\n  "two",\n]\n'
  await put(path('.codex', 'config.toml'), original)
  const item = await add('codex', { name: 'Deep "S"', base: 'https://api.deepseek.com', key: KEY, models: 'deepseek-flash' })
  let state = (await svc.use('codex', item.id)).agents.codex
  assert.equal(state.current, item.id)
  let text = await read('.codex', 'config.toml'), c = parse(text)
  assert.deepEqual([c.model, c.model_provider], ['deepseek-flash', 'custom'])
  assert.deepEqual({ ...c.model_providers.custom }, { name: 'Deep "S"', base_url: 'https://api.deepseek.com', wire_api: 'responses', experimental_bearer_token: KEY })
  assert.ok(text.includes('# my notes') && text.includes('command = "x" # keep'))
  const team = state.items.find((x) => x.name === 'Team')
  state = (await svc.use('codex', team.id)).agents.codex
  assert.equal(state.current, team.id)
  c = parse(await read('.codex', 'config.toml'))
  assert.deepEqual([c.model, c.model_provider, c.model_providers.team.env_key, c.model_providers.custom], ['gpt-5.4', 'team', 'TEAM_KEY', undefined])
  await svc.use('codex', 'official')
  c = parse(await read('.codex', 'config.toml'))
  assert.deepEqual([c.model_provider, c.mcp_servers.a.args], [undefined, ['one', 'two']])
  assert.equal(await read('.hsocial', 'providers', 'backup', 'codex-config.toml'), original)
})

test('files we cannot edit safely are left alone', async () => {
  for (const text of ['model = "a"\nmodel_provider = "custom"\nmodel_providers = { custom = { base_url = "https://a.example", experimental_bearer_token = "k" } }\n', 'model = [broken\n']) {
    await put(path('.codex', 'config.toml'), text)
    const item = await add('codex', { name: 'X', base: 'https://x.example', key: KEY, models: 'm' })
    await assert.rejects(svc.use('codex', item.id), /没有改动/)
    assert.equal(await read('.codex', 'config.toml'), text)
  }
  await put(path('real.json'), '{}')
  await mkdir(path('.claude'), { recursive: true })
  await symlink(path('real.json'), path('.claude', 'settings.json')).catch(() => null)
  if (process.platform !== 'win32') {
    const item = await add('claude-code', claude())
    await assert.rejects(svc.use('claude-code', item.id), /符号链接/)
    assert.equal(await read('real.json'), '{}')
  }
})

test('Kimi, Gemini, Qwen and OpenCode go to a provider and back to what was there', async () => {
  const kimi = 'default_model = "kimi-code/k3" # mine\n\n[providers."managed:kimi-code"]\ntype = "kimi"\n\n[models."kimi-code/k3"]\nprovider = "managed:kimi-code"\nmodel = "k3"\nmax_context_size = 1000\n'
  await put(path('.kimi-code', 'config.toml'), kimi)
  await put(path('.gemini', '.env'), '# note\nOTHER=1\n')
  await put(path('.gemini', 'settings.json'), '{"security":{"auth":{"selectedType":"oauth-personal"}}}')
  await put(path('.qwen', 'settings.json'), '{"security":{"auth":{"selectedType":"qwen-oauth"}},"modelProviders":{"openai":[{"id":"mine","envKey":"MINE"}]}}')
  const p = { name: 'P', base: 'https://p.example/v1', key: KEY, models: 'glm-5.4' }
  for (const id of ['kimi', 'gemini', 'qwen', 'opencode']) {
    const item = await add(id, p)
    assert.equal((await svc.use(id, item.id)).agents[id].current, item.id, id)
  }
  const k = parse(await read('.kimi-code', 'config.toml'))
  assert.deepEqual([k.default_model, k.providers.hsocial.api_key, k.models['hsocial/glm-5.4'].model], ['hsocial/glm-5.4', KEY, 'glm-5.4'])
  assert.equal(await read('.gemini', '.env'), `# note\nOTHER=1\nGOOGLE_GEMINI_BASE_URL=https://p.example/v1\nGEMINI_API_KEY=${KEY}\nGEMINI_MODEL=glm-5.4\n`)
  assert.equal((await readJson('.gemini', 'settings.json')).security.auth.selectedType, 'gemini-api-key')
  assert.deepEqual((await readJson('.qwen', 'settings.json')).modelProviders.openai.map((x) => x.id), ['glm-5.4', 'mine'])
  assert.equal((await readJson('.config', 'opencode', 'opencode.json')).model, 'hsocial/glm-5.4')
  for (const id of ['kimi', 'gemini', 'qwen', 'opencode']) assert.equal((await svc.use(id, 'official')).agents[id].current, 'official', id)
  assert.deepEqual(parse(await read('.kimi-code', 'config.toml')), parse(kimi))
  assert.equal(await read('.gemini', '.env'), '# note\nOTHER=1\n')
  assert.equal((await readJson('.gemini', 'settings.json')).security.auth.selectedType, 'oauth-personal')
  assert.deepEqual(await readJson('.qwen', 'settings.json'), { security: { auth: { selectedType: 'qwen-oauth' } }, modelProviders: { openai: [{ id: 'mine', envKey: 'MINE' }] } })
  assert.deepEqual(await readJson('.config', 'opencode', 'opencode.json'), {})
})

test('keys never leave the bridge and only go to the address they were saved with', async () => {
  const calls = []
  svc.fetchImpl = async (url, init) => { calls.push([url, init.headers]); return new Response('{"data":[{"id":"m1"},{"id":"m2"}]}', { status: 200 }) }
  const item = await add('claude-code', claude())
  assert.equal(item.keyTail, '1234')
  assert.ok(!JSON.stringify(await svc.list()).includes(KEY))
  assert.deepEqual((await svc.test('claude-code', { id: item.id })).models, ['m1', 'm2'])
  assert.equal(calls[0][0], 'https://api.deepseek.com/anthropic/v1/models')
  await assert.rejects(svc.test('claude-code', { id: item.id, base: 'https://evil.example' }), /重新填写 API Key/)
  assert.equal(calls.length, 1)
  svc.fetchImpl = async () => new Response('{}', { status: 401 })
  assert.equal((await svc.test('claude-code', { id: item.id })).status, 'auth')
  svc.fetchImpl = async () => { throw new Error(KEY) }
  assert.deepEqual(Object.keys(await svc.test('claude-code', { id: item.id })), ['status', 'ms', 'models'])
})

test('editing, ordering and deleting cards', async () => {
  const a = await add('codex', { name: 'A', base: 'https://a.example/v1', key: KEY, models: 'a' })
  const b = await add('codex', { name: 'B', base: 'https://b.example/v1', key: KEY2, models: 'b' })
  await svc.use('codex', a.id)
  await assert.rejects(svc.remove('codex', a.id), /正在使用/)
  // Saving the card in use rewrites the config at once; an empty key keeps the saved one.
  const state = (await svc.save('codex', { ...a, name: 'A2', models: 'a2', key: '' })).agents.codex
  assert.deepEqual([state.current, state.items.map((x) => x.name)], [a.id, ['A2', 'B']])
  const c = parse(await read('.codex', 'config.toml'))
  assert.deepEqual([c.model, c.model_providers.custom.experimental_bearer_token], ['a2', KEY])
  // A second card with the same address and key but another model is told apart.
  const twin = await add('codex', { name: 'Twin', base: a.base, key: KEY, models: 'big' })
  assert.equal((await svc.use('codex', twin.id)).agents.codex.current, twin.id)
  await svc.remove('codex', a.id)
  await assert.rejects(svc.remove('codex', twin.id), /正在使用/)
  const again = (await svc.save('codex', { ...twin, name: 'A2' })).agents.codex
  assert.equal(again.current, twin.id)
  assert.deepEqual((await svc.move('codex', twin.id, -1)).agents.codex.items.map((x) => x.name), ['A2', 'B'])
  assert.deepEqual((await svc.move('codex', b.id, -1)).agents.codex.items.map((x) => x.name), ['B', 'A2'])
  assert.deepEqual((await svc.remove('codex', b.id)).agents.codex.items.map((x) => x.name), ['A2'])
  for (const [bad, message] of [[{ name: '' }, /名称/], [{ base: 'ftp://x' }, /请求地址/], [{ key: '' }, /API Key/], [{ models: '' }, /模型/], [{ key: 'a\nB=1' }, /换行/]]) {
    await assert.rejects(svc.save('codex', { name: 'N', base: 'https://n.example', key: 'k', models: 'm', ...bad }), message)
  }
  await assert.rejects(svc.use('antigravity', 'official'), /不支持/)
})

test('CC Switch cards are copied once; ones that need routing are skipped', async () => {
  await mkdir(path('.cc-switch'), { recursive: true })
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(path('.cc-switch', 'cc-switch.db'))
  db.exec('CREATE TABLE providers (id TEXT, app_type TEXT, name TEXT, settings_config TEXT, website_url TEXT, category TEXT, sort_index INTEGER, notes TEXT, icon TEXT, meta TEXT)')
  const row = db.prepare('INSERT INTO providers VALUES (?,?,?,?,?,?,?,?,?,?)')
  const env = { ANTHROPIC_BASE_URL: 'https://a.example', ANTHROPIC_AUTH_TOKEN: KEY }
  row.run('1', 'claude', 'A', JSON.stringify({ env }), 'https://a.example/?aff=1', 'third_party', 1, null, null, '{"apiFormat":"anthropic"}')
  row.run('2', 'claude', 'Chat', JSON.stringify({ env: { ...env, ANTHROPIC_AUTH_TOKEN: KEY2 } }), '', 'third_party', 2, null, null, '{"apiFormat":"openai_chat"}')
  row.run('3', 'claude', 'Official', '{"env":{}}', '', 'official', 3, null, null, '{}')
  row.run('4', 'codex', 'C', JSON.stringify({ auth: { OPENAI_API_KEY: KEY }, config: 'model = "m"\nmodel_provider = "custom"\n[model_providers.custom]\nbase_url = "https://c.example/v1"\n' }), '', 'third_party', 4, 'n', null, '{}')
  db.close()
  const res = await svc.importCcSwitch()
  assert.deepEqual([res.added, res.skipped], [2, 1])
  assert.equal(res.agents['claude-code'].items[0].web, 'https://a.example/')
  assert.equal(res.agents['claude-code'].items[0].source, 'cc-switch')
  assert.deepEqual(res.agentsAdded.sort(), ['claude-code', 'codex'])
  assert.ok(!JSON.stringify(res).includes(KEY))
  assert.equal((await svc.importCcSwitch()).added, 0)
  await svc.use('codex', res.agents.codex.items[0].id)
  assert.equal(parse(await read('.codex', 'config.toml')).model_providers.custom.experimental_bearer_token, KEY)
})

test('CC Switch preview and selective import copy only chosen cards without leaking keys', async () => {
  await mkdir(path('.cc-switch'), { recursive: true })
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(path('.cc-switch', 'cc-switch.db'))
  db.exec('CREATE TABLE providers (id TEXT, app_type TEXT, name TEXT, settings_config TEXT, website_url TEXT, category TEXT, sort_index INTEGER, notes TEXT, icon TEXT, meta TEXT)')
  const row = db.prepare('INSERT INTO providers VALUES (?,?,?,?,?,?,?,?,?,?)')
  row.run('p1', 'claude', 'Relay One', JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://one.example', ANTHROPIC_AUTH_TOKEN: KEY } }), '', 'third_party', 1, null, null, '{}')
  row.run('p2', 'codex', 'Relay Two', JSON.stringify({ auth: { OPENAI_API_KEY: KEY2 }, config: 'model = "gpt-5"\nmodel_provider = "custom"\n[model_providers.custom]\nbase_url = "https://two.example/v1"\n' }), '', 'third_party', 2, null, null, '{}')
  db.close()

  const preview = await svc.previewCcSwitch()
  assert.equal(preview.items.length, 2)
  assert.equal(preview.items[0].keyTail, '1234')
  assert.equal(preview.items[0].imported, false)
  assert.ok(!JSON.stringify(preview).includes(KEY))
  assert.ok(!JSON.stringify(preview).includes(KEY2))

  // Import only p2
  const res = await svc.importCcSwitch(['p2'])
  assert.equal(res.added, 1)
  assert.deepEqual(res.agentsAdded, ['codex'])
  assert.equal(res.agents['claude-code'].items.length, 0)
  assert.equal(res.agents.codex.items.length, 1)
  assert.equal(res.agents.codex.items[0].source, 'cc-switch')

  const afterPreview = await svc.previewCcSwitch()
  assert.equal(afterPreview.items.find((x) => x.id === 'p1').imported, false)
  assert.equal(afterPreview.items.find((x) => x.id === 'p2').imported, true)
})

test('source tags and unsavedTail are tracked accurately', async () => {
  await mkdir(path('.claude'), { recursive: true })
  await writeFile(path('.claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://ext.example', ANTHROPIC_AUTH_TOKEN: KEY } }))
  const before = (await svc.list()).agents['claude-code']
  assert.equal(before.unsaved, 'ext.example')
  assert.equal(before.unsavedTail, '1234')
  const adopted = (await svc.adopt('claude-code')).agents['claude-code'].items[0]
  assert.equal(adopted.source, 'adopted')
  const manual = await add('codex', { name: 'Manual', base: 'https://m.example/v1', key: KEY2, models: 'gpt-5' })
  assert.equal(manual.source, 'manual')
})

test('a model served by another provider shows up in the Codex model list', () => {
  const probed = { appServer: true, models: [{ id: 'gpt-5.4', efforts: ['low'] }], defaultModel: 'gpt-5.4' }
  assert.equal(withCodexProviderModel(probed, { provider: 'custom', model: 'gpt-5.4' }), probed)
  assert.equal(withCodexProviderModel(probed, { provider: null, model: 'x' }), probed)
  const next = withCodexProviderModel(probed, { provider: 'custom', model: 'deepseek-flash' })
  assert.deepEqual([next.defaultModel, next.models.map((m) => m.id), next.appServer], ['deepseek-flash', ['deepseek-flash'], true])
})
