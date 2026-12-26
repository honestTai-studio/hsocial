import {
  ArrowLeft, ArrowRight, Check, Chrome, CircleAlert, Copy, Download, ExternalLink, FileUp, Globe2, Hand, Laptop, Loader2, Maximize2, Minimize2,
  MoreHorizontal, Plus, Power, RotateCw, Smartphone, Sparkles, Tablet, Trash2, X,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { openExternalUrl, pickLocalPath, rpc } from '../lib/api'
import { useBrowserLive, type BrowserPreset, type BrowserSelect, type BrowserState } from '../lib/browser-live'
import { useDesktopI18n } from '../lib/i18n'
import { notifyToolActivity } from '../lib/tool-activity'
import { BrowserImport, type ExternalBrowserInfo } from './BrowserImport'
import { BrowserStage } from './BrowserStage'
import { ToolControlBar } from './ToolControlBar'

const MODE_KEY = 'hsocial-browser-mode'
const PROFILE_KEY = 'hsocial-browser-profile'
const CHANNEL_KEY = 'hsocial-browser-channel'

type BrowserModePref = 'auto' | 'desktop' | 'managed'

function savedMode(): BrowserModePref {
  try {
    const raw = localStorage.getItem(MODE_KEY)
    if (raw === 'auto' || raw === 'desktop' || raw === 'managed') return raw
  } catch {}
  return 'auto'
}

function savedProfile() {
  try {
    return localStorage.getItem(PROFILE_KEY) || 'default'
  } catch {
    return 'default'
  }
}

function savedChannel() {
  try {
    const raw = localStorage.getItem(CHANNEL_KEY)
    if (raw && ['stable', 'edge', 'canary', 'beta', 'dev', 'chromium'].includes(raw)) return raw
  } catch {}
  return 'stable'
}

/** The bridge forgets the choice when it restarts; an agent may open the browser before this panel does. */
export function syncBrowserProfile() {
  void rpc('workspace.browser', {
    action: 'setProfile',
    mode: savedMode(),
    profile: savedProfile(),
    channel: savedChannel(),
  }).catch(() => {})
}

const EXAMPLE_TASKS = [
  { zh: '打开 GitHub Trending，把今天前 10 个项目整理成表格', en: 'Open GitHub Trending and put today\'s top 10 projects in a table' },
  { zh: '打开我的本地网页，检查桌面和手机尺寸下的显示问题', en: 'Open my local site and check how it looks at desktop and phone sizes' },
  { zh: '打开 Hacker News，总结首页最热的 5 条讨论', en: 'Open Hacker News and summarise the 5 hottest discussions' },
]
const CHANNELS = [['stable', 'Google Chrome'], ['edge', 'Microsoft Edge'], ['canary', 'Chrome Canary'], ['chromium', 'Chromium']]

export function BrowserPane({ sessionId, projectId, agentName, onSuggestTask }: {
  sessionId: string | null
  projectId: string | null
  agentName?: string
  onSuggestTask?: (text: string) => void
}) {
  const { t } = useDesktopI18n()
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const addressRef = useRef<HTMLInputElement>(null)
  const [select, setSelect] = useState<BrowserSelect | null>(null)
  const [cursor, setCursor] = useState('default')
  const [nudge, setNudge] = useState(0)
  const [typing, setTyping] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [opening, setOpening] = useState(false)
  const [menu, setMenu] = useState<'more' | 'device' | 'errors' | null>(null)
  const [logs, setLogs] = useState<Array<{ level: string; text: string }>>([])
  const [modePref, setModePref] = useState<BrowserModePref>(savedMode)
  const [headlessOnly, setHeadlessOnly] = useState(false)
  const [channel, setChannel] = useState(savedChannel)
  const [profile, setProfile] = useState(savedProfile)
  const [profiles, setProfiles] = useState<string[]>(['default'])
  const [external, setExternal] = useState<ExternalBrowserInfo[]>([])
  const [importing, setImporting] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [large, setLarge] = useState(false)

  const blocked = useCallback(() => setNudge((n) => n + 1), [])
  const { state, call, view, input, message, setMessage } = useBrowserLive({
    projectId, sessionId,
    draw: (picture) => {
      const canvas = canvasRef.current
      if (!canvas) return
      if (canvas.width !== picture.width || canvas.height !== picture.height) {
        canvas.width = picture.width
        canvas.height = picture.height
      }
      canvas.getContext('2d', { alpha: false })?.drawImage(picture, 0, 0)
    },
    onSelect: setSelect,
    onCursor: setCursor,
    onBlocked: blocked,
  })
  const page: BrowserState = state ?? { open: false }
  const tab = page.tabs?.find((x) => x.active)
  const blank = !page.url || page.url === 'about:blank'
  const own = page.open ? page.mode === 'desktop' : (!headlessOnly && modePref === 'desktop')
  const agent = agentName || 'Agent'

  const run = useCallback(async (action: string, extra: Record<string, unknown> = {}) => {
    setError('')
    setMessage('')
    try {
      return await call(action, extra)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      return null
    } finally {
      if (['take', 'release', 'answer', 'close'].includes(action)) notifyToolActivity()
    }
  }, [call, setMessage])

  useEffect(() => { setSelect(null) }, [page.url, tab?.targetId, page.driving])
  useEffect(() => {
    try {
      localStorage.setItem(MODE_KEY, modePref)
      localStorage.setItem(PROFILE_KEY, profile)
      localStorage.setItem(CHANNEL_KEY, channel)
    } catch {}
    syncBrowserProfile()
  }, [modePref, profile, channel])

  const loadProfiles = useCallback(async () => {
    const res = await call<{
      profiles: string[]
      external: ExternalBrowserInfo[]
      headlessOnly?: boolean
    }>('listProfiles').catch(() => null)
    if (res?.profiles.length) setProfiles(res.profiles)
    if (res) {
      setExternal(res.external)
      if (typeof res.headlessOnly === 'boolean') setHeadlessOnly(res.headlessOnly)
    }
  }, [call])

  useEffect(() => { void loadProfiles() }, [loadProfiles])

  const go = async (raw: string) => {
    const url = raw.trim()
    if (!url || opening) return
    setTyping(null)
    addressRef.current?.blur()
    setOpening(true)
    const navExtra: Record<string, unknown> = { url }
    if (!page.open) {
      if (headlessOnly || modePref === 'managed') {
        navExtra.profile = profile
      } else if (modePref === 'desktop') {
        navExtra.mode = 'desktop'
        navExtra.channel = channel
      } else {
        navExtra.mode = 'auto'
        navExtra.channel = channel
      }
    }
    await run('navigate', navExtra)
    setOpening(false)
  }
  const pickAuto = async () => {
    setModePref('auto')
    setMenu(null)
    if (!page.open || blank) return
    if (page.mode !== 'desktop') {
      await run('close')
      await run('navigate', { url: page.url, mode: 'auto', channel })
    }
  }
  const pickProfile = async (next: string) => {
    setModePref('managed')
    setProfile(next)
    setMenu(null)
    if (!page.open) return
    // The page moves over, so that the change is visible right away.
    if (blank || own) await run('close')
    else await run('navigate', { url: page.url, profile: next })
  }
  const newTab = async () => {
    if (await run('newTab')) window.setTimeout(() => addressRef.current?.focus(), 60)
  }
  const shortcut = (code: string) => {
    if (code === 'KeyL') addressRef.current?.focus()
    else if (code === 'KeyR') void run('reload')
    else if (code === 'KeyT') void newTab()
    else if (code === 'BracketLeft') void run('back')
    else if (code === 'BracketRight') void run('forward')
    else return false
    return true
  }

  useEffect(() => {
    if (!menu) return
    const onDown = (e: MouseEvent) => { if (!(e.target as Element).closest?.('[data-browser-menu]')) setMenu(null) }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      setMenu(null)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [menu])

  // The same page is moved between the panel and the large view, so nothing reloads or flickers.
  const slotRef = useRef<HTMLDivElement>(null)
  const [host] = useState(() => {
    const el = document.createElement('div')
    el.className = 'flex min-h-0 flex-1 flex-col'
    return el
  })
  const largeRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    (large ? largeRef.current : slotRef.current)?.appendChild(host)
  }, [large, host])
  useEffect(() => { if (!page.open) setLarge(false) }, [page.open])

  const profileName = (p: string) => (p === 'default' ? t('默认', 'Default') : p === 'ephemeral' ? t('无痕（关闭即清除）', 'Private (cleared on close)') : p)
  const devices: Array<[BrowserPreset, string, ReactNode]> = [
    ['auto', t('自动', 'Automatic'), <Sparkles key="a" size={13} />],
    ['desktop', t('桌面', 'Desktop'), <Laptop key="d" size={13} />],
    ['tablet', t('平板 768', 'Tablet 768'), <Tablet key="t" size={13} />],
    ['mobile', t('手机 390', 'Phone 390'), <Smartphone key="m" size={13} />],
    ['fit', t('跟随面板宽度', 'Panel width'), <Maximize2 key="f" size={13} />],
  ]
  const busy = opening || page.loading || page.starting
  const icon = 'hs-icon-btn !size-7 shrink-0'
  const askable = !!page.open && !!page.ask

  const content = (
    <div className="flex min-h-0 flex-1 flex-col text-xs" style={{ color: 'var(--text-secondary)', background: 'var(--bg-sheet)' }}>
      {page.open && (
        <div role="tablist" className="flex h-9 shrink-0 items-end gap-0.5 overflow-x-auto px-2" style={{ background: 'var(--bg-subtle)' }}>
          {page.tabs?.map((x) => (
            <div
              key={x.targetId}
              className="group flex h-[30px] max-w-[180px] min-w-[72px] flex-1 items-center gap-1 rounded-t-[8px] pr-1 pl-2.5 text-[11.5px]"
              style={{ background: x.active ? 'var(--bg-sheet)' : undefined, color: x.active ? 'var(--text-primary)' : 'var(--text-tertiary)' }}
              onAuxClick={(e) => { if (e.button === 1 && !own) void run('closeTab', { targetId: x.targetId }) }}
            >
              {x.active && busy && <Loader2 size={11} className="shrink-0 animate-spin" />}
              <button type="button" role="tab" aria-selected={x.active} title={x.title} className="min-w-0 flex-1 truncate text-left"
                onClick={() => { if (!x.active) void run('switchTab', { targetId: x.targetId }) }}>
                {x.url === 'about:blank' ? t('新标签页', 'New tab') : x.title || x.url}
              </button>
              {!own && (
                <button type="button" aria-label={t('关闭标签页', 'Close tab')} title={t('关闭标签页', 'Close tab')}
                  className={`rounded p-0.5 hover:bg-[var(--bg-hover)] focus-visible:opacity-100 ${x.active ? 'opacity-70' : 'opacity-0 group-hover:opacity-70'}`}
                  onClick={() => void run('closeTab', { targetId: x.targetId })}>
                  <X size={11} />
                </button>
              )}
            </div>
          ))}
          <button type="button" className={`${icon} mb-px`} title={t('新标签页', 'New tab')} aria-label={t('新标签页', 'New tab')} onClick={() => void newTab()}>
            <Plus size={14} />
          </button>
        </div>
      )}

      <form className="flex h-10 shrink-0 items-center gap-0.5 border-b px-1.5" style={{ borderColor: 'var(--border-subtle)' }}
        onSubmit={(e) => { e.preventDefault(); void go(typing ?? page.url ?? '') }}>
        {page.open && (
          <>
            <button type="button" className={icon} disabled={!page.back} title={t('后退', 'Back')} aria-label={t('后退', 'Back')} onClick={() => void run('back')}><ArrowLeft size={14} /></button>
            <button type="button" className={icon} disabled={!page.forward} title={t('前进', 'Forward')} aria-label={t('前进', 'Forward')} onClick={() => void run('forward')}><ArrowRight size={14} /></button>
            <button type="button" className={icon} disabled={blank} title={page.loading ? t('停止', 'Stop') : t('刷新', 'Reload')} aria-label={page.loading ? t('停止', 'Stop') : t('刷新', 'Reload')}
              onClick={() => void run(page.loading ? 'stop' : 'reload')}>
              {page.loading ? <X size={14} /> : <RotateCw size={13} />}
            </button>
          </>
        )}
        <input
          ref={addressRef}
          type="text"
          aria-label={t('网页地址', 'Web address')}
          value={typing ?? (blank ? '' : page.url)}
          onChange={(e) => setTyping(e.target.value)}
          onFocus={(e) => e.currentTarget.select()}
          onBlur={() => { if (typing === page.url || typing === '') setTyping(null) }}
          onKeyDown={(e) => { if (e.key === 'Escape') { setTyping(null); e.currentTarget.blur() } }}
          placeholder={t('输入网址，或搜索', 'Enter an address or search')}
          spellCheck={false}
          className="hs-search-input mx-1 h-7 min-w-0 flex-1 px-2.5 text-[12px]"
        />
        {opening && !page.open && <Loader2 size={13} className="mx-1 shrink-0 animate-spin" />}
        {!!page.errors && !own && (
          <div className="relative shrink-0" data-browser-menu>
            <button type="button" className="flex h-7 items-center gap-1 rounded-[7px] px-1.5 text-[11px] hover:bg-[var(--bg-hover)]" style={{ color: 'var(--danger)' }}
              title={t('网页报错', 'Page errors')} aria-expanded={menu === 'errors'}
              onClick={() => {
                if (menu === 'errors') return setMenu(null)
                void call<{ logs: Array<{ level: string; text: string }> }>('console').then((r) => { setLogs(r.logs.filter((l) => l.level === 'error')); setMenu('errors') }).catch(blocked)
              }}>
              <CircleAlert size={13} />{page.errors}
            </button>
            {menu === 'errors' && (
              <Popover width={300}>
                <ul className="max-h-[220px] space-y-1 overflow-y-auto p-1.5">
                  {logs.map((l, i) => <li key={i} className="font-mono-code text-[11px] break-words" style={{ color: 'var(--text-secondary)' }}>{l.text}</li>)}
                </ul>
                {onSuggestTask && (
                  <Item icon={<Globe2 size={13} />} label={t(`让 ${agent} 处理`, `Ask ${agent} to fix`)} onClick={() => {
                    setMenu(null)
                    onSuggestTask(t(`网页 ${page.url} 有这些报错，请找到原因并修好：\n${logs.map((l) => `- ${l.text}`).join('\n')}`,
                      `The page ${page.url} has these errors. Find the cause and fix it:\n${logs.map((l) => `- ${l.text}`).join('\n')}`))
                  }} />
                )}
              </Popover>
            )}
          </div>
        )}
        {page.open && !own && (
          <div className="relative shrink-0" data-browser-menu>
            <button type="button" className={icon} title={t('页面尺寸', 'Page size')} aria-label={t('页面尺寸', 'Page size')} aria-expanded={menu === 'device'} onClick={() => setMenu(menu === 'device' ? null : 'device')}>
              {devices.find(([id]) => id === page.preset)?.[2] ?? <Laptop size={13} />}
            </button>
            {menu === 'device' && (
              <Popover width={170}>
                {devices.map(([id, label, glyph]) => (
                  <Item key={id} checked={page.preset === id} icon={glyph} label={label} onClick={() => { setMenu(null); void run('resize', { device: id }) }} />
                ))}
              </Popover>
            )}
          </div>
        )}
        {page.open && (
          <button type="button" className={icon} title={large ? t('回到侧栏', 'Back to panel') : t('放大', 'Enlarge')} aria-label={large ? t('回到侧栏', 'Back to panel') : t('放大', 'Enlarge')} onClick={() => setLarge((v) => !v)}>
            {large ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </button>
        )}
        <div className="relative shrink-0" data-browser-menu>
          <button type="button" className={icon} title={t('更多', 'More')} aria-label={t('更多', 'More')} aria-haspopup="menu" aria-expanded={menu === 'more'}
            onClick={() => { if (menu !== 'more') void loadProfiles(); setMenu(menu === 'more' ? null : 'more') }}>
            <MoreHorizontal size={15} />
          </button>
          {menu === 'more' && (
            <Popover width={234}>
              {page.open && !blank && (
                <>
                  <Item icon={<ExternalLink size={13} />} label={t('在系统浏览器打开', 'Open in system browser')} onClick={() => { setMenu(null); openExternalUrl(page.url!) }} />
                  <Item icon={<Copy size={13} />} label={t('复制网址', 'Copy address')} onClick={() => { setMenu(null); void navigator.clipboard.writeText(page.url!).catch(() => {}) }} />
                  <Line />
                </>
              )}
              <Label>{t('使用哪个浏览器', 'Which browser')}</Label>
              {!headlessOnly && (
                <>
                  <Item
                    checked={modePref === 'auto'}
                    icon={<Sparkles size={13} />}
                    label={t('自动 · 优先共用我的浏览器', 'Auto · Prefer my browser')}
                    onClick={() => void pickAuto()}
                  />
                  <Item
                    checked={modePref === 'desktop'}
                    icon={<Chrome size={13} />}
                    label={t('仅使用我的 Chrome / Edge', 'My Chrome / Edge only')}
                    onClick={() => {
                      setMenu(null)
                      setModePref('desktop')
                      if (page.open && !own) void run('close')
                    }}
                  />
                  <Line />
                </>
              )}
              {[...profiles, 'ephemeral'].map((p) => (
                <Item
                  key={p}
                  checked={(headlessOnly || modePref === 'managed') && !own && (page.open ? (page.profile ?? 'ephemeral') : profile) === p}
                  icon={<Globe2 size={13} />}
                  label={`${headlessOnly ? t('独立无头浏览器', 'Headless') : t('独立窗口', 'Separate window')} · ${profileName(p)}`}
                  onClick={() => void pickProfile(p)}
                />
              ))}
              <Line />
              <Item icon={<Download size={13} />} label={t('从 Chrome / Edge 导入登录…', 'Import from Chrome / Edge…')} onClick={() => { setMenu(null); setImporting(true) }} />
              {!own && profile !== 'ephemeral' && (
                <Item danger icon={<Trash2 size={13} />} label={t(`清除「${profileName(profile)}」的登录和数据…`, `Clear "${profileName(profile)}" data…`)} onClick={() => {
                  setMenu(null)
                  setClearing(true)
                }} />
              )}
              {page.open && <Item danger icon={<Power size={13} />} label={own ? t('断开（不会关闭你的 Chrome）', 'Disconnect (Chrome stays open)') : t('关闭浏览器', 'Close browser')} onClick={() => { setMenu(null); void run('close') }} />}
            </Popover>
          )}
        </div>
      </form>

      {page.open && !askable && sessionId && (page.driving || page.held) && (
        <div key={nudge} className={nudge && page.driving ? 'animate-browser-nudge' : ''}>
          <ToolControlBar
            tool="browser"
            state={page.driving ? 'using' : page.agentUsed ? 'taken' : 'own'}
            agentName={agentName}
            detail={page.driving && page.action && Date.now() - page.action.at < 15_000 ? page.action.label : undefined}
            onTake={() => run('take')}
            onRelease={() => run('release')}
          />
        </div>
      )}
      {askable && (
        <Card icon={<Hand size={14} />} title={t(`${agent} 需要你来完成`, `${agent} needs you`)} text={page.ask!}>
          <button type="button" className="hs-btn-surface h-7 px-2.5 text-[11.5px]" onClick={() => void run('answer', { done: false })}>{t('跳过', 'Skip')}</button>
          <button type="button" className="hs-btn-primary h-7 px-3 text-[11.5px]" onClick={() => void run('answer', { done: true })}>{t('完成，交还', 'Done')}</button>
        </Card>
      )}
      {page.dialog && <DialogCard key={page.dialog.message} dialog={page.dialog} driving={!!page.driving} onAnswer={(accept, text) => void run('dialog', { accept, ...(text === undefined ? {} : { text }) })} />}
      {page.chooser && !page.driving && (
        <Card icon={<FileUp size={14} />} title={t('网页在等你选择文件', 'The page wants a file')}>
          <button type="button" className="hs-btn-surface h-7 px-2.5 text-[11.5px]" onClick={() => void run('upload', { paths: [] })}>{t('取消', 'Cancel')}</button>
          <button type="button" className="hs-btn-primary h-7 px-3 text-[11.5px]" onClick={async () => {
            const picked = await pickLocalPath({ mode: 'file', multiple: page.chooser?.multiple }).catch(() => null)
            if (picked) void run('upload', { paths: [picked].flat() })
          }}>{t('选择文件', 'Choose')}</button>
        </Card>
      )}
      {clearing && (
        <Card icon={<Trash2 size={14} />} title={t(`清除「${profileName(profile)}」里的登录和网站数据？`, `Clear sign-ins and site data in "${profileName(profile)}"?`)} text={t('此操作无法撤销。', 'This cannot be undone.')}>
          <button type="button" className="hs-btn-surface h-7 px-2.5 text-[11.5px]" onClick={() => setClearing(false)}>{t('取消', 'Cancel')}</button>
          <button type="button" className="hs-btn-danger h-7 px-3 text-[11.5px]" onClick={async () => {
            setClearing(false)
            if (!await run('clearProfile', { profile })) return
            if (profile !== 'default') setProfile('default')
            setNotice(t('已清除', 'Cleared'))
          }}>{t('清除', 'Clear')}</button>
        </Card>
      )}
      {(error || message) && <Strip tone="danger" text={error || message} onClose={() => { setError(''); setMessage('') }} />}
      {!error && !message && (page.notice || notice) && <Strip tone="info" text={page.notice || notice} onClose={() => { setNotice(''); if (page.notice) void run('dismiss') }} />}

      {page.open && !blank ? (
        <BrowserStage canvasRef={canvasRef} state={page} select={select} cursor={cursor} onSelectDone={() => setSelect(null)}
          onInput={input} onView={view} onShortcut={shortcut} onBlocked={blocked} />
      ) : (
        <div className="flex min-h-0 flex-1 overflow-y-auto">
          <div className="m-auto flex w-full max-w-[340px] flex-col items-center px-5 py-8 text-center leading-relaxed">
            <div className="hs-empty-tile mb-3">{own ? <Chrome size={20} /> : page.starting ? <Loader2 size={20} className="animate-spin" /> : <Globe2 size={20} />}</div>
            {own && !page.open ? (
              <>
                <strong className="text-[13.5px]" style={{ color: 'var(--text-primary)' }}>{t('使用我的 Chrome', 'Use my Chrome')}</strong>
                <p className="mt-1 text-[12px]" style={{ color: 'var(--text-tertiary)' }}>
                  {t(`用你已登录的账号。连接后选好标签页，点「交给 Agent」，${agent} 只能看到你交给它的标签页和它自己打开的。`,
                    `Uses your signed-in accounts. Connect, pick a tab and hand it over. ${agent} sees only tabs you hand over and ones it opens.`)}
                </p>
                <div className="mt-3 flex items-center gap-2">
                  <select value={channel} onChange={(e) => setChannel(e.target.value)} aria-label={t('浏览器', 'Browser')} className="hs-input h-8 px-2 text-[12px]">
                    {CHANNELS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                  </select>
                  <button type="button" disabled={opening} className="hs-btn-primary flex h-8 items-center gap-1.5 px-3 text-[12px]" onClick={async () => {
                    setOpening(true)
                    await run('connectDesktop', { channel })
                    setOpening(false)
                  }}>
                    {opening && <Loader2 size={13} className="animate-spin" />}{t('连接', 'Connect')}
                  </button>
                </div>
              </>
            ) : (
              <>
                <strong className="text-[13.5px]" style={{ color: 'var(--text-primary)' }}>{t('你和 Agent 共用的浏览器', 'A browser you share with the agent')}</strong>
                <p className="mt-1 text-[12px]" style={{ color: 'var(--text-tertiary)' }}>
                  {headlessOnly
                    ? t(`当前为无桌面环境（如云端 Linux），默认使用独立无头浏览器；在上面输入网址或让 ${agent} 操作，你能实时看到并随时接管。`,
                        `Headless environment detected (e.g. cloud Linux). Uses managed headless Chrome; enter a URL above or ask ${agent} in chat.`)
                    : modePref === 'auto'
                      ? t(`优先共用已开启远程调试的 Chrome 或 Edge。无法连接时，会打开独立的浏览器窗口。`,
                          `Shares Chrome or Edge when remote debugging is available. Otherwise, a separate browser window opens.`)
                      : t(`在上面输入网址自己浏览，或在对话里让 ${agent} 操作，你能实时看到并随时接管。`,
                          `Browse from the address bar, or ask ${agent} in the chat. You see it live and can take over any time.`)}
                </p>
                {onSuggestTask && (
                  <div className="mt-4 flex w-full flex-col gap-1.5">
                    {EXAMPLE_TASKS.map((task) => (
                      <button key={task.en} type="button" onClick={() => onSuggestTask(t(task.zh, task.en))}
                        className="hs-btn-surface h-auto min-h-8 w-full px-2.5 py-1.5 text-left text-[11.5px] leading-snug">
                        {t(task.zh, task.en)}
                      </button>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  )

  return (
    <div ref={slotRef} className="flex h-full min-h-0 flex-1 flex-col">
      {createPortal(content, host)}
      {large && (
        <button type="button" onClick={() => setLarge(false)} className="m-auto text-[12px] hover:underline" style={{ color: 'var(--text-tertiary)' }}>
          {t('浏览器已放大，点这里收回侧栏', 'The browser is enlarged. Click to bring it back.')}
        </button>
      )}
      {createPortal(
        <div hidden={!large} className={large ? 'fixed inset-0 z-[90] flex p-6 pt-10 backdrop-blur-sm' : ''} style={{ background: 'rgb(0 0 0 / 45%)' }}
          onClick={(e) => { if (e.target === e.currentTarget) setLarge(false) }}>
          <div ref={largeRef} className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[14px] border"
            style={{ background: 'var(--bg-sheet)', borderColor: 'var(--border-default)', boxShadow: 'var(--shadow-modal)' }} />
        </div>,
        document.body,
      )}
      {importing && (
        <BrowserImport call={call} browsers={external} onClose={() => setImporting(false)} onDone={(r) => {
          setImporting(false)
          setProfiles(r.profiles)
          setProfile(r.profile)
          setModePref('managed')
          setNotice(r.skippedCount > 0
            ? t(`已导入到「${r.profile}」，有 ${r.skippedCount} 项因浏览器正在运行而跳过`, `Imported into "${r.profile}"; ${r.skippedCount} items were locked by the running browser`)
            : t(`已导入到「${r.profile}」`, `Imported into "${r.profile}"`))
        }} />
      )}
    </div>
  )
}

function DialogCard({ dialog, driving, onAnswer }: { dialog: NonNullable<BrowserState['dialog']>; driving: boolean; onAnswer: (accept: boolean, text?: string) => void }) {
  const { t } = useDesktopI18n()
  const [text, setText] = useState(dialog.value)
  const leaving = dialog.type === 'beforeunload'
  return (
    <Card icon={<CircleAlert size={14} />} title={leaving ? t('离开这个网页？未保存的内容会丢失', 'Leave this page? Unsaved changes will be lost') : t('网页提示', 'The page says')} text={dialog.message}>
      {dialog.type === 'prompt' && !driving && (
        <input autoFocus value={text} onChange={(e) => setText(e.target.value)} aria-label={dialog.message} className="hs-input h-7 min-w-0 flex-1 px-2 text-[12px]"
          onKeyDown={(e) => { if (e.key === 'Enter') onAnswer(true, text) }} />
      )}
      {driving ? <span style={{ color: 'var(--text-tertiary)' }}>{t('Agent 会处理，你也可以接管', 'The agent will answer, or take over')}</span> : (
        <>
          {dialog.type !== 'alert' && <button type="button" className="hs-btn-surface h-7 px-2.5 text-[11.5px]" onClick={() => onAnswer(false)}>{leaving ? t('留下', 'Stay') : t('取消', 'Cancel')}</button>}
          <button type="button" className="hs-btn-primary h-7 px-3 text-[11.5px]" onClick={() => onAnswer(true, dialog.type === 'prompt' ? text : undefined)}>{leaving ? t('离开', 'Leave') : t('确定', 'OK')}</button>
        </>
      )}
    </Card>
  )
}

function Card({ icon, title, text, children }: { icon: ReactNode; title: string; text?: string; children: ReactNode }) {
  return (
    <div role="alertdialog" aria-label={title} className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2" style={{ background: 'var(--accent-soft)', borderColor: 'var(--accent-border)' }}>
      <span className="shrink-0" style={{ color: 'var(--accent)' }}>{icon}</span>
      <div className="min-w-[150px] flex-1 text-[12px]" style={{ color: 'var(--text-primary)' }}>
        <div className="font-medium">{title}</div>
        {text && <div className="max-h-24 overflow-y-auto break-words whitespace-pre-wrap" style={{ color: 'var(--text-secondary)' }}>{text}</div>}
      </div>
      <div className="ml-auto flex items-center gap-1.5">{children}</div>
    </div>
  )
}

function Strip({ tone, text, onClose }: { tone: 'danger' | 'info'; text: string; onClose: () => void }) {
  const { t } = useDesktopI18n()
  const danger = tone === 'danger'
  return (
    <div role={danger ? 'alert' : 'status'} className="flex shrink-0 items-start gap-2 border-b px-3 py-1.5 text-[11.5px]"
      style={{ background: danger ? 'var(--danger-soft)' : 'var(--bg-card-soft)', borderColor: 'var(--border-subtle)', color: danger ? 'var(--danger)' : 'var(--text-secondary)' }}>
      <span className="min-w-0 flex-1 break-words">{text}</span>
      <button type="button" aria-label={t('关闭提示', 'Dismiss')} onClick={onClose} className="mt-0.5"><X size={12} /></button>
    </div>
  )
}

function Popover({ width, children }: { width: number; children: ReactNode }) {
  return (
    <div role="menu" className="absolute top-[calc(100%+4px)] right-0 z-40 max-h-[60vh] overflow-y-auto rounded-[10px] border p-1 text-[12px]"
      style={{ width, background: 'var(--bg-card)', borderColor: 'var(--border-default)', boxShadow: '0 12px 32px -8px rgb(0 0 0 / 22%)', color: 'var(--text-primary)' }}>
      {children}
    </div>
  )
}
const Line = () => <div className="my-1 h-px" style={{ background: 'var(--border-subtle)' }} />
const Label = ({ children }: { children: ReactNode }) => <div className="px-2 pt-1 pb-0.5 text-[10.5px] font-medium" style={{ color: 'var(--text-tertiary)' }}>{children}</div>

function Item({ checked, icon, label, danger, onClick }: { checked?: boolean; icon: ReactNode; label: string; danger?: boolean; onClick: () => void }) {
  return (
    <button type="button" role={checked === undefined ? 'menuitem' : 'menuitemradio'} aria-checked={checked} onClick={onClick} title={label}
      className="flex h-7 w-full items-center gap-2 rounded-[7px] px-2 text-left transition hover:bg-[var(--bg-hover)]" style={danger ? { color: 'var(--danger)' } : undefined}>
      <span className="shrink-0" style={danger ? undefined : { color: 'var(--text-tertiary)' }}>{icon}</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {checked && <Check size={13} className="shrink-0" style={{ color: 'var(--fox)' }} />}
    </button>
  )
}
