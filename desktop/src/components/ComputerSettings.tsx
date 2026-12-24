import { ExternalLink, MousePointerClick, TriangleAlert } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { isMacDesktop, openMacosAccessibilitySettings, openMacosScreenRecordingSettings, rpc } from '../lib/api'
import { notifyComputerChanged, type ComputerFallbackMode, type ComputerNotifyMode } from '../lib/computer'
import { useDesktopI18n } from '../lib/i18n'
import { Block, Card, Good, Help, Row, Segmented, Toggle } from './settings/kit'

interface Access {
  allowed: boolean
  silent: boolean
  fallback: ComputerFallbackMode
  notifyMode: ComputerNotifyMode
  supported: boolean
  trusted: boolean
  screenRecording: boolean
  /** macOS could not be asked just now. */
  accessUnknown?: boolean
}

/** A small drawn window; `agent` marks the one the agent is working in. */
function Win({ x, y, w, h, agent }: { x: number; y: number; w: number; h: number; agent?: string }) {
  const line = agent ? 'var(--control-on)' : 'var(--border-strong)'
  return <g transform={`translate(${x} ${y})`}>
    <rect width={w} height={h} rx="6" fill="var(--bg-raised)" stroke={line} strokeWidth={agent ? 1.6 : 1} />
    {[9, 16, 23].map((cx) => <circle key={cx} cx={cx} cy="8.5" r="2" fill={line} />)}
    {[0.55, 0.85, 0.7, 0.4].map((k, i) => 25 + i * 11 < h - 5 && <rect key={k} x="9" y={20 + i * 11} width={(w - 18) * k} height="4.5" rx="2.2" fill="var(--border-strong)" />)}
    {agent && <g transform={`translate(${w - 54} -8)`}><rect width="46" height="17" rx="8.5" fill="var(--control-on)" /><text x="23" y="12.2" textAnchor="middle" fontSize="10" fontWeight="600" fill="#fff">{agent}</text></g>}
  </g>
}
const Pointer = ({ x, y, agent }: { x: number; y: number; agent?: boolean }) => <path transform={`translate(${x} ${y})`} d="M0 0l3.4 13.2 3-4.6 5.4-.6z" fill={agent ? 'var(--control-on)' : 'var(--text-primary)'} stroke="var(--bg-raised)" strokeWidth="1.2" strokeLinejoin="round" />
const Scene = ({ children }: { children: ReactNode }) => <svg viewBox="0 0 300 130" aria-hidden className="block w-full" style={{ background: 'var(--accent-soft)' }}>{children}</svg>

/** Settings > Computer control. */
export function ComputerSettings({ onOpenDevices }: { onOpenDevices?: () => void }) {
  const { t } = useDesktopI18n()
  const [access, setAccess] = useState<Access>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const readSeq = useRef(0)
  const saving = useRef(false)

  const refresh = useCallback(async () => {
    if (saving.current) return
    const n = ++readSeq.current
    try {
      const next = await rpc<Access>('workspace.computerAccess', {})
      if (n === readSeq.current) { setAccess(next); setError('') }
    } catch (err) {
      if (n === readSeq.current) setError(err instanceof Error ? err.message : String(err))
    }
  }, [])
  useEffect(() => {
    void refresh()
    // Coming back from System Settings.
    const onFocus = () => void refresh()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refresh])

  const update = async (patch: Partial<Pick<Access, 'allowed' | 'silent' | 'fallback' | 'notifyMode'>>) => {
    if (!access || saving.current) return
    saving.current = true
    readSeq.current += 1 // a read already under way is out of date
    setBusy(true)
    try {
      setAccess(await rpc<Access>('workspace.computerAccess', { action: 'set', ...patch }))
      setError('')
      notifyComputerChanged()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      saving.current = false
      setBusy(false)
    }
  }

  const remote = onOpenDevices && <Block title={t('从其他设备控制', 'Control from another device')}><Card>
    <Row title={t('远程桌面', 'Remote desktop')} detail={t('有完全访问权限的设备可以操作整个桌面，可以为每台设备单独关闭。', 'Devices with full access can use the whole desktop. Can be turned off per device.')} wrap>
      <button type="button" onClick={onOpenDevices} className="hs-btn-surface h-7.5 px-3 text-[12.5px]">{t('管理设备', 'Manage devices')}</button></Row></Card></Block>

  if (access && !access.supported) return <>
    <div className="set-card mb-7 flex items-center gap-3.5 px-4.5 py-4"><HeroIcon /><div><div className="text-[15px] font-semibold">{t('这台电脑暂不支持', 'Not available on this computer')}</div>
      <p className="set-row-detail">{t('目前只能控制 macOS 电脑。', 'It currently needs macOS.')}</p></div></div>{remote}
  </>

  const off = !access || busy || !access.allowed
  const missing = access && !access.accessUnknown ? [
    ...(access.trusted ? [] : [{ text: t('缺少辅助功能权限，不能点击和输入', 'Accessibility is off, so it cannot click or type'), open: openMacosAccessibilitySettings }]),
    ...(access.screenRecording ? [] : [{ text: t('缺少录屏权限，看不到画面', 'Screen recording is off, so it cannot see the screen'), open: openMacosScreenRecordingSettings }]),
  ] : []
  const silent = access?.silent ?? true
  const notify = access?.notifyMode ?? 'once_silent'
  const tile = (checked: boolean, title: string, detail: string, art: ReactNode, onSelect: () => void) => <button type="button" role="radio" aria-checked={checked} disabled={off} onClick={onSelect} className="pc-tile" data-row={title}>
    <Scene>{art}</Scene>
    <span className="flex gap-2.5 px-3.5 py-3"><span className="pc-radio" /><span><span className="set-row-title">{title}</span><span className="set-row-detail block">{detail}</span></span></span>
  </button>
  const agent = t('智能体', 'Agent')

  return <>
    <div className="set-card mb-7">
      <div className="flex items-center gap-3.5 px-4.5 py-4" data-row={t('允许智能体控制这台电脑', 'Let agents control this computer')}>
        <HeroIcon on={access?.allowed && !missing.length} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1 text-[15px] font-semibold">{t('允许智能体控制这台电脑', 'Let agents control this computer')}
            <Help title={t('控制范围', 'What is covered')}>{t('对这台电脑上所有非只读会话生效，包括已配对的手机和电脑发起的会话。密码管理器、系统授权弹窗和 hsocial 自己始终不能被操作。没有完全访问权限的会话，在终端类软件里输入仍会逐步确认。控制期间，可以在输入框上方随时接管或停止。', 'Applies to every session on this computer that is not read-only, including ones from paired phones and computers. Password managers, system prompts and hsocial itself are always off limits. Without full access, typing in terminal apps is still confirmed step by step. Take over or stop from the bar above the composer.')}</Help></div>
          <p className="set-row-detail">{!access?.allowed ? t('已关闭。智能体需要时，会先在对话里问你。', 'Off. Agents ask in the conversation when they need it.') : missing.length ? t('还差系统权限，授权后就能使用。', 'A system permission is still missing.') : t('可以打开和操作任意软件，不用逐个选择。', 'Any app can be opened and used, with nothing to pick first.')}</p>
        </div>
        <Toggle checked={access?.allowed ?? false} disabled={!access || busy} label={t('允许智能体控制这台电脑', 'Let agents control this computer')} onChange={(allowed) => void update({ allowed })} />
      </div>
      {missing.map((m) => <div key={m.text} className="flex flex-wrap items-center gap-2 border-t border-[var(--border-subtle)] bg-[var(--warning-soft)] px-4.5 py-2.5 text-[13px] text-[var(--warning)]">
        <TriangleAlert size={15} /><span className="flex-1">{m.text}</span>
        {isMacDesktop() && <button type="button" onClick={() => void m.open()} className="hs-btn-surface inline-flex h-7.5 items-center gap-1.5 px-3 text-[12.5px]"><ExternalLink size={13} />{t('去授权', 'Allow…')}</button>}
      </div>)}
      <div className="flex min-h-11 flex-wrap items-center gap-x-5 gap-y-1 border-t border-[var(--border-subtle)] px-4.5 py-2 text-[13px] text-[var(--text-secondary)]">
        {!access ? t('正在检测系统权限…', 'Checking system permissions…') : access.accessUnknown ? t('暂时无法检测系统权限', 'Could not check system permissions') : <>
          {access.trusted && <Good>{t('辅助功能', 'Accessibility')}</Good>}
          {access.screenRecording && <Good>{t('录屏与系统录音', 'Screen recording')}</Good>}</>}
        <Help title={t('系统权限', 'System permissions')}>{t('辅助功能用来点击和输入，在 macOS 27 中叫「设备控制和数据访问」。如果列表里 hsocial 已经打开却仍显示缺少权限，选中它点「-」删除，再点「+」重新添加。', 'Accessibility is for clicking and typing, and is called "Device Control and Data Access" on macOS 27. If hsocial is already on in the list but still reported missing, remove it with "-" and add it again with "+".')}</Help>
      </div>
    </div>
    {error && <p role="alert" className="set-note-bad">{error}</p>}

    <Block title={t('操作时，软件显示在哪', 'Where apps appear')} help={t('两种方式都不占用你的鼠标和键盘，你可以同时做别的事。', 'Either way your mouse and keyboard stay yours, so you can keep working.')}>
      <div className="pc-tiles" role="radiogroup" aria-label={t('操作时，软件显示在哪', 'Where apps appear')}>
        {tile(silent, t('留在原处', 'Stay where they are'), t('不切换窗口，你继续用前面的软件。', 'No window switching while you work.'), <><Win x={142} y={16} w={128} h={80} agent={agent} /><Pointer x={240} y={60} agent /><Win x={34} y={34} w={140} h={82} /><Pointer x={92} y={82} /></>, () => void update({ silent: true }))}
        {tile(!silent, t('显示到最前', 'Come to the front'), t('方便你看着它一步步操作。', 'So you can watch each step.'), <><Win x={34} y={16} w={140} h={80} /><Pointer x={62} y={76} /><Win x={118} y={32} w={150} h={84} agent={agent} /><Pointer x={206} y={84} agent /></>, () => void update({ silent: false }))}
      </div>
      <div className="mt-2.5"><Card><Row wrap dim={off} title={t('软件收不到后台操作时', 'When an app ignores background input')} help={t('最小化的窗口，以及少数游戏或特殊界面，可能收不到后台操作。选「等我停手」时，会在你停下键鼠 1.5 秒后操作一步，然后切回原来的窗口和鼠标位置。', 'Minimized windows and a few games or custom interfaces may not receive background input. "When idle" waits until you stop for 1.5 seconds, does one step, then restores your window and cursor.')}>
        <Segmented<ComputerFallbackMode> label={t('软件收不到后台操作时', 'When an app ignores background input')} disabled={off} value={access?.fallback ?? 'strict'} onChange={(fallback) => void update({ fallback })} options={[['strict', t('先问我', 'Ask me')], ['idle_borrow', t('等我停手再切换', 'When idle')]]} /></Row></Card></div>
    </Block>

    <Block title={t('开始控制时，怎么提示', 'When control starts')} help={t('需要你确认的高风险操作，两种方式都会提醒。', 'High-risk confirmations alert you either way.')}>
      <div className="pc-tiles" role="radiogroup" aria-label={t('开始控制时，怎么提示', 'When control starts')}>
        {tile(notify === 'once_silent', t('只提示一次', 'Notify once'), t('开始时无声弹出，之后换软件也不再提示。', 'One silent notice, then quiet when apps change.'), <><Win x={48} y={66} w={204} h={96} /><path d="M84 0h132v26a16 16 0 0 1-16 16H100a16 16 0 0 1-16-16z" fill="#0b0b0d" /><circle cx="104" cy="27" r="5" fill="var(--control-on)" /><rect x="116" y="21" width="58" height="4.5" rx="2.2" fill="#fff" /><rect x="116" y="29.5" width="38" height="4" rx="2" fill="#fff" opacity=".45" /></>, () => void update({ notifyMode: 'once_silent' }))}
        {tile(notify === 'island_pill', t('刘海旁的小点', 'A dot by the notch'), t('不弹出。鼠标移上去可以接管或停止。', 'Never pops up. Hover to take over or stop.'), <><Win x={48} y={66} w={204} h={96} /><path d="M106 0h100v11a7 7 0 0 1-7 7h-86a7 7 0 0 1-7-7z" fill="#0b0b0d" /><circle cx="194" cy="9" r="3.6" fill="var(--control-on)" /></>, () => void update({ notifyMode: 'island_pill' }))}
      </div>
    </Block>
    {remote}
  </>
}

const HeroIcon = ({ on }: { on?: boolean }) => <span className="grid size-11 shrink-0 place-items-center rounded-xl" style={on ? { background: 'var(--control-on)', color: '#fff' } : { background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}><MousePointerClick size={22} strokeWidth={1.7} /></span>
