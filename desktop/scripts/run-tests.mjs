#!/usr/bin/env node
/**
 * 跨平台桌面测试入口（兼容 Windows cmd / PowerShell 与 macOS / Linux）。
 */
import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DESKTOP_ROOT = resolve(__dirname, '..')
const coreOnly = process.argv.includes('--core')

const CORE_TESTS = [
  'scripts/folder-access.test.mjs',
  'scripts/codex-app-server.test.mjs',
  'scripts/composer-drafts.test.mjs',
  'scripts/session-persistence.test.mjs',
  'scripts/session-telemetry.test.mjs',
  'scripts/agent-telemetry.test.mjs',
  'scripts/workspace-tools.test.mjs',
  'scripts/workspace-browser.test.mjs',
  'scripts/remote-control.test.mjs',
  'scripts/remote-manage.test.mjs',
  'scripts/hsocial-upgrades.test.mjs',
  'scripts/multi-relay.test.mjs',
  'scripts/execution-context.test.mjs',
  'scripts/file-transfers.test.mjs',
  'scripts/transfer-client.test.mjs',
  'scripts/marketplace-manager.test.mjs',
  'scripts/workbench-manager.test.mjs',
  'scripts/bots-and-files.test.mjs',
  'scripts/usage-and-preview.test.mjs',
  'scripts/agent-files.test.mjs',
  'scripts/artifacts.test.mjs',
  'scripts/steps-and-gallery.test.mjs',
  'scripts/simulator-control.test.mjs',
  'scripts/live-projection-and-simulator.test.mjs',
  'scripts/update-resume.test.mjs',
  'scripts/stop-session.test.mjs',
  'scripts/background-tasks.test.mjs',
  'scripts/remote-desktop.test.mjs',
  'scripts/ux-p0.test.mjs',
  'scripts/agent-manager.test.mjs',
  'scripts/provider-switch.test.mjs',
  'scripts/voice-input.test.mjs',
  'scripts/google-auth.test.mjs',
  'scripts/google-connect.test.mjs',
  'scripts/google-mcp.test.mjs',
  'scripts/mcp-hub.test.mjs',
  'scripts/bot-routines.test.mjs',
  'scripts/scheduler.test.mjs',
  'scripts/vps-deployer.test.mjs',
  'scripts/device-link.test.mjs',
  'scripts/assistant-hosts.test.mjs',
  'scripts/mcp-identity.test.mjs',
  'scripts/marketplace-origin.test.mjs',
  'scripts/installer-assets.test.mjs',
  'scripts/bundle-node.test.mjs',
  'scripts/diagnostics.test.mjs',
  'scripts/system-stats.test.mjs',
]

const SECURITY_TESTS = ['scripts/updater.test.mjs']

function runBatch(files, extraEnv) {
  const res = spawnSync(process.execPath, ['--test', ...files], {
    cwd: DESKTOP_ROOT,
    stdio: 'inherit',
    env: { ...process.env, ...extraEnv },
  })
  return res.status ?? 1
}

const coreCode = runBatch(CORE_TESTS, {
  HSOCIAL_TEST_SKIP_UPDATER: '1',
})
if (coreCode !== 0 || coreOnly) process.exit(coreCode)

const secCode = runBatch(SECURITY_TESTS, {
  HSOCIAL_TEST_SKIP_UPDATER: '1',
})
process.exit(secCode)
