#!/usr/bin/env node
/**
 * Web preview dev runner for hsocial-desktop (runs HTTP Node 24 bridge + Vite dev server).
 * For the native Rust Tauri desktop window, run `npm run dev` (tauri dev) or `npm run start`.
 */
import { execFile, spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DESKTOP_ROOT = resolve(__dirname, '..')
const BRIDGE_PORT = Number(process.env.HSOCIAL_BRIDGE_PORT || 18621)
const VITE_PORT = Number(process.env.HSOCIAL_VITE_PORT || 18620)
const VITE_URL = `http://127.0.0.1:${VITE_PORT}`
const workbench = process.argv.includes('--workbench')
const openOnMac = workbench && process.platform === 'darwin' && process.argv.includes('--open')

const children = []
let shuttingDown = false

function track(child, name) {
  children.push(child)
  child.on('error', () => {
    console.error(`[desktop] ${name} 启动失败`)
    shutdown(1)
  })
  child.on('exit', (code, signal) => {
    if (shuttingDown) return
    console.error(`[desktop] ${name} 已退出 (${signal || code})`)
    shutdown(code || 1)
  })
  return child
}

function shutdown(code = 0) {
  if (shuttingDown) return
  shuttingDown = true
  for (const c of children) {
    try {
      c.kill('SIGTERM')
    } catch {}
  }
  setTimeout(() => process.exit(code), 250)
}

process.on('SIGINT', () => shutdown())
process.on('SIGTERM', () => shutdown())
process.on('SIGHUP', () => shutdown())

// A second Finder launch may reuse the web workbench. Don't open the
// ordinary dev profile, the raw bridge port or an unrelated local site.
async function isRunningWorkbench() {
  const signal = AbortSignal.timeout(2500)
  try {
    const page = await fetch(VITE_URL, { signal, redirect: 'error' })
    if (!page.ok || !page.headers.get('content-type')?.startsWith('text/html') ||
        !(await page.text()).includes('src="/src/main.tsx"')) return false
    const response = await fetch(`${VITE_URL}/api/rpc`, {
      signal, method: 'POST', redirect: 'error',
      headers: { 'content-type': 'application/json', origin: VITE_URL },
      body: JSON.stringify({ method: 'updater.status' }),
    })
    if (!response.ok) return false
    const status = await response.json()
    return status.ok === true && status.data?.workbench === true
  } catch {
    return false
  }
}

function openWorkbench() {
  console.log(`[desktop] 打开 hsocial 工作台 ${VITE_URL}`)
  execFile('/usr/bin/open', [VITE_URL], (error) => {
    if (error) console.error(`[desktop] 请在浏览器打开 ${VITE_URL}`)
  })
}

// Never attach the new UI to an unrelated bridge already using the same port.
async function checkPort(port) {
  await new Promise((accept, reject) => {
    const probe = createServer()
    probe.once('error', () => reject(new Error(`本机端口 ${port} 已被占用，未启动新的服务。`)))
    probe.listen(port, '127.0.0.1', () => probe.close(accept))
  })
}

async function waitForHttp(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000), redirect: 'error' })
      await res.body?.cancel()
      if (res.ok) return
    } catch {}
    await new Promise((r) => setTimeout(r, 180))
  }
  throw new Error(`Timed out waiting for ${url}`)
}

async function main() {
  if (![BRIDGE_PORT, VITE_PORT].every((port) => Number.isInteger(port) && port > 0 && port < 65536)) {
    throw new Error('本机端口应为 1 到 65535 之间的整数')
  }
  if (BRIDGE_PORT === VITE_PORT) throw new Error('工作台与桥接服务需要不同的端口')
  if (openOnMac && await isRunningWorkbench()) return openWorkbench()
  await Promise.all([checkPort(VITE_PORT), checkPort(BRIDGE_PORT)])
  const env = workbench ? {
    ...process.env,
    HSOCIAL_HOME: resolve(homedir(), '.hsocial-workbench-web'),
    HSOCIAL_APP_PROFILE: 'workbench',
    HSOCIAL_TEST_SKIP_UPDATER: '1',
  } : process.env
  track(
    spawn(process.execPath, [resolve(DESKTOP_ROOT, 'bridge/server.mjs'), '--http', '--port', String(BRIDGE_PORT)], {
      cwd: DESKTOP_ROOT,
      env,
      stdio: 'inherit',
    }),
    'bridge',
  )
  await waitForHttp(`http://127.0.0.1:${BRIDGE_PORT}/api/health`)
  if (shuttingDown) return
  console.log(`[desktop] Bridge ready on http://127.0.0.1:${BRIDGE_PORT}`)

  const viteBin = resolve(DESKTOP_ROOT, 'node_modules/.bin/vite')
  track(
    spawn(viteBin, ['--port', String(VITE_PORT), '--strictPort'], {
      cwd: DESKTOP_ROOT,
      stdio: 'inherit',
      env: { ...process.env, HSOCIAL_BRIDGE_PORT: String(BRIDGE_PORT) },
    }),
    'vite',
  )
  await waitForHttp(VITE_URL)
  if (shuttingDown) return
  console.log(`[desktop] Web preview ready on ${VITE_URL}`)
  if (openOnMac) {
    if (!await isRunningWorkbench()) throw new Error('无法确认开发工作台，未打开浏览器。')
    console.log('[desktop] 保留此窗口即可继续使用。任务结束后，按 Ctrl+C 可以停止工作台。')
    openWorkbench()
  }
}

main().catch((err) => {
  console.error(err)
  shutdown(1)
})
