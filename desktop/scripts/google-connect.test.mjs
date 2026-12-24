import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { GOOGLE_SCOPES } from '../bridge/google-auth.mjs'
import { approvedMail, connectGoogle } from '../bridge/google-connect.mjs'
import { googleClientDefine } from '../scripts/google-client-define.mjs'

const CLIENT = { client_id: '1234567890-abc.apps.googleusercontent.com', client_secret: 'desktop-client-secret' }

async function machine(t, client, borrowsClient) {
  const home = await mkdtemp(join(tmpdir(), 'hsocial-connect-'))
  const sent = [], events = [], posts = []
  const google = connectGoogle({
    home, client, borrowsClient, workbenchManager: {}, emitEvent: (e) => events.push(e),
    acpHost: { attachGoogle() { this.google = { callApproved: async (...a) => sent.push(a) } } },
    getBots: () => ({ onGoogleConnected: async () => events.push('continue') }),
    fetchImpl: async (url, init) => {
      const body = Object.fromEntries(init.body ?? [])
      posts.push(body)
      if (String(url).includes('userinfo')) return new Response('{"email":"me@example.com"}')
      return new Response(JSON.stringify({ access_token: `access-${posts.length}`, refresh_token: 'refresh-secret', expires_in: body.grant_type === 'refresh_token' ? 3600 : 1, scope: GOOGLE_SCOPES.join(' ') }))
    },
  })
  await google.init()
  t.after(async () => { google.dispose(); await rm(home, { recursive: true, force: true }) })
  return { google, sent, events, posts }
}

test('only what the card showed is sent, never a hidden HTML part', async (t) => {
  const draft = { content: '周四可以', mail: { tool: 'reply', input: { messageId: 'm1', body: 'old', htmlBody: '<b>hidden</b>', attachments: ['x'], replyAll: true } } }
  assert.deepEqual(approvedMail(draft), { tool: 'reply', args: { messageId: 'm1', replyAll: true, body: '周四可以' } })
  assert.deepEqual(approvedMail({ content: 'see below', mail: { tool: 'forward', input: { messageId: 'm1', to: ['a@example.com'], body: 'old' } } }).args, { messageId: 'm1', to: ['a@example.com'], forwardText: 'see below' })
  const { google, sent } = await machine(t, CLIENT)
  await google.sendMail(draft)
  assert.deepEqual(sent, [['gmail', 'reply', { messageId: 'm1', replyAll: true, body: '周四可以' }]])
})

test('signing in for a server uses the client of the computer in front of the user', async (t) => {
  const laptop = await machine(t, CLIENT)
  const server = await machine(t, null, true)
  // An assistant there can ask for the sign-in card; a computer nobody can sign in on never offers Google.
  assert.deepEqual([server.google.auth.offered, (await machine(t, null)).google.auth.offered], [true, false])
  const passed = []
  const call = async (hostId, method, params) => {
    assert.equal(hostId, 'server')
    const result = await server.google.rpc(method, params)
    passed.push(result)
    return result
  }
  assert.equal((await server.google.rpc('google.status', {})).google.available, false)
  assert.equal((await laptop.google.rpc('google.status', { hostId: 'server' }, call)).google.available, true)

  const { url } = await laptop.google.rpc('google.signIn', { hostId: 'server' }, call)
  const query = new URL(url).searchParams
  const back = new URL(query.get('redirect_uri'))
  back.searchParams.set('state', query.get('state'))
  back.searchParams.set('code', 'one-time-code')
  assert.match(await (await fetch(back)).text(), /已登录/)

  assert.deepEqual([server.google.connected(), laptop.google.connected()], [true, false])
  assert.ok(server.events.includes('continue'), 'the assistant picks up what it was asked before')
  assert.doesNotMatch(JSON.stringify([passed, server.events]), /refresh-secret|access-|desktop-client-secret/)
  // The access token has run out: the server renews it alone, with the laptop closed.
  assert.match(await server.google.auth.accessToken(), /^access-/)
  assert.equal(server.posts.at(-1).client_id, CLIENT.client_id)
  assert.equal((await laptop.google.rpc('google.signOut', { hostId: 'server' }, call)).google.connected, false)
  await assert.rejects(server.google.rpc('google.other', {}), { code: 'USAGE' })
})

test('packages embed the downloaded client file, or none', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hsocial-define-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'google-client.json')
  assert.equal(googleClientDefine(file), 'null')
  await writeFile(file, JSON.stringify({ installed: { ...CLIENT, project_id: 'private-name', auth_uri: 'x' } }))
  assert.deepEqual(JSON.parse(googleClientDefine(file)), { installed: CLIENT })
  await writeFile(file, '{"web":{}}')
  assert.throws(() => googleClientDefine(file), /Desktop app/)
})
