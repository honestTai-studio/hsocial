import type { MobileDeviceSummary, MobileLinkStatus, RelayServerProfile, RemotePeerSummary } from '../types'

type Text = (zh: string, en: string) => string

export interface LinkSummary {
  tone: 'ok' | 'wait' | 'bad' | 'off'
  label: string
  hint: string
  /** Show "add a server": nothing can carry the connection once the devices are on different networks. */
  needsServer: boolean
}

type Status = Pick<MobileLinkStatus, 'enabled' | 'lanListening' | 'relays' | 'relayUrl' | 'relayConnection'>
type Peer = Pick<RemotePeerSummary, 'online' | 'revoked' | 'transport'> & { relays?: string[] }
type Device = Pick<MobileDeviceSummary, 'online' | 'transport'>

/** One badge and one sentence for the whole page. The route is always picked by the app. */
export function summarizeLink(status: Status | null, peers: Peer[], devices: Device[], t: Text): LinkSummary {
  if (!status) return { tone: 'wait', label: t('正在读取…', 'Loading…'), hint: '', needsServer: false }
  const online = [...peers.filter((peer) => !peer.revoked), ...devices].filter((item) => item.online)
  const relays = status.relays ?? (status.relayUrl ? [{ url: status.relayUrl, connection: status.relayConnection ?? 'off' }] : [])
  const relayOnline = relays.some((relay) => relay.connection === 'online')
  const auto = t('在家走局域网，出门走最快的中继，都是自动的。', 'Local network at home, the fastest relay when you are out. It is all automatic.')
  const lanOnly = t('现在走局域网。出门也想用，就添加一台服务器。', 'Using the local network. Add a server to connect when you are out.')

  if (online.length) {
    const lan = online.some((item) => item.transport === 'lan')
    return {
      tone: 'ok',
      label: lan ? t('已连接 · 局域网', 'Connected · Local network') : t('已连接 · 中继', 'Connected · Relay'),
      hint: relays.length || !lan ? auto : lanOnly,
      needsServer: false,
    }
  }
  if (!status.enabled) {
    return { tone: 'off', label: t('未开启', 'Off'), hint: t('添加设备时会自动开启。', 'Turns on when you add a device.'), needsServer: false }
  }
  if (relayOnline) return { tone: 'ok', label: t('可以远程', 'Ready'), hint: auto, needsServer: false }
  if (relays.some((relay) => relay.connection === 'connecting')) {
    return { tone: 'wait', label: t('正在连接…', 'Connecting…'), hint: auto, needsServer: false }
  }
  if (relays.length) {
    return {
      tone: 'bad',
      label: t('现在不能远程', 'Remote unavailable'),
      hint: t('中继连不上，会自动重试。', 'The relay cannot be reached. Retrying automatically.'),
      needsServer: false,
    }
  }
  // The server is there but does not answer: asking for another one would be wrong.
  if (peers.some((peer) => !peer.revoked && peer.relays?.length)) {
    return {
      tone: 'bad',
      label: t('设备离线', 'Device offline'),
      hint: t('设备没有响应，恢复后会自动连上。', 'The device does not answer. It reconnects by itself once it is back.'),
      needsServer: false,
    }
  }
  if (!peers.length && !devices.length && status.lanListening) {
    return { tone: 'ok', label: t('局域网可用', 'Local network ready'), hint: lanOnly, needsServer: false }
  }
  return {
    tone: 'bad',
    label: t('现在不能远程', 'Remote unavailable'),
    hint: t('两台设备不在同一网络，也没有服务器可以中转。', 'The devices are on different networks and there is no server between them.'),
    needsServer: true,
  }
}

/** "香港中继 · 38 ms", "局域网 · 2 ms" or "离线". */
export function routeText(
  item: { online: boolean; transport?: 'lan' | 'relay' | null; routeLabel?: string | null; latencyMs?: number | null },
  relays: Pick<RelayServerProfile, 'name' | 'url'>[],
  t: Text,
): string {
  if (!item.online) return t('离线', 'Offline')
  const relay = item.transport === 'relay' ? relays.find((entry) => entry.url === item.routeLabel)?.name : null
  const route = item.transport === 'lan' ? t('局域网', 'Local network') : item.transport === 'relay' ? relay || t('中继', 'Relay') : t('在线', 'Online')
  return item.latencyMs ? `${route} · ${Math.round(item.latencyMs)} ms` : route
}

/** Accepts `1.2.3.4`, `root@1.2.3.4:2222` and a pasted `ssh -p 2222 root@1.2.3.4`. */
export function parseServerAddress(raw: string): { host: string; port?: number; username?: string } {
  let text = raw.trim()
  let port: number | undefined
  if (/^ssh\s/i.test(text)) {
    const flag = /\s-p\s*(\d+)/.exec(text)
    if (flag) port = Number(flag[1])
    text = text.replace(/\s-[pi]\s*\S+/g, '').split(/\s+/).filter((part) => !part.startsWith('-'))[1] ?? ''
  }
  const match = /^(?:([a-zA-Z0-9._-]+)@)?([a-zA-Z0-9.-]+|\[?[0-9a-fA-F:]*:[0-9a-fA-F:]+\]?)(?::(\d+))?$/.exec(text)
  if (!match) return { host: raw.trim() }
  if (match[3] && !(match[2].includes(':') && !match[2].startsWith('['))) port = Number(match[3])
  return { host: match[2], ...(port && { port }), ...(match[1] && { username: match[1] }) }
}
