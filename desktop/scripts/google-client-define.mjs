// The Google client built into official packages: desktop/google-client.json, as downloaded from
// Google Cloud. Without the file the package still works and says that sign-in is not set up.
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export function googleClientDefine(file = fileURLToPath(new URL('../google-client.json', import.meta.url))) {
  if (!existsSync(file)) return 'null'
  const data = JSON.parse(readFileSync(file, 'utf8'))
  const { client_id, client_secret } = data.installed ?? data
  if (!client_id) throw new Error('desktop/google-client.json must be the JSON of a Google OAuth client of type "Desktop app"')
  return JSON.stringify({ installed: { client_id, ...(client_secret && { client_secret }) } })
}
