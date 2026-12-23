import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { BrowserManager, systemChromeCandidates } from '../../dist/browser/manager.js'
import { keyEvent, META, parseShortcut } from '../bridge/browser-input.mjs'
import { WorkspaceBrowser } from '../bridge/workspace-browser.mjs'

const skip = !systemChromeCandidates().some(existsSync)

const PAGES = {
  '/': `<title>Shop</title><style>body{margin:0;height:3000px}</style><nav><a href="/two">Second</a></nav>
    <h1>Goods</h1><p>Plain words here</p>
    <label>Name <input id=n value="old secret value"></label><label>Password <input type=password value=hunter2></label>
    <select id=s aria-label=Size><option value=s>Small<option value=l>Large</select>
    <button id=b onclick="document.title='clicked '+n.value+' '+s.value">Buy</button>
    <button onclick="document.title='answer '+confirm('Really buy?')">Ask</button>
    <button onclick="window.open('/two')">Popup</button>
    <x-card></x-card><input type=file id=f style="display:none" onchange="document.title=f.files[0].name">
    <script>customElements.define('x-card',class extends HTMLElement{connectedCallback(){this.attachShadow({mode:'open'}).innerHTML='<button>Inside shadow</button>';
      this.shadowRoot.firstChild.onclick=()=>{document.title='shadow'}}});console.error('boom');fetch('/missing')</script>`,
  '/two': '<title>Two</title><main>Second page <button onclick="this.remove()">Gone soon</button></main>',
  '/cover': '<title>Cover</title><button style="position:absolute;left:10px;top:10px">Under</button><div id=o onclick="this.remove()" style="position:fixed;inset:0;background:#0008">Accept cookies</div>',
  '/live': `<title>Live</title><body style="margin:0;height:4000px"><textarea id=t style="position:absolute;left:0;top:0;width:300px;height:100px"></textarea>
    <select id=s style="position:absolute;left:0;top:120px;width:200px;height:30px"><option>One<option>Two</select>
    <div id=d draggable=true ondragstart="event.dataTransfer.setData('text/plain','moved')" style="position:absolute;left:0;top:200px;width:80px;height:80px;background:red"></div>
    <div ondragover="event.preventDefault()" ondrop="document.title=event.dataTransfer.getData('text/plain')" style="position:absolute;left:300px;top:200px;width:120px;height:120px;background:blue"></div>
    <p id=c style="position:absolute;left:600px;top:0">0</p><script>let i=0;(function f(){c.textContent=i++;requestAnimationFrame(f)})()</script>`,
}

async function setup(t, { full = true } = {}) {
  const previous = process.env.HSOCIAL_HOME
  const home = mkdtempSync(join(tmpdir(), 'hsocial-browser-'))
  process.env.HSOCIAL_HOME = home
  const http = createServer((req, res) => {
    const page = PAGES[req.url]
    res.writeHead(page ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' })
    res.end(page || 'none')
  })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  const browser = new WorkspaceBrowser()
  browser.waitMs = 300
  const state = { run: {}, asked: [], allow: true }
  const base = {
    owner: 'local', project: 'demo', session: 's1', check() {}, permissionMode: full ? 'full' : 'confirm_writes',
    run: () => state.run, isRunning: () => !!state.run, cwd: async () => home, wait: (fn) => fn(),
    approve: async (text) => { state.asked.push(text); if (!state.allow) throw new Error('用户拒绝了本次操作') },
  }
  t.after(async () => {
    await browser.dispose()
    http.closeAllConnections()
    http.close()
    if (previous === undefined) delete process.env.HSOCIAL_HOME
    else process.env.HSOCIAL_HOME = previous
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  return {
    browser, state, home, url: `http://127.0.0.1:${http.address().port}`,
    agent: (action, params) => browser.call({ ...base, agent: true }, action, params),
    user: (action, params) => browser.call({ ...base, agent: false }, action, params),
  }
}
const refOf = (out, text) => {
  const line = out.snapshot.split('\n').find((l) => l.includes(text) && l.includes('[ref='))
  assert.ok(line, `${text} missing in:\n${out.snapshot}`)
  return /\[ref=(e\d+)\]/.exec(line)[1]
}
const jpegWidth = (base64) => {
  const b = Buffer.from(base64, 'base64')
  for (let i = 2; i < b.length; i += 2 + b.readUInt16BE(i + 2)) if (b[i + 1] === 0xc0 || b[i + 1] === 0xc2) return b.readUInt16BE(i + 7)
}
const until = async (fn, ms = 4000) => {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error('timed out')
    await sleep(30)
  }
}

test('Shortcuts become the key events Chrome expects', () => {
  assert.deepEqual(parseShortcut('Enter')[0], { type: 'keyDown', key: 'Enter', code: 'Enter', modifiers: 0, windowsVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' })
  assert.equal(parseShortcut('a')[0].text, 'a')
  assert.equal(parseShortcut('Shift+a')[0].key, 'A')
  assert.equal(parseShortcut('Ctrl+Shift+K')[0].text, undefined)
  assert.throws(() => parseShortcut('Hyper+K'), /按键/)
  assert.throws(() => parseShortcut('nonsense'), /按键/)
  if (process.platform === 'darwin') assert.deepEqual(keyEvent({ down: true, key: 'a', code: 'KeyA', keyCode: 65, modifiers: META }).commands, ['selectAll'])
})

test('The agent reads an outline and acts by ref', { skip }, async (t) => {
  const { agent, url, home, state } = await setup(t)
  let out = await agent('navigate', { url: `${url}/` })
  assert.equal(out.title, 'Shop')
  assert.match(out.snapshot, /heading "Goods" level 1/)
  assert.match(out.snapshot, /Plain words here/)
  assert.doesNotMatch(out.snapshot, /old secret value|hunter2/, 'what is typed in fields stays private')
  assert.match(out.snapshot, /combobox "Size" .*selected: Small, options: Small \| Large/)

  await agent('type', { ref: refOf(out, '"Name"'), text: 'Ann' })
  await agent('select', { ref: refOf(out, '"Size"'), value: 'Large' })
  await assert.rejects(agent('click', { ref: refOf(out, '"Size"') }), /select/)
  out = await agent('click', { ref: refOf(out, '"Buy"') })
  await until(async () => (await agent('snapshot')).title === 'clicked Ann l')
  await agent('click', { ref: refOf(out, 'Inside shadow') })
  await until(async () => (await agent('snapshot')).title === 'shadow')

  const asked = await agent('click', { ref: refOf(out, '"Ask"') })
  assert.equal(asked.dialog.message, 'Really buy?')
  await assert.rejects(agent('snapshot'), /对话框/)
  await agent('dialog', { accept: true })
  await until(async () => (await agent('snapshot')).title === 'answer true')

  assert.ok((await agent('console')).logs.some((l) => l.level === 'error' && l.text.includes('boom')))
  assert.ok((await agent('network')).failed.some((r) => r.status === 404 && r.url.endsWith('/missing')))

  writeFileSync(join(home, 'photo.txt'), 'x')
  await agent('upload', { ref: refOf(out, 'file '), paths: ['photo.txt'] })
  assert.match(state.asked.at(-1), /上传到 http:\/\/127\.0\.0\.1.*\n.*photo\.txt/s, 'uploads always ask, even with full access')
  await until(async () => (await agent('snapshot')).title === 'photo.txt')

  out = await agent('click', { ref: refOf(out, '"Popup"') })
  out = await until(async () => { const o = await agent('snapshot'); return o.title === 'Two' && o })
  assert.equal(out.tabCount, 2)
  const gone = refOf(out, 'Gone soon')
  await agent('click', { ref: gone })
  await assert.rejects(agent('click', { ref: gone }), /snapshot/)
  const shot = await agent('screenshot')
  assert.ok(shot.image.length > 500 && shot.width === 1280)
  const phone = await agent('resize', { device: 'mobile' })
  assert.ok(phone.snapshot)
  const small = await agent('screenshot')
  assert.equal(small.width, 390)
  assert.equal(jpegWidth(small.image), 390, 'click_at uses the pixels of this picture')
  // This page has no viewport tag, so a phone lays it out at 980 and shrinks it.
  out = await agent('navigate', { url: `${url}/` })
  await agent('click', { ref: refOf(out, 'Inside shadow') })
  await until(async () => (await agent('snapshot')).title === 'shadow')
})

test('A click never lands on what covers the element', { skip }, async (t) => {
  const { agent, url } = await setup(t)
  const out = await agent('navigate', { url: `${url}/cover` })
  await assert.rejects(agent('click', { ref: refOf(out, '"Under"') }), /Accept cookies.*挡住/)
})

test('Pages reach only the dev servers that were opened here', { skip }, async (t) => {
  const { agent, user, url, browser } = await setup(t)
  const other = createServer((_q, res) => { hits++; res.setHeader('access-control-allow-origin', '*'); res.end('<title>Other</title>') })
  let hits = 0
  other.listen(0, '127.0.0.1')
  await once(other, 'listening')
  t.after(() => { other.closeAllConnections(); other.close() })
  const second = `http://127.0.0.1:${other.address().port}`
  await agent('navigate', { url: `${url}/` })
  const page = [...browser.pages.values()][0]
  const tab = page.tabs.get(page.active)
  const load = (expr) => tab.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })
  assert.equal((await load(`fetch('${second}').then(()=>'ok',()=>'blocked')`)).result.value, 'blocked')
  await load(`window.open('${second}');1`)
  await sleep(400)
  assert.equal(hits, 0, 'neither a request nor a popup gets through')
  await user('take')
  await user('navigate', { url: second, newTab: true })
  assert.ok(hits > 0)
  assert.equal((await load(`fetch('${second}').then(()=>'ok',()=>'blocked')`)).result.value, 'ok')
})

test('One side drives at a time, and the agent waits instead of failing', { skip }, async (t) => {
  const { agent, user, url, state, browser } = await setup(t, { full: false })
  await user('navigate', { url: `${url}/two`, profile: 'ephemeral' })
  await agent('navigate', { url: `${url}/` })
  assert.equal(state.asked.length, 1)
  let tabs = (await agent('tabs')).tabs
  assert.equal(tabs.length, 2, 'the tab the user opened is left alone')
  assert.equal(tabs[0].openedByUser, true)

  assert.equal((await user('frame')).driving, true)
  await assert.rejects(user('click_at', { x: 900, y: 600 }), /接管/)
  await user('take')
  await user('click_at', { x: 900, y: 600 })
  await assert.rejects(agent('snapshot'), /用户已接管/)
  browser.waitMs = 5000
  const waiting = agent('snapshot')
  await sleep(200)
  await user('release')
  assert.equal((await waiting).title, 'Shop')

  const help = agent('ask_user', { text: '请登录' })
  await until(async () => (await user('frame')).ask === '请登录')
  await user('answer', { done: true })
  assert.equal((await help).status, 'done')

  const run = state.run
  await user('take')
  state.run = null
  assert.equal((await user('frame')).held, false, 'taking over ends with the turn')
  state.run = run
  browser.clear((rec) => rec.session === 's1' && !rec.held)
  assert.equal(browser.pages.size, 1, 'stopping the agent keeps the page open')
  state.allow = false
  await assert.rejects(agent('snapshot'), /拒绝/, 'but it has to ask again')
  browser.clear((rec) => rec.session === 's1')
  assert.equal(browser.pages.size, 0)
})

test('The live picture is fast, and pointer, keys, dropdowns and dragging reach the page', { skip }, async (t) => {
  const { user, agent, url, state, browser } = await setup(t)
  state.run = null
  const { url: address } = await user('stream')
  const ws = new WebSocket(address)
  ws.binaryType = 'arraybuffer'
  const messages = []
  let frames = 0
  let view = null
  let picture = ''
  ws.onmessage = (e) => {
    if (typeof e.data === 'string') return void messages.push(JSON.parse(e.data))
    frames++
    view = new DataView(e.data)
    picture = Buffer.from(e.data, 5).toString('base64')
    ws.send('{"op":"ack"}')
  }
  await once(ws, 'open')
  const say = (o) => ws.send(JSON.stringify(o))
  const input = (...events) => say({ op: 'input', events })
  const last = (type) => messages.findLast((m) => m.type === type)
  say({ op: 'view', w: 640, h: 500, dpr: 2, visible: true })
  await user('navigate', { url: `${url}/live`, profile: 'ephemeral' })
  await until(() => frames > 3)
  assert.equal(view.getUint16(1), 640, 'the user reads the page at the size of the panel')
  assert.equal(view.getUint16(3), 500)
  say({ op: 'view', w: 1200, h: 700, dpr: 2, visible: true })
  await until(() => view.getUint16(1) === 1200 && jpegWidth(picture) === 2400)
  say({ op: 'view', w: 640, h: 500, dpr: 2, visible: true })
  await until(() => view.getUint16(1) === 640 && jpegWidth(picture) === 1280)
  const from = frames
  await sleep(1000)
  const fps = frames - from
  t.diagnostic(`${fps} pictures per second`)
  assert.ok(fps > 20, `${fps} fps`)

  const page = [...browser.pages.values()][0]
  const value = async (expression) => (await page.tabs.get(page.active).send('Runtime.evaluate', { expression, returnByValue: true })).result.value
  const press = (x, y) => [{ t: 'down', x, y, button: 0, clicks: 1 }, { t: 'up', x, y, button: 0, clicks: 1 }]
  input(...press(50, 50), { t: 'key', down: true, key: 'h', code: 'KeyH', keyCode: 72, m: 0 }, { t: 'key', down: false, key: 'h', code: 'KeyH', keyCode: 72, m: 0 }, { t: 'text', text: '你好' })
  await until(async () => (await value('t.value')) === 'h你好')
  input({ t: 'move', x: 50, y: 50 })
  await until(() => last('cursor')?.cursor === 'text')

  input({ t: 'down', x: 50, y: 135, button: 0, clicks: 1 })
  const menu = await until(() => last('select'))
  assert.deepEqual(menu.options.map((o) => o.label), ['One', 'Two'])
  input({ t: 'choose', ref: menu.ref, index: 1 })
  await until(async () => (await value('s.value')) === 'Two')

  input({ t: 'move', x: 40, y: 240 }, { t: 'down', x: 40, y: 240, button: 0, clicks: 1 }, { t: 'move', x: 50, y: 245 }, { t: 'move', x: 90, y: 250 })
  await sleep(200)
  input({ t: 'move', x: 350, y: 260 }, { t: 'up', x: 350, y: 260, button: 0, clicks: 1 })
  await until(async () => (await value('document.title')) === 'moved')
  input({ t: 'wheel', x: 500, y: 400, dx: 0, dy: 300 })
  await until(async () => (await value('scrollY')) > 200)

  state.run = {}
  await agent('snapshot')
  await until(() => view.getUint16(1) === 1280 && view.getUint16(3) === 1000)
  const before = await value('t.value')
  input(...press(50, 50), { t: 'text', text: 'no' })
  await until(() => last('blocked'))
  assert.equal(await value('t.value'), before)
  state.run = null
  await until(() => view.getUint16(1) === 640)
  ws.close()
  await until(() => browser.viewers.size === 0)
  assert.equal(page.cast, null, 'nothing is captured with nobody watching')
  await assert.rejects(new Promise((ok, no) => { const again = new WebSocket(address); again.onopen = ok; again.onerror = () => no(new Error('refused')) }), /refused/)
})

test("In the user's own Chrome the agent sees only shared tabs and its own, and leaves the rest alone", { skip }, async (t) => {
  const { agent, user, url, browser } = await setup(t)
  // A separate Chrome stands in for the user's.
  const theirs = new BrowserManager('', false)
  await theirs.launch({ sessionId: 'theirs', profile: 'theirs', headless: true })
  t.after(() => theirs.closeAll())
  const session = theirs.getSession('theirs')
  await session.cdp.send('Page.navigate', { url: `${url}/two` }, { sessionId: session.cdp_session_id })
  await session.cdp.send('Target.createTarget', { url: `${url}/cover` })
  await sleep(300)
  const real = BrowserManager.prototype.connect
  t.after(() => { BrowserManager.prototype.connect = real })
  BrowserManager.prototype.connect = function (o) { return real.call(this, { sessionId: o.sessionId, cdpUrl: session.cdp_url, newTab: false }) }

  const state = await user('connectDesktop', { channel: 'stable' })
  assert.equal(state.tabs.length, 2)
  await assert.rejects(agent('tabs'), /没有共享|还没有共享/)
  await user('switchTab', { targetId: state.tabs.find((x) => x.url.endsWith('/two')).targetId })
  await user('release')
  assert.deepEqual((await agent('tabs')).tabs.map((x) => x.title), ['Two'])
  await assert.rejects(agent('switchTab', { targetId: state.tabs.find((x) => x.url.endsWith('/cover')).targetId }), /不存在/)
  await agent('newTab', { url: `${url}/` })
  assert.equal((await agent('tabs')).tabs.length, 2)
  assert.equal((await agent('snapshot')).title, 'Shop')
  await agent('close')
  await user('close')
  assert.equal(browser.pages.size, 0)
  // Chrome answers a close request before the tab is gone.
  const left = async () => (await session.cdp.send('Target.getTargets')).targetInfos.filter((x) => x.type === 'page').map((x) => new URL(x.url).pathname).sort()
  await until(async () => (await left()).length <= 2)
  assert.deepEqual(await left(), ['/cover', '/two'], 'their tabs are still open')
})
