#!/usr/bin/env node

async function main() {
  const argv = process.argv.slice(2)
  if (argv.length === 1 && argv[0] === '-V') argv[0] = '--version'
  process.stdout.on('error', (error) => {
    if (error.code === 'EPIPE') process.exit(0)
    throw error
  })
  const { run } = await import('../../dist/cli/dispatch.js')
  const { closeTransports } = await import('../../dist/core/http.js')
  const code = await run(argv)
  await closeTransports()
  const flush = (stream) => new Promise((resolve) => stream.write('', resolve))
  await Promise.all([flush(process.stdout), flush(process.stderr)])
  process.exitCode = code
}

await main()
