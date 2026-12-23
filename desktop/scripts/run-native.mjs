#!/usr/bin/env node
/**
 * Launches the compiled native Rust Tauri desktop binary (`hsocial-desktop`).
 */
import { existsSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DESKTOP_ROOT = resolve(__dirname, '..')
const bundle = resolve(DESKTOP_ROOT, 'src-tauri/target/release/bundle/macos/hsocial.app')
const useBundle = process.platform === 'darwin' && existsSync(resolve(bundle, 'Contents/MacOS/hsocial-desktop'))
const launchServices = useBundle && process.argv.includes('--launch-services')

const candidates = [
  ...(useBundle ? [resolve(bundle, 'Contents/MacOS/hsocial-desktop')] : []),
  resolve(DESKTOP_ROOT, 'src-tauri/target/release/hsocial-desktop'),
  resolve(DESKTOP_ROOT, 'src-tauri/target/debug/hsocial-desktop'),
]

const bin = launchServices ? '/usr/bin/open' : candidates.find((p) => existsSync(p))
if (!bin) {
  console.error('未找到已编译的 Rust 桌面二进制，请先执行 npm run build 或 npm run dev')
  process.exit(1)
}

const env = {
  HSOCIAL_NODE_BIN: process.env.HSOCIAL_NODE_BIN || process.execPath,
  HSOCIAL_BRIDGE_PATH: resolve(DESKTOP_ROOT, 'bridge/server.mjs'),
}
const terminal = launchServices && process.stderr.isTTY
  ? spawnSync('/usr/bin/tty', [], { stdio: [2, 'pipe', 'ignore'], encoding: 'utf8' }).stdout?.trim()
  : undefined
const args = launchServices ? [
  '-n', '-W', '-a', bundle,
  ...Object.entries(env).flatMap(([key, value]) => ['--env', `${key}=${value}`]),
  ...(terminal?.startsWith('/dev/tty') ? ['--stderr', terminal] : []),
] : []
if (useBundle) {
  console.error(launchServices
    ? '[desktop] LaunchServices 新实例需要获准读取工程所在目录。'
    : '[desktop] 正在直启包内程序。使用 npm run start -- --launch-services 可通过 macOS 打开新实例。')
}
const child = spawn(bin, args, {
  cwd: DESKTOP_ROOT,
  stdio: 'inherit',
  env: { ...process.env, ...env },
})

child.on('error', (error) => {
  console.error('桌面端启动失败', error.message)
  process.exitCode = 1
})
child.on('exit', (code) => { process.exitCode = code ?? 1 })
