import { chmodSync, existsSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// npm strips the executable bit from the macOS prebuilt spawn helper.
export function preparePty(root) {
  if (process.platform !== 'darwin') return
  for (const folder of [`prebuilds/darwin-${process.arch}`, 'build/Release']) {
    const helper = join(root, 'node_modules/node-pty', folder, 'spawn-helper')
    if (existsSync(helper) && lstatSync(helper).isFile()) chmodSync(helper, 0o755)
  }
}
preparePty(fileURLToPath(new URL('../', import.meta.url)))
