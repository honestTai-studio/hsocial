// Assistants live on cloud servers only: they have to be awake when this computer is not.
import { useEffect, useMemo, useState } from 'react'
import type { BotsSnapshot, BotSummary, RemotePeerSummary } from '../types'
import { rpc, subscribeEvents } from './api'

export interface Assistant { hostId: string; hostName: string; bot: BotSummary }

const CHOICE_KEY = 'hsocial-assistant'
const EMPTY: BotsSnapshot = { bots: [], drafts: [], templates: [], pendingDraftCount: 0 }
const isSnapshot = (x: unknown): x is BotsSnapshot =>
  Array.isArray((x as BotsSnapshot | null)?.bots) && Array.isArray((x as BotsSnapshot).drafts) && Array.isArray((x as BotsSnapshot).templates)

export const assistantServers = (peers: RemotePeerSummary[]) => peers.filter((p) => p.headless && !p.revoked)

/** The last one used, otherwise the personal assistant that is switched on. */
export function pickAssistant(all: Assistant[], choice: string | null): Assistant | null {
  const personal = (list: Assistant[]) => list.find((a) => a.bot.templateId === 'assistant') ?? list[0]
  return all.find((a) => `${a.hostId}:${a.bot.id}` === choice)
    ?? personal(all.filter((a) => a.bot.enabled))
    ?? personal(all)
    ?? null
}

export function useAssistants(peers: RemotePeerSummary[]) {
  const [remote, setRemote] = useState<Record<string, BotsSnapshot | null>>({})
  const [choice, setChoice] = useState(() => localStorage.getItem(CHOICE_KEY))
  const servers = useMemo(() => assistantServers(peers), [peers])
  const onlineIds = servers.filter((p) => p.online).map((p) => p.hostId).join(',')

  useEffect(() => {
    let live = true
    for (const hostId of onlineIds ? onlineIds.split(',') : []) {
      void rpc<BotsSnapshot>('peers.bots', { hostId })
        .then((snap) => { if (live && isSnapshot(snap)) setRemote((prev) => ({ ...prev, [hostId]: snap })) })
        // null: asked and got nothing. Do not keep the page waiting for it.
        .catch(() => { if (live) setRemote((prev) => ({ ...prev, [hostId]: prev[hostId] ?? null })) })
    }
    return () => { live = false }
  }, [onlineIds])

  useEffect(() => subscribeEvents((ev) => {
    if (ev.channel !== 'peer:event') return
    const inner: unknown = ev.event
    if ((inner as { channel?: string } | null)?.channel === 'bots:updated' && isSnapshot(inner)) setRemote((prev) => ({ ...prev, [ev.hostId]: inner }))
  }, () => {}), [])

  const all: Assistant[] = servers.flatMap((p) => (remote[p.hostId]?.bots ?? []).map((bot) => ({ hostId: p.hostId, hostName: p.name, bot })))
  const current = pickAssistant(all, choice)
  // Without an assistant yet, the page still talks to the server that can hold one.
  const hostId = current?.hostId ?? (servers.find((p) => p.online) ?? servers[0])?.hostId ?? ''
  return {
    all, current, hostId, servers,
    peer: servers.find((p) => p.hostId === hostId) ?? null,
    snapshot: remote[hostId] || EMPTY,
    waiting: servers.some((p) => p.online && remote[p.hostId] === undefined),
    choose: (host: string, botId: string | null) => {
      const next = botId ? `${host}:${botId}` : null
      setChoice(next)
      if (next) localStorage.setItem(CHOICE_KEY, next)
      else localStorage.removeItem(CHOICE_KEY)
    },
  }
}
