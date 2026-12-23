// 冒烟测试：对已经全局安装的 hsocial 运行核心命令与真实 stdio MCP 握手检查。
// 用法：node scripts/smoke.mjs
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const home = mkdtempSync(join(tmpdir(), 'hsocial-smoke-'))
let failed = 0

function hsocial(...args) {
  const r = spawnSync('hsocial', args, {
    encoding: 'utf8',
    shell: process.platform === 'win32',
    env: { ...process.env, HSOCIAL_HOME: home },
  })
  if (r.error) throw r.error
  let env = null
  try {
    env = JSON.parse(r.stdout)
  } catch {}
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, env }
}

function check(name, fn) {
  try {
    fn()
    console.log(`ok    ${name}`)
  } catch (err) {
    failed++
    console.log(`FAIL  ${name}：${err.message}`)
  }
}

function assert(cond, message) {
  if (!cond) throw new Error(message)
}

check('version', () => {
  const r = hsocial('version')
  assert(r.code === 0 && r.env?.ok, r.stdout + r.stderr)
  assert(r.env.data.node === process.versions.node, `node 版本不一致：${r.env.data.node}`)
  console.log(`      ${JSON.stringify(r.env.data)}`)
})

check('doctor', () => {
  const result = hsocial('doctor')
  const checks = result.env?.data ?? []
  for (const entry of checks) console.log(`      ${entry.ok ? '✓' : '✗'} ${entry.name}：${entry.message}`)
  assert(result.code === 0 && result.env?.ok, result.env?.error?.message ?? result.stdout + result.stderr)
  for (const name of ['node', 'home', 'vm', 'http']) {
    assert(checks.some((c) => c.name === name && c.ok), `doctor 缺少或未通过 ${name}`)
  }
})

check('platforms', () => {
  const r = hsocial('platforms')
  const list = r.env?.data
  assert(r.code === 0 && Array.isArray(list), `退出码 ${r.code}；${r.stderr.slice(0, 300) || r.stdout.slice(0, 300)}`)
  console.log(`      ${list.length} 个已加载平台${list.length ? `：${list.map((p) => p.id).join(' ')}` : '（纯开源核心）'}`)
})

check('--help', () => {
  const r = hsocial('--help')
  assert(r.code === 0 && r.stdout.includes('hsocial <platform> <resource> <action>'), r.stdout + r.stderr)
})

check('未知平台 → USAGE（退出码 2）', () => {
  const r = hsocial('nonexistent_platform', 'item', 'get', 'x')
  assert(r.code === 2 && r.env?.error?.code === 'USAGE', r.stdout + r.stderr)
})

check('mcp install --agent json', () => {
  const r = hsocial('mcp', 'install', '--agent', 'json')
  assert(r.code === 0 && r.env?.data?.config?.mcpServers?.hsocial, r.stdout + r.stderr)
})

check('mcp install 非法 --agent → USAGE（退出码 2）', () => {
  const r = hsocial('mcp', 'install', '--agent', 'invalid-agent')
  assert(r.code === 2 && r.env?.error?.code === 'USAGE', r.stdout + r.stderr)
})

try {
  const initReq = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'smoke', version: '1.0' } },
  })
  const initNotif = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })
  const listReq = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
  const doctorReq = JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'hsocial_doctor', arguments: {} } })
  const proc = spawn('hsocial', ['mcp'], {
    shell: process.platform === 'win32',
    env: { ...process.env, HSOCIAL_HOME: home },
  })
  proc.stderr.resume()
  const responses = new Map()
  const lines = createInterface({ input: proc.stdout })
  const timer = setTimeout(() => proc.kill('SIGKILL'), 15_000)
  try {
    await new Promise((resolve, reject) => {
      proc.once('error', reject)
      proc.stdin.on('error', reject)
      proc.once('close', (code, signal) => {
        if (code !== 0 || responses.size !== 3) reject(new Error(`exit=${code} signal=${signal} responses=${responses.size}`))
        else resolve()
      })
      lines.on('line', (line) => {
        try {
          const msg = JSON.parse(line)
          assert(msg?.jsonrpc === '2.0', 'stdout 包含非 JSON-RPC 消息')
          if (msg.id === 1) {
            assert(msg.result?.protocolVersion && msg.result.serverInfo?.name === 'hsocial', 'initialize 失败或服务名不符')
            proc.stdin.write(`${initNotif}\n${listReq}\n${doctorReq}\n`)
          } else if (msg.id === 2) {
            assert(Array.isArray(msg.result?.tools) && msg.result.tools.length === 26, 'tools/list 工具数量不符')
            const names = new Set(msg.result.tools.map((tool) => tool.name))
            for (const suffix of ['platforms', 'run', 'auth_list', 'auth_health', 'auth_status', 'auth_use', 'auth_logout', 'config', 'doctor']) {
              assert(names.has(`hsocial_${suffix}`), `缺少 hsocial_${suffix}`)
            }
            assert(msg.result.tools.some((tool) => tool.name === 'hsocial_auth_health' && tool.annotations?.readOnlyHint), '缺少只读体检工具')
          } else if (msg.id === 3) {
            assert(msg.result?.content?.length && !msg.result.isError, 'hsocial_doctor 调用失败')
            const report = JSON.parse(msg.result.content[0].text)
            assert(report.ok, 'hsocial_doctor 诊断未通过')
          }
          if ([1, 2, 3].includes(msg.id)) responses.set(msg.id, msg)
          if (responses.size === 3 && !proc.stdin.writableEnded) proc.stdin.end()
        } catch (err) {
          reject(err)
        }
      })
      proc.stdin.write(`${initReq}\n`)
    })
    console.log('ok    mcp stdio 真实握手（initialize + tools/list + hsocial_doctor）')
  } finally {
    clearTimeout(timer)
    lines.close()
    if (proc.exitCode === null && proc.signalCode === null) proc.kill()
  }
} catch (err) {
  failed++
  console.log(`FAIL  mcp stdio 真实握手：${err.message}`)
}

check('mcp serve 无效参数只写 stderr', () => {
  const r = hsocial('mcp', 'serve', '--unsupported-option')
  assert(r.code === 2 && r.stdout === '' && r.stderr.length > 0, 'stdio 参数错误污染 stdout 或退出码不正确')
})

check('auth list', () => {
  const r = hsocial('auth', 'list')
  assert(r.code === 0 && Array.isArray(r.env?.data), r.stdout + r.stderr)
})

for (const args of [['auth', 'health'], ['doctor', '--auth']]) {
  check(args.join(' '), () => {
    const result = hsocial(...args)
    assert(result.code === 0 && result.env?.data?.summary?.total === 0 && result.env?.data?.accounts?.length === 0, '空目录应返回空体检报告')
  })
}

rmSync(home, { recursive: true, force: true })
if (failed) {
  console.log(`${failed} 项失败`)
  process.exitCode = 1
}
