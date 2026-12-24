import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { GOOGLE_SCOPES, GOOGLE_SERVICES, GoogleAuth } from '../bridge/google-auth.mjs'

const CLIENT = { clientId: '1234567890-abc.apps.googleusercontent.com', clientSecret: 'test-client-secret' }
const json = (data, status = 200) => new Response(JSON.stringify(data), { status })

async function setup(t, { reply = {}, ...options } = {}) {
  const homeDir = await mkdtemp(join(tmpdir(), 'hsocial-google-'))
  const calls = []
  const clock = { now: 1_800_000_000_000 }
  const fetchImpl = async (url, init) => {
    const body = Object.fromEntries(init.body ?? [])
    calls.push({ url: String(url), body, headers: init.headers })
    if (String(url).includes('userinfo')) return json({ email: 'me@example.com' })
    if (String(url).includes('revoke')) return json({})
    const custom = reply[body.grant_type]?.(body)
    return custom ?? json({ access_token: `access-${calls.length}`, refresh_token: 'refresh-secret', expires_in: 3600, scope: GOOGLE_SCOPES.join(' ') })
  }
  const make = () => new GoogleAuth({ homeDir, client: CLIENT, fetchImpl, now: () => clock.now, ...options })
  const auth = make()
  await auth.init()
  t.after(async () => { auth.dispose(); await rm(homeDir, { recursive: true, force: true }) })
  return { auth, calls, clock, homeDir, make }
}

async function finish(url, extra = { code: 'one-time-code' }) {
  const sent = new URL(url).searchParams
  const back = new URL(sent.get('redirect_uri'))
  for (const [k, v] of Object.entries({ state: sent.get('state'), ...extra })) back.searchParams.set(k, v)
  const res = await fetch(back)
  return { status: res.status, text: await res.text() }
}

test('one sign-in covers every Google service and keeps secrets private', async (t) => {
  const { auth, calls, homeDir, make } = await setup(t)
  assert.equal(auth.status().connected, false)
  const { url } = await auth.signIn()
  const sent = new URL(url).searchParams
  assert.equal(new URL(url).origin, 'https://accounts.google.com')
  assert.equal(sent.get('code_challenge_method'), 'S256')
  assert.match(sent.get('redirect_uri'), /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.doesNotMatch(url, /test-client-secret/)
  assert.match((await finish(url)).text, /已登录/)

  const status = auth.status()
  assert.equal(status.connected, true)
  assert.equal(status.signingIn, false)
  assert.equal(status.email, 'me@example.com')
  assert.equal(auth.grantedServices().length, GOOGLE_SERVICES.length)
  assert.doesNotMatch(JSON.stringify(status), /secret|access-/)
  assert.ok(calls[0].body.code_verifier.length >= 43)

  const file = join(homeDir, 'tokens.json')
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600)
  const again = make()
  await again.init()
  assert.equal(again.status().connected, true)
})

test('a wrong state cannot finish or cancel a sign-in', async (t) => {
  const { auth, calls } = await setup(t)
  const { url } = await auth.signIn()
  assert.equal((await finish(url, { state: 'forged', code: 'stolen' })).status, 400)
  assert.equal(calls.length, 0)
  assert.equal(auth.status().signingIn, true)
  assert.match((await finish(url)).text, /已登录/)
})

test('saying no leaves nothing behind', async (t) => {
  const { auth, calls } = await setup(t)
  const { url } = await auth.signIn()
  assert.match((await finish(url, { error: 'access_denied' })).text, /没有登录/)
  assert.deepEqual([auth.status().connected, auth.status().signingIn, calls.length], [false, false, 0])
})

test('only services whose permissions were granted are offered', async (t) => {
  const gmail = GOOGLE_SERVICES.find((s) => s.id === 'gmail')
  const { auth } = await setup(t, { reply: { authorization_code: () => json({ access_token: 'a', refresh_token: 'r', expires_in: 3600, scope: gmail.scopes.join(' ') }) } })
  await finish((await auth.signIn()).url)
  assert.deepEqual(auth.grantedServices().map((s) => s.id), ['gmail'])
})

test('tokens renew once for all callers, and an ended grant asks to sign in again', async (t) => {
  let ended = false
  const { auth, calls, clock } = await setup(t, { reply: { refresh_token: () => (ended ? json({ error: 'invalid_grant', error_description: 'refresh-secret' }, 400) : null) } })
  await finish((await auth.signIn()).url)
  const first = await auth.accessToken()
  const before = calls.length
  assert.equal(await auth.accessToken(), first)
  assert.equal(calls.length, before)
  clock.now += 3600_000
  const renewed = await Promise.all([auth.accessToken(), auth.accessToken(), auth.accessToken()])
  assert.equal(new Set(renewed).size, 1)
  assert.equal(calls.length, before + 1)
  ended = true
  clock.now += 3600_000
  await assert.rejects(auth.accessToken(), (err) => err.code === 'GOOGLE_SIGN_IN' && !/refresh-secret/.test(err.message))
  assert.deepEqual([auth.status().connected, auth.status().expired, auth.grantedServices().length], [false, true, 0])
})

test('being offline does not sign the user out', async (t) => {
  let offline = false
  const { auth, clock } = await setup(t, { reply: { refresh_token: () => { if (offline) throw new Error('offline'); return null } } })
  await finish((await auth.signIn()).url)
  offline = true
  clock.now += 3600_000
  await assert.rejects(auth.accessToken(), { code: 'GOOGLE_NETWORK' })
  assert.equal(auth.status().connected, true)
  offline = false
  assert.ok(await auth.accessToken())
})

test('signing out removes the saved grant', async (t) => {
  const { auth, calls, homeDir } = await setup(t)
  await finish((await auth.signIn()).url)
  await auth.signOut()
  assert.equal(auth.status().connected, false)
  assert.doesNotMatch(await readFile(join(homeDir, 'tokens.json'), 'utf8'), /secret|access/)
  assert.ok(calls.some((c) => c.url.includes('revoke')))
  await assert.rejects(auth.accessToken(), { code: 'GOOGLE_SIGN_IN' })
})

test('without a registered app the button explains itself', async (t) => {
  const { auth } = await setup(t, { client: null })
  assert.equal(auth.status().available, false)
  await assert.rejects(auth.signIn(), { code: 'GOOGLE_NOT_CONFIGURED' })
})

test("Google's downloaded client file works as is", async (t) => {
  const { homeDir, make } = await setup(t, { client: null })
  await writeFile(join(homeDir, 'client.json'), JSON.stringify({ installed: { client_id: CLIENT.clientId, client_secret: 'x' } }), { mode: 0o600 })
  const auth = make()
  assert.equal((await auth.init()).available, true)
})

test('a server signs in through the browser of another computer without its tokens leaving', async (t) => {
  const { auth: server, calls } = await setup(t)
  const { auth: laptop } = await setup(t)
  const passed = []
  const { url } = await laptop.signIn({
    begin: (p) => { passed.push(p); return server.begin(p) },
    finish: async (p) => { passed.push(p); const r = await server.finish(p); passed.push(r); return r },
  })
  assert.match((await finish(url)).text, /已登录/)
  assert.deepEqual([server.status().connected, laptop.status().connected], [true, false])
  assert.equal(calls[0].body.code, 'one-time-code')
  assert.doesNotMatch(JSON.stringify(passed), /refresh-secret|access-|verifier/)
  await assert.rejects(server.begin({ redirectUri: 'https://evil.example' }), { code: 'USAGE' })
})
