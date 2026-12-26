import { ArrowUpCircle, CheckCircle2, Download, FolderOpen, RefreshCw, ShieldCheck, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { isTauri, rpc, subscribeEvents } from '../lib/api'
import { resolveChangelogContent } from '../lib/curated-changelog'
import { useDesktopI18n, type DesktopLang } from '../lib/i18n'
import { forgetUpdate, keepForUpdate, type UpdateView } from '../lib/update-resume'
import type { UpdaterStatusPushEvent, UpdaterStatusSnapshot } from '../types'

type Action = 'status' | 'check' | 'download' | 'install' | 'reveal'
const AUTO_KEY = 'hsocial-update-auto-download'
export function useUpdater() {
  // Filled in by the app: what to keep across the restart.
  const context = useRef<{ view: UpdateView | null; running: number }>({ view: null, running: 0 })
  const current = useRef('')
  /** Install by itself once no task is running. */
  const [waiting, setWaiting] = useState(false)
  const [autoDownload, setAuto] = useState(() => { try { return localStorage.getItem(AUTO_KEY) !== '0' } catch { return true } })
  const setAutoDownload = useCallback((on: boolean) => {
    setAuto(on)
    try { localStorage.setItem(AUTO_KEY, on ? '1' : '0') } catch {}
  }, [])
  const [status, setStatus] = useState<UpdaterStatusSnapshot>()
  const [error, setError] = useState<string>()
  const [open, setOpen] = useState(false)
  const accept = useCallback((next: UpdaterStatusSnapshot) => {
    current.current = next.currentVersion
    setStatus(prev => prev && prev.revision > next.revision ? prev : next)
  }, [])
  const run = useCallback(async (action: Action) => {
    setError(undefined)
    // The app exits as soon as the installer has started, so keep saving while it prepares.
    const keep = () => keepForUpdate(current.current, context.current.running, context.current.view)
    let timer: number | undefined
    if (action === 'install') {
      setWaiting(false)
      keep()
      timer = window.setInterval(keep, 1000)
    }
    const settled = () => { if (timer) { window.clearInterval(timer); forgetUpdate() } }
    try {
      const next = await rpc<UpdaterStatusSnapshot>(`updater.${action === 'reveal' ? 'install' : action}`, { reveal: action === 'reveal' })
      if (next.phase === 'restarting') window.clearInterval(timer)
      else settled()
      accept(next)
    } catch (e) {
      settled()
      setError(e instanceof Error ? e.message : '更新服务暂不可用')
      if (action !== 'status') void rpc<UpdaterStatusSnapshot>('updater.status').then(accept).catch(() => {})
    }
  }, [accept])
  useEffect(() => {
    void run('status')
    if (isTauri()) return subscribeEvents(event => {
      if (event.channel === 'updater:status') accept(event.status)
    }, () => { setStatus(undefined) })
    const es = new EventSource('/api/updater/events')
    es.onmessage = event => {
      const data: UpdaterStatusPushEvent = JSON.parse(event.data)
      if (data.channel === 'updater:status') accept(data.status)
    }
    es.onopen = () => setStatus(undefined)
    return () => es.close()
  }, [accept, run])
  const { phase, supported } = status ?? {}
  useEffect(() => {
    if (isTauri() && autoDownload && phase === 'available' && supported) void run('download')
  }, [autoDownload, phase, supported, run])
  return { status, error, run, open, setOpen, waiting, setWaiting, autoDownload, setAutoDownload, context }
}

type Updater = ReturnType<typeof useUpdater>
const formatDate = (ms: number, isEn: boolean) =>
  new Date(ms).toLocaleDateString(isEn ? 'en-US' : 'zh-CN', {
    year: 'numeric',
    month: isEn ? 'short' : 'long',
    day: 'numeric',
  })
const mb = (n: number) => (n / 1_000_000).toFixed(1)

// A deliberate Markdown subset. Only React text nodes and formatting tags are emitted.
// Links have no navigation target and images never trigger network requests.
function inline(text: string) {
  return text.replace(/!?\[([^\]\n]{1,300})\]\([^)]*\)/g, '$1').split(/(\*\*[^*]+\*\*|`[^`]+`)/g).map((part, i) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) return <strong key={i}>{part.slice(2, -2)}</strong>
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) return <code className="rounded bg-[var(--bg-subtle)] px-1" key={i}>{part.slice(1, -1)}</code>
    return part
  })
}
export function ReleaseNotes({ notes }: { notes: string }) {
  return <div className="mt-2 space-y-1 text-[13px] leading-relaxed break-words text-[var(--text-secondary)]">
    {notes.split(/\r?\n/).map((line, index) => {
      if (/^#{1,6}\s/.test(line)) return <h4 key={index} className="pt-1 font-semibold text-[var(--text-primary)]">{inline(line.replace(/^#+\s+/, ''))}</h4>
      if (/^\s*[-*+]\s/.test(line)) return <div className="ml-4 list-item list-disc" key={index}>{inline(line.replace(/^\s*[-*+]\s+/, ''))}</div>
      return line && <p key={index}>{inline(line)}</p>
    })}
  </div>
}

export function ChangelogEntryNotes({ version, notes, lang }: { version: string; notes: string; lang: DesktopLang }) {
  const resolved = resolveChangelogContent(version, notes, lang)
  if (resolved.kind === 'raw') return <ReleaseNotes notes={resolved.notes} />
  return (
    <div className="mt-2 space-y-1.5 text-[13px] leading-relaxed break-words text-[var(--text-secondary)]">
      {resolved.title && <h4 className="font-semibold text-[var(--text-primary)]">{inline(resolved.title)}</h4>}
      {resolved.summary && <p>{inline(resolved.summary)}</p>}
      {resolved.items.length > 0 && (
        <ul className="space-y-1 pl-4">
          {resolved.items.map((item, idx) => (
            <li key={idx} className="list-disc">{inline(item)}</li>
          ))}
        </ul>
      )}
    </div>
  )
}

/** Sidebar notice: quiet while downloading, asks once the update is ready. */
export function UpdateNotice({ updater, running }: { updater: Updater; running: number }) {
  const { t } = useDesktopI18n()
  const { status: s, waiting, setWaiting, run, setOpen } = updater
  const [later, setLater] = useState<string>()
  if (!s?.latestVersion || !(s.updateAvailable || s.canResume)) return null
  const { phase, latestVersion: version } = s
  const installing = phase === 'installing' || phase === 'restarting'
  if (!installing && (phase !== 'ready' || later === version)) {
    const percent = s.totalBytes ? Math.floor(s.downloadedBytes / s.totalBytes * 100) : 0
    return <button type="button" onClick={() => setOpen(true)}
      className="mx-2.5 mb-1.5 shrink-0 truncate rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-1 text-[11.5px] font-medium text-[var(--accent)] tabular-nums hover:brightness-95">
      {phase === 'downloading' || phase === 'verifying' ? t(`正在下载 v${version} · ${percent}%`, `Downloading v${version} · ${percent}%`)
        : phase === 'ready' ? t(`v${version} 可以安装了`, `v${version} is ready`) : t(`发现新版本 v${version}`, `Update v${version}`)}
    </button>
  }
  return <section aria-live="polite" className="mx-2.5 mb-2 shrink-0 rounded-[11px] border border-[var(--accent-border)] bg-[var(--bg-card)] p-2.5 text-[12px]">
    <div className="flex items-center justify-between gap-2">
      <button type="button" onClick={() => setOpen(true)} className="truncate text-left text-[12.5px] font-semibold text-[var(--text-primary)] hover:underline">
        {installing ? t('正在安装，马上重启…', 'Installing, restarting soon…') : t(`v${version} 可以安装了`, `v${version} is ready`)}
      </button>
      {!installing && !waiting && <button type="button" className="hs-icon-btn !h-5 !w-5" aria-label={t('稍后', 'Later')} onClick={() => setLater(version)}><X size={12} /></button>}
    </div>
    <p className="mt-1 leading-snug text-[var(--text-secondary)]">
      {waiting ? t(`还有 ${running} 个任务在运行，完成后自动更新`, `Updates when ${running} running task(s) finish`)
        : running > 0 ? t(`${running} 个任务会暂停，重启后自动继续`, `${running} task(s) pause and continue after the restart`)
        : t('重启后会回到现在的会话，草稿也会保留', 'You return to this session with your drafts')}
    </p>
    {!installing && <div className="mt-2 flex flex-wrap gap-1.5">
      {waiting
        ? <button type="button" className="hs-btn-surface h-7 px-2.5 text-[11.5px]" onClick={() => setWaiting(false)}>{t('取消等待', 'Cancel')}</button>
        : <button type="button" className="hs-btn-primary h-7 px-2.5 text-[11.5px]" onClick={() => void run('install')}>{t('重启更新', 'Restart now')}</button>}
      {!waiting && running > 0 && <button type="button" className="hs-btn-surface h-7 px-2.5 text-[11.5px]" onClick={() => setWaiting(true)}>{t('任务完成后更新', 'When tasks finish')}</button>}
    </div>}
  </section>
}

export function UpdatePanel({ updater }: { updater: Updater }) {
  const { lang, isEn, t } = useDesktopI18n()
  const { status: s, run, error, autoDownload, setAutoDownload } = updater
  if (s?.workbench && !isTauri()) return <section className="space-y-3 text-sm text-[var(--text-secondary)]">
    <h3 className="font-semibold text-[var(--text-primary)]">hsocial Web · v{s.currentVersion}</h3>
    <p>{t('本机开发工作台会自动加载前端改动。修改桥接服务后，先等任务结束，再在启动工作台的终端按 Ctrl+C。', 'The local web workbench hot-reloads frontend changes automatically. After editing the bridge, wait for active tasks to finish and press Ctrl+C in its terminal.')}</p>
    <p>{t('在仓库根目录运行以下命令，或双击 hsocial Web.command 重新启动。', 'Run the command below in the repository root, or double-click hsocial Web.command to restart.')}</p>
    <code className="block select-text rounded-lg bg-[var(--bg-subtle)] p-3">npm --prefix desktop run workbench:web</code>
  </section>
  if (s?.workbench) return <section className="space-y-3 text-sm text-[var(--text-secondary)]">
    <h3 className="font-semibold text-[var(--text-primary)]">hsocial Workbench · v{s.currentVersion}</h3>
    <p>{t('独立开发版使用单独的数据目录。要更新此版本，请在项目的 desktop 目录中运行以下命令。', 'The standalone dev build uses a separate data folder. To update it, run the command below inside the project desktop directory.')}</p>
    <code className="block rounded-lg bg-[var(--bg-subtle)] p-3 select-text">npm run build:workbench</code>
    <p>{t('使用同一个 Apple Development 身份签名。构建完成后退出工作台，再用新生成的 hsocial Workbench.app 替换同名开发版。', 'Signed with the same Apple Development identity. Quit the workbench once built, then replace it with the newly generated hsocial Workbench.app.')}</p>
  </section>
  const phase = s?.phase ?? 'idle'
  const busy = ['checking', 'downloading', 'verifying', 'installing', 'restarting'].includes(phase)
  const offered = s?.updateAvailable || s?.canResume
  const percent = s?.totalBytes ? Math.floor(s.downloadedBytes / s.totalBytes * 100) : 0
  const message = {
    idle: t('尚未检查更新', 'Not checked yet'),
    checking: t('正在检查更新…', 'Checking for updates…'),
    downloading: t('正在下载更新包', 'Downloading update'),
    verifying: t('正在校验 SHA-256…', 'Verifying SHA-256…'),
    current: t('已是最新版本', 'Up to date'),
    available: s?.forceUpdate ? t('此版本需要升级', 'Upgrade required') : t('有新版本可用', 'Update available'),
    ready: t('已准备好重启升级', 'Ready to restart and update'),
    installing: t('正在复验并准备安装…', 'Verifying and preparing install…'),
    restarting: t('正在重启…', 'Restarting…'),
    manual: t('请手动完成安装', 'Manual install required'),
    error: t('更新未完成', 'Update incomplete'),
  }[phase]
  return <div className="space-y-6 text-[var(--text-primary)]">
    <section className="space-y-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent)]">
            {phase === 'current' || s?.sha256Verified ? <CheckCircle2 size={22} /> : <ArrowUpCircle size={22} />}
          </span>
          <div>
            <h3 aria-live="polite" className="text-[15px] font-semibold">{message}</h3>
            <p className="mt-1 text-[12px] text-[var(--text-secondary)]">
              {t('当前版本', 'Current')} {s ? `v${s.currentVersion}` : '—'}
              {s?.latestVersion && ` · ${t('最新版本', 'Latest')} v${s.latestVersion}`}
            </p>
          </div>
        </div>
        <button type="button" onClick={() => void run('check')} disabled={busy} className="paper-btn-ghost flex items-center gap-1.5 px-3 py-1.5 text-[12.5px]">
          <RefreshCw size={13} className={phase === 'checking' ? 'animate-spin' : ''} />{t('检查更新', 'Check for updates')}
        </button>
      </div>
      {s?.signatureVerified && <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-[var(--text-secondary)]">
        <span className="inline-flex items-center gap-1 rounded-full bg-[var(--success-tint)] px-2 py-1 font-medium text-[var(--success)]"><ShieldCheck size={13} />{t('Ed25519 签名已验证', 'Ed25519 signature verified')}</span>
        {s.pubDate && <span>{t(`发布于 ${formatDate(s.pubDate, false)}`, `Released ${formatDate(s.pubDate, true)}`)}</span>}
      </div>}
      {isTauri() && <label className="flex items-center gap-2 text-[12.5px] text-[var(--text-secondary)]">
        <input type="checkbox" checked={autoDownload} onChange={e => setAutoDownload(e.target.checked)} />{t('有新版本时自动下载，安装前会先问你', 'Download updates automatically and ask before installing')}
      </label>}
      {(error || s?.error) && <p role="alert" className="text-[13px] text-[var(--danger)]">{error || s?.error}</p>}
      {offered && s?.supported === false && <p className="text-[13px]">{t('暂无适用于当前系统和架构的安装包。', 'No installer is available for this OS and architecture yet.')}</p>}
      {offered && s?.supported && <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-1 text-[12px] text-[var(--text-secondary)] tabular-nums">
          <span>{t(`已下载 ${mb(s.downloadedBytes)} MB / ${mb(s.totalBytes)} MB · ${percent}%`, `Downloaded ${mb(s.downloadedBytes)} MB / ${mb(s.totalBytes)} MB · ${percent}%`)}</span>
          <span className={s.sha256Verified ? 'text-[var(--success)]' : ''}>
            {s.sha256Verified
              ? t('SHA-256 校验通过', 'SHA-256 verified')
              : phase === 'verifying' || phase === 'installing'
                ? t('SHA-256 校验中', 'Verifying SHA-256')
                : t('SHA-256 待校验', 'SHA-256 pending')}
          </span>
        </div>
        <div role="progressbar" aria-label={t('下载进度', 'Download progress')} aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100} className="h-1.5 overflow-hidden rounded-full bg-[var(--border-default)]">
          <div style={{ width: `${percent}%` }} className="h-full rounded-full bg-[var(--accent)] transition-[width]" />
        </div>
        {phase === 'manual' && <p className="text-[13px] text-[var(--text-secondary)]">{s.manual}</p>}
        {!busy && <button type="button" onClick={() => void run(phase === 'manual' ? 'reveal' : s.sha256Verified ? 'install' : 'download')}
          className="paper-btn-primary flex w-full items-center justify-center gap-2 px-3 py-2 text-[13px]">
          {phase === 'manual'
            ? <><FolderOpen size={15} />{t('打开更新包所在目录', 'Reveal downloaded installer')}</>
            : s.sha256Verified
              ? <><RefreshCw size={15} />{t('重启更新，任务会自动继续', 'Restart to update (tasks resume automatically)')}</>
              : <><Download size={15} />{t('下载更新', 'Download update')}</>}
        </button>}
      </div>}
    </section>
    <section>
      <h3 className="mb-4 text-[14px] font-semibold">
        {isEn ? 'Changelog' : <>更新日志 <span className="ml-1 text-[12px] font-normal text-[var(--text-tertiary)]">Changelog</span></>}
      </h3>
      {!s?.changelog.length && <p className="pb-3 text-[13px] text-[var(--text-secondary)]">{phase === 'checking' ? t('正在验证发布记录…', 'Verifying release notes…') : t('暂无已验证的发布记录。', 'No verified release notes yet.')}</p>}
      {s?.changelog.map((entry, i) => <article key={entry.seq} className="relative ml-1.5 border-l border-[var(--border-default)] pb-5 pl-5 last:border-transparent last:pb-1">
        <span className={`absolute top-1.5 -left-[4.5px] size-2 rounded-full ${i === 0 ? 'bg-[var(--accent)]' : 'bg-[var(--text-tertiary)]'}`} />
        <div className="flex flex-wrap items-center gap-2 text-[13px]">
          <strong>v{entry.version}</strong>
          {entry.version === s.currentVersion && <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[11px] text-[var(--accent)]">{t('当前版本', 'Current')}</span>}
          <time className="ml-auto text-[11.5px] text-[var(--text-tertiary)]">{formatDate(entry.pubDate, isEn)}</time>
        </div>
        <ChangelogEntryNotes version={entry.version} notes={entry.notes} lang={lang} />
      </article>)}
    </section>
  </div>
}

export function UpdateModal({ updater }: { updater: Updater }) {
  const { t } = useDesktopI18n()
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return <dialog ref={ref} aria-labelledby="update-title" onCancel={() => updater.setOpen(false)}
    onClick={e => { if (e.target === e.currentTarget) updater.setOpen(false) }}
    className="animate-modal m-auto max-h-[88vh] w-[580px] max-w-[94vw] overflow-hidden rounded-[16px] bg-[var(--bg-app)] text-[var(--text-primary)] shadow-[var(--shadow-modal)] backdrop:bg-[var(--scrim)] backdrop:backdrop-blur-[2px]">
    <div className="flex max-h-[88vh] flex-col">
      <header className="flex h-[52px] shrink-0 items-center justify-between border-b border-[var(--border-subtle)] px-5">
        <h2 id="update-title" className="text-[14px] font-semibold">{t('版本更新与更新日志', 'Updates & Changelog')}</h2>
        <button className="hs-icon-btn" aria-label={t('关闭更新窗口', 'Close update dialog')} onClick={() => updater.setOpen(false)}><X size={16} /></button>
      </header>
      <div className="overflow-y-auto p-5"><UpdatePanel updater={updater} /></div>
    </div>
  </dialog>
}
