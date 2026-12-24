// Connects the one Google sign-in to the assistants and to every agent session.
// The desktop app and the headless node share this wiring.
import { join } from 'node:path'
import { GoogleAuth } from './google-auth.mjs'
import { GOOGLE_CLIENT } from './google-client.mjs'

const KEPT = ['messageId', 'replyAll', 'replyThreadId', 'replyToMessageId', 'includeSignature', 'to', 'cc', 'bcc', 'subject']

/** Exactly what the card showed: its text, and nothing hidden in an HTML part. */
export function approvedMail(draft) {
  const { tool, input } = draft.mail
  const args = Object.fromEntries(KEPT.filter((k) => input[k] !== undefined).map((k) => [k, input[k]]))
  args[tool === 'forward' ? 'forwardText' : 'body'] = draft.content
  return { tool, args }
}

export function connectGoogle({ home, acpHost, workbenchManager, getBots, emitEvent, client = GOOGLE_CLIENT, borrowsClient = false, fetchImpl }) {
  let connected = false
  const auth = new GoogleAuth({
    homeDir: join(home, 'google'), client, borrowsClient, fetchImpl,
    onChange: (status) => {
      emitEvent({ channel: 'google:updated', google: status })
      if (status.connected && !connected) void getBots()?.onGoogleConnected()
      connected = status.connected
    },
  })
  workbenchManager.google = auth
  acpHost.attachGoogle(auth, {
    outbox: async (sessionId, mail) => Boolean(await getBots()?.addMailDraft(sessionId, mail)),
    needsSignIn: (sessionId) => getBots()?.needGoogle(sessionId),
    isAssistant: (sessionId) => Boolean(getBots()?.isAssistantSession(sessionId)),
  })
  return {
    auth,
    init: async () => { connected = (await auth.init()).connected },
    connected: () => auth.status().connected,
    sendMail: async (draft) => {
      const { tool, args } = approvedMail(draft)
      await acpHost.google.callApproved('gmail', tool, args)
    },
    /** `call(hostId, method, params)` reaches a paired computer. */
    rpc: async (method, params, call) => {
      const hostId = String(params.hostId ?? '')
      const remote = hostId && hostId !== 'local' && call ? (m, p = {}) => call(hostId, m, p) : null
      if (method === 'google.status') {
        if (!remote) return { google: auth.status() }
        const { google } = await remote(method)
        return { google: { ...google, available: google.available || auth.status().available } }
      }
      if (method === 'google.cancel') { auth.cancelSignIn(); return { google: auth.status() } }
      if (method === 'google.signOut') return { google: remote ? (await remote(method)).google : await auth.signOut() }
      if (method === 'google.begin') return auth.begin({ redirectUri: params.redirectUri, client: params.client })
      if (method === 'google.finish') return { google: await auth.finish({ state: params.state, code: params.code }) }
      if (method === 'google.signIn') {
        return auth.signIn(remote ? { begin: (p) => remote('google.begin', p), finish: (p) => remote('google.finish', p) } : undefined)
      }
      throw Object.assign(new Error(`未知方法：${method}`), { code: 'USAGE' })
    },
    dispose: () => auth.dispose(),
  }
}
