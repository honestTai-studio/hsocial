import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { AgentLogin } from './agent-login.mjs'
import { buildAgentEnv } from './cli-runner.mjs'

// Whether an agent on this machine has an account or a key to work with. Only looks at which
// credentials exist, never at whether they still work, and returns nothing but yes, no or unknown.

const json = async (file) => { try { return JSON.parse(await readFile(file, 'utf8')) } catch { return null } }
const any = (env, names) => names.some((name) => Boolean(env[name]?.trim()))
const cleanLabel = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 160) : null)

function decodeJwtDisplayLabel(token) {
  if (typeof token !== 'string' || !token.includes('.')) return null
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'))
    return cleanLabel(payload?.email) || cleanLabel(payload?.name)
  } catch {
    return null
  }
}

function antigravityAppStoragePath(home, env, platform) {
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'Antigravity', 'app_storage.json')
  if (platform === 'win32') return join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'Antigravity', 'app_storage.json')
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'Antigravity', 'app_storage.json')
}

/** Reads only non-secret display identifiers (email/display name) for already-authenticated local accounts. */
export async function readAccountLabel(id, { home = homedir(), env = process.env, platform = process.platform } = {}) {
  if (id === 'claude-code') {
    const state = await json(join(env.CLAUDE_CONFIG_DIR || home, '.claude.json'))
    const acct = state?.oauthAccount
    return cleanLabel(acct?.emailAddress) || cleanLabel(acct?.displayName) || cleanLabel(acct?.fullName)
  }
  if (id === 'codex') {
    const auth = await json(join(env.CODEX_HOME || join(home, '.codex'), 'auth.json'))
    return decodeJwtDisplayLabel(auth?.tokens?.id_token)
  }
  if (id === 'antigravity') {
    const storage = await json(antigravityAppStoragePath(home, env, platform))
    return cleanLabel(storage?.['agy.onboarding.lastLoginUsername'])
  }
  return null
}

const CHECKS = {
  'claude-code': async (home, env) => {
    const dir = env.CLAUDE_CONFIG_DIR || join(home, '.claude')
    const [creds, state] = await Promise.all([json(join(dir, '.credentials.json')), json(join(env.CLAUDE_CONFIG_DIR || home, '.claude.json'))])
    return any(env, ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'])
      || Boolean(creds?.claudeAiOauth?.accessToken || creds?.accessToken || state?.oauthAccount || state?.primaryApiKey)
  },
  kimi: async (home, env) => {
    const saved = await json(join(env.KIMI_CODE_HOME || join(home, '.kimi-code'), 'credentials', 'kimi-code.json'))
    return Boolean(saved?.refresh_token || saved?.access_token)
  },
  codex: async (home, env) => {
    const auth = await json(join(env.CODEX_HOME || join(home, '.codex'), 'auth.json'))
    return any(env, ['OPENAI_API_KEY', 'CODEX_API_KEY']) || Boolean(auth?.tokens?.access_token || auth?.OPENAI_API_KEY)
  },
}

/**
 * @param providers (agentId) => whether a provider of the user's own is in use
 * @returns { [agentId]: true | false | null } null: this agent cannot be checked
 */
export async function readSignIns(ids, { home = homedir(), env = process.env, providers = async () => false } = {}) {
  return Object.fromEntries(await Promise.all(ids.map(async (id) => [
    id, Object.hasOwn(CHECKS, id) ? Boolean(await providers(id).catch(() => false)) || await CHECKS[id](home, env) : null,
  ])))
}

/** Official sign-in for the agents of this device. Same for the desktop bridge and the headless daemon. */
export const createAgentLogin = ({ acpHost, providerSwitch, getQuotaReader = () => null, onSignedIn = () => {} }) => new AgentLogin({
  resolveBinary: (id) => acpHost.agentBinary(id),
  env: () => buildAgentEnv(),
  spawn: (...args) => acpHost.spawnAgent(...args),
  signedIn: async (id, { refresh = false } = {}) => {
    if (id === 'antigravity') {
      const reader = getQuotaReader?.()
      if (refresh) reader?.invalidate?.()
      let agy = null
      if (typeof reader?.readAntigravity === 'function') {
        agy = await reader.readAntigravity({ forceRefresh: refresh }).catch(() => null)
      } else if (typeof reader?.getAll === 'function') {
        const res = await reader.getAll({ forceRefresh: refresh }).catch(() => null)
        agy = res?.providers?.find((p) => p.agentId === 'antigravity') ?? null
      }
      if (agy?.status === 'ok' || agy?.status === 'connected_no_window') return true
      if (agy?.status === 'needs_login' || agy?.status === 'not_installed') return false
      return null
    }
    return (await readSignIns([id]))[id]
  },
  accountLabel: async (id) => readAccountLabel(id),
  onSignedIn: async (id) => {
    getQuotaReader?.()?.invalidate?.()
    // Signing in means using that account, not the provider that was set before.
    if (await providerSwitch.active(id).catch(() => false)) await providerSwitch.use(id, 'official')
    else acpHost.onAgentConfigChanged(id)
    await onSignedIn(id)
  },
})
