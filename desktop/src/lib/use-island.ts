// Feeds the Dynamic Island: loads the details behind each "Needs you" row and carries its actions out.
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AcpEntry } from '../types'
import { isMacDesktop, rpc } from './api'
import { useDesktopI18n } from './i18n'
import {
  ISLAND_OPEN_MS,
  islandItemFor,
  sortIslandItems,
  type IslandAction,
  type IslandItem,
  type IslandPayload,
  type IslandRun,
} from './island-queue'
import type { NeedsYouItem } from './session-attention'
import { notifyToolActivity } from './tool-activity'

export interface IslandNews {
  id: string
  sessionId: string
  hostId: string
  agentId: string
  title: string
  projectName?: string | null
  text: string
  kind?: 'done' | 'error'
  isSchedule?: boolean
  tab?: 'schedules'
  scheduleKey?: string
}

export interface IslandScreen {
  /** A notch screen is connected. Always false outside macOS. */
  notch: boolean
  /** It is the only screen, so the island is certain to be in view. */
  sole: boolean
}

export function useIslandScreen(): IslandScreen {
  const [screen, setScreen] = useState<IslandScreen>({ notch: false, sole: false })
  useEffect(() => {
    if (!isMacDesktop()) return
    let live = true
    let off: (() => void) | null = null
    void invoke<IslandScreen>('island_get_geometry').then((g) => { if (live) setScreen(g) }).catch(() => {})
    void listen<IslandScreen>('hsocial:island-available', (ev) => { if (live) setScreen(ev.payload) }).then((fn) => (live ? (off = fn) : fn()))
    return () => {
      live = false
      off?.()
    }
  }, [])
  return screen
}

export function useIsland(o: {
  enabled: boolean
  inlineApprovals: boolean
  /** The island is switched off, but control of the computer must stay visible. */
  driveOnly?: boolean
  needs: NeedsYouItem[]
  replies: Record<string, string>
  /** The session on screen while the window is focused: its cards would only repeat what's visible. */
  viewingKey: string | null
  drive: { leaseId?: string; sessionId: string; projectId: string | null; agentId: string; title: string; window: string; whole?: boolean; held: boolean; silent?: boolean } | null
  runs: IslandRun[]
  runningCount: number
  agentName: (hostId: string, agentId: string) => string
  hostName: (hostId: string) => string
  onOpen: (hostId: string, sessionId: string) => void
  onOpenSchedules?: (hostId: string, scheduleKey?: string) => void
}) {
  const { t, isEn } = useDesktopI18n()
  const [details, setDetails] = useState<Record<string, { sig: string; entries: AcpEntry[] | null }>>({})
  const [news, setNews] = useState<IslandNews[]>([])
  const [notice, setNotice] = useState<IslandPayload['notice']>(null)
  const active = o.enabled && isMacDesktop()

  const announce = useCallback((item: IslandNews) => {
    const kind = item.kind ?? 'done'
    setNews((prev) => [
      ...prev.filter((n) => (item.sessionId ? (n.sessionId !== item.sessionId || n.hostId !== item.hostId) : n.id !== item.id)),
      item,
    ].slice(-5))
    window.setTimeout(() => setNews((prev) => prev.filter((n) => n.id !== item.id)), ISLAND_OPEN_MS[kind] + 400)
  }, [])

  // Rows only carry counts. Read the command, question or error itself from the session's host.
  const requested = useRef<Record<string, string>>({})
  useEffect(() => {
    if (!active || o.driveOnly) return
    const wanted = new Set(o.needs.map((n) => n.key))
    for (const key of Object.keys(requested.current)) if (!wanted.has(key)) delete requested.current[key]
    setDetails((prev) => (Object.keys(prev).every((k) => wanted.has(k)) ? prev : Object.fromEntries(Object.entries(prev).filter(([k]) => wanted.has(k)))))
    for (const need of o.needs) {
      if (need.kind === 'reply') continue
      const sig = `${need.kind}:${need.updatedAt}`
      if (requested.current[need.key] === sig) continue
      requested.current[need.key] = sig
      const remote = need.hostId !== 'local'
      void rpc<{ session: { entries: AcpEntry[] } | null }>(remote ? 'peers.sessionDetail' : 'acp.getSession', {
        ...(remote && { hostId: need.hostId }),
        sessionId: need.sessionId,
      })
        .then((r) => r.session?.entries ?? null)
        .catch(() => null)
        .then((entries) => {
          if (requested.current[need.key] !== sig) return
          // Unreadable right now: allow another try on the next update instead of showing half a card.
          if (!entries) delete requested.current[need.key]
          else setDetails((prev) => ({ ...prev, [need.key]: { sig, entries } }))
        })
    }
  }, [active, o.driveOnly, o.needs])

  const items = useMemo<IslandItem[]>(() => {
    if (!active) return []
    const cards: IslandItem[] = (o.driveOnly ? [] : o.needs).flatMap((need) => {
      if (need.key === o.viewingKey) return []
      const detail = details[need.key]
      if (need.kind !== 'reply' && !detail) return []
      const card = islandItemFor(need, detail?.entries ?? null, {
        agentName: o.agentName(need.hostId, need.agentId),
        hostLabel: o.hostName(need.hostId),
        inlineApprovals: o.inlineApprovals,
        reply: o.replies[need.key],
        en: isEn,
      })
      return card ? [card] : []
    })
    if (o.drive && `local:${o.drive.sessionId}` !== o.viewingKey) {
      cards.push({
        kind: 'drive',
        // Stable across app switches and focus toggles within the same computer lease.
        id: `drive:${o.drive.leaseId || o.drive.sessionId}`,
        sessionId: o.drive.sessionId,
        hostId: 'local',
        agentId: o.drive.agentId,
        agentName: o.agentName('local', o.drive.agentId),
        where: o.drive.title,
        window: o.drive.window,
        held: o.drive.held,
        silent: o.drive.silent,
      })
    }
    for (const n of o.driveOnly ? [] : news) {
      cards.push({
        kind: n.kind ?? 'done',
        id: n.id,
        sessionId: n.sessionId,
        hostId: n.hostId,
        agentId: n.agentId,
        agentName: n.isSchedule && n.agentId === 'schedule' ? t('定时任务', 'Schedule') : o.agentName(n.hostId, n.agentId),
        where: [n.title, o.hostName(n.hostId), n.projectName].filter(Boolean).join(' · '),
        text: n.text,
        ...(n.isSchedule ? { isSchedule: true } : {}),
        ...(n.tab ? { tab: n.tab } : {}),
        ...(n.scheduleKey ? { scheduleKey: n.scheduleKey } : {}),
      })
    }
    return sortIslandItems(cards)
  }, [active, details, isEn, news, o.agentName, o.drive, o.driveOnly, o.hostName, o.inlineApprovals, o.needs, o.replies, o.viewingKey])

  const lastPayload = useRef('')
  useEffect(() => {
    if (!isMacDesktop()) return
    const payload: IslandPayload = {
      visible: active && (items.length > 0 || (!o.driveOnly && o.runningCount > 0)),
      en: isEn,
      items,
      runs: active && !o.driveOnly ? o.runs.slice(0, 3) : [],
      runningCount: active && !o.driveOnly ? o.runningCount : 0,
      notice,
    }
    // Native work only when what the island shows actually changes.
    const key = JSON.stringify(payload)
    if (key === lastPayload.current) return
    lastPayload.current = key
    void invoke('island_sync', { payload }).catch(() => { lastPayload.current = '' })
  }, [active, isEn, items, notice, o.driveOnly, o.runningCount, o.runs])

  const ref = useRef(o)
  ref.current = o
  const actRef = useRef<(a: IslandAction) => Promise<void>>(async () => {})
  actRef.current = async (a) => {
    if (a.type === 'focus') {
      setNews((prev) => prev.filter((n) => n.id !== a.id))
      if (a.sessionId) ref.current.onOpen(a.hostId, a.sessionId)
      else if (a.tab === 'schedules') ref.current.onOpenSchedules?.(a.hostId, a.scheduleKey)
      return
    }
    const { item } = a
    const remote = item.hostId !== 'local'
    const at = { ...(remote && { hostId: item.hostId }), sessionId: item.sessionId }
    setNotice(null)
    try {
      let ok = true
      if ((a.type === 'allow' || a.type === 'reject') && item.kind === 'approval') {
        ok = (await rpc<{ ok: boolean }>(remote ? 'peers.permission' : 'acp.permission', {
          ...at,
          permissionId: item.permissionId,
          decision: a.type === 'allow' ? 'allow_once' : 'reject',
        })).ok
      } else if (a.type === 'answer' && item.kind === 'question' && item.choice) {
        ok = (await rpc<{ ok: boolean }>(remote ? 'peers.answerQuestion' : 'acp.answerQuestion', {
          ...at,
          questionId: item.choice.questionId,
          action: 'accept',
          answers: { [item.choice.fieldId]: a.value },
        })).ok
      } else if (item.kind === 'drive') {
        await rpc('workspace.computer', { action: a.type, sessionId: item.sessionId, projectId: ref.current.drive?.projectId ?? null })
        window.dispatchEvent(new Event('hsocial:computer-changed'))
        notifyToolActivity()
        // Unlocks the card; the new state arrives with the next status read.
        setNotice({ id: item.id, text: '' })
      }
      if (!ok) setNotice({ id: item.id, text: t('已经处理过或已过期', 'Already handled or expired') })
    } catch {
      setNotice({ id: item.id, text: t('没有成功，请打开会话处理', 'That didn’t work. Open the session.') })
    }
  }
  useEffect(() => {
    if (!isMacDesktop()) return
    let live = true
    let off: (() => void) | null = null
    void listen<IslandAction>('hsocial:island-action', (ev) => { if (live) void actRef.current(ev.payload) }).then((fn) => (live ? (off = fn) : fn()))
    return () => {
      live = false
      off?.()
    }
  }, [])

  return { announce }
}
