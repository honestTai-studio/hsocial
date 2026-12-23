#!/usr/bin/env node
// 未显式配置代理时默认跟随系统代理 / HTTP(S)_PROXY 环境变量；配置了 --proxy 或 config.toml 时优先走配置。

process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') process.exit(0)
  throw err
})

const { run } = await import('./dispatch.js')
const { closeTransports } = await import('../core/http.js')
const code = await run(process.argv.slice(2))
await closeTransports()
// 原生连接（长连接的 WebSocket 等）可能还挂着句柄：输出写完后直接退出
const flush = (stream: NodeJS.WriteStream) => new Promise<void>((resolve) => stream.write('', () => resolve()))
await flush(process.stdout)
await flush(process.stderr)
process.exit(code)
