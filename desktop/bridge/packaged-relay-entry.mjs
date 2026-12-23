#!/usr/bin/env node
// Dedicated executable entry for bundled production standalone relay (`dist-linux/relay-server.js`).
// Ensures esbuild code-splitting never hides the CLI entry guard inside a shared chunk (P2-07).
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRelayServer, generateRelayAccessKey, runRelayServerCli, signInText } from './relay-server.mjs'

export { createRelayServer, generateRelayAccessKey, runRelayServerCli, signInText }

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  await runRelayServerCli(process.argv)
}
