import {
  Check,
  CheckCircle2,
  Chrome,
  Copy,
  Edit3,
  KeyRound,
  Loader2,
  LogOut,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  UserPlus,
  Wrench,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import {
  authorizeDesktopChromeNative,
  copyText,
  isMacDesktop,
  rpc,
  tryReadDesktopChromePortSilent,
} from '../lib/api'
import { useDesktopI18n } from '../lib/i18n'
import { getPlatformVisual } from '../lib/platform-meta'
import type { AuthOverviewResponse, PlatformAccountGroup } from '../types'

interface AccountsModalProps {
  open: boolean
  platformId?: string | null
  onClose: () => void
  onToast: (kind: 'success' | 'error' | 'info', title: string, detail?: string) => void
}

interface BrowserStatusPayload {
  desktopChromeReady: boolean
  vaultChromeReady?: boolean
  activeSource?: string
  tccBlocked?: boolean
  remoteDebuggingOff?: boolean
  message?: string
  hint?: string
}

interface PendingSubSession {
  sessionId: string
  platform: string
  profile: string
  loginUrl: string
}

export function AccountsModal({ open, platformId = null, onClose, onToast }: AccountsModalProps) {
  const { t, lang } = useDesktopI18n()
  const [overview, setOverview] = useState<AuthOverviewResponse | null>(null)
  const [browserStatus, setBrowserStatus] = useState<BrowserStatusPayload | null>(null)
  const [loading, setLoading] = useState(false)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [pendingSub, setPendingSub] = useState<PendingSubSession | null>(null)
  const [cookiePlatform, setCookiePlatform] = useState<string | null>(null)
  const [cookieInput, setCookieInput] = useState('')
  const [cookieAlias, setCookieAlias] = useState('')
  const [editingMeta, setEditingMeta] = useState<{ platform: string; account: string; label: string } | null>(null)

  const probeBrowser = useCallback(async () => {
    try {
      let st = await rpc<BrowserStatusPayload>('browser.status', {})
      if (!st.desktopChromeReady) {
        const silent = await tryReadDesktopChromePortSilent()
        if (silent?.content) {
          await rpc('browser.registerAuthorizedPort', {
            userDataDir: silent.dir,
            content: silent.content,
          }).catch(() => {})
          st = await rpc<BrowserStatusPayload>('browser.status', {})
        }
      }
      setBrowserStatus(st)
    } catch {
      setBrowserStatus(null)
    }
  }, [])

  const load = useCallback(async (verifyOnline = false) => {
    setLoading(true)
    try {
      const [ovRes] = await Promise.all([
        rpc<AuthOverviewResponse>('auth.overview', { verifyOnline }),
        probeBrowser(),
      ])
      setOverview(ovRes)
    } catch (err) {
      onToast('error', t('读取账号状态失败', 'Failed to load accounts'), err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [onToast, probeBrowser, t])

  useEffect(() => {
    if (open) {
      void load(false)
    } else {
      setCookiePlatform(null)
      setCookieInput('')
      setCookieAlias('')
      setEditingMeta(null)
    }
  }, [open, load])

  if (!open) return null

  const groups: PlatformAccountGroup[] = (overview?.platforms || []).filter(
    (g) => !platformId || g.platformId === platformId,
  )

  const handleAuthorizeMacChrome = async () => {
    setBusyKey('auth-chrome')
    try {
      const picked = await authorizeDesktopChromeNative()
      if (!picked || picked.cancelled) return
      if (picked.remote_debugging_missing || !picked.content) {
        onToast(
          'info',
          t('未检测到远程调试端口', 'Remote debugging port not found'),
          t('请先在 Chrome 地址栏打开 chrome://inspect/#remote-debugging 并开启远程调试', 'Open chrome://inspect/#remote-debugging in Chrome first'),
        )
        return
      }
      await rpc('browser.registerAuthorizedPort', {
        userDataDir: picked.dir || 'authorized-desktop-chrome',
        content: picked.content,
      })
      onToast('success', t('已授权连接桌面 Chrome', 'Desktop Chrome connected'))
      await probeBrowser()
    } catch (err) {
      onToast('error', t('授权 Chrome 失败', 'Chrome authorization failed'), err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleAutoBindAll = async () => {
    setBusyKey('auto-bind-all')
    try {
      const res = await rpc<{ boundCount: number; scannedCount: number }>('browser.autoBindAll', { confirm: true })
      if ((res?.boundCount ?? 0) > 0) {
        onToast('success', t(`已一键同步 ${res.boundCount} 个平台登录态`, `Synced ${res.boundCount} platform(s) from Chrome`))
      } else {
        onToast('info', t('当前 Chrome 未检测到新的已登录平台', 'No newly logged-in platforms found in Chrome'))
      }
      await load(false)
    } catch (err) {
      onToast('error', t('一键同步失败', 'Batch sync failed'), err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleInstallChromeMcp = async () => {
    setBusyKey('chrome-mcp')
    try {
      await rpc('browser.installChromeMcp', { agent: 'all', confirm: true })
      onToast('success', t('已同步浏览器连接器到本机全部智能体', 'Synced Chrome connector MCP to all local agents'))
    } catch (err) {
      onToast('error', t('同步浏览器 MCP 失败', 'Failed to sync Chrome MCP'), err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleChromeSync = async (pid: string, name: string) => {
    setBusyKey(`sync:${pid}`)
    try {
      const res = await rpc<{ status?: string; message?: string }>('browser.captureOneClick', {
        platform: pid,
        accountMode: 'auto',
        confirm: true,
      })
      if (res?.status === 'saved') {
        onToast('success', t(`已同步 ${name} 登录态`, `Synced ${name} session`))
      } else {
        onToast('info', t(`请先在桌面 Chrome 登录 ${name}，或使用「独立浏览器登录」`, `Sign into ${name} in Chrome or use Isolated Login`), res?.message)
      }
      await load(false)
    } catch (err) {
      onToast(
        'error',
        t(`直连桌面 Chrome 同步 ${name} 失败`, `Failed to sync ${name} from Chrome`),
        err instanceof Error ? err.message : String(err),
      )
    } finally {
      setBusyKey(null)
    }
  }

  const handleLaunchIsolatedLogin = async (pid: string, name: string) => {
    setBusyKey(`sub:${pid}`)
    try {
      const res = await rpc<PendingSubSession>('browser.launchSubAccount', {
        platform: pid,
      })
      setPendingSub(res)
      onToast(
        'info',
        t(`已打开 ${name} 独立登录窗口`, `Opened isolated browser for ${name}`),
        t('在弹窗中登录完成后，点击上方「完成登录并捕获」即可保存凭证', 'Finish logging in, then click Capture below'),
      )
    } catch (err) {
      onToast('error', t(`打开 ${name} 独立登录窗口失败`, `Failed to launch isolated login for ${name}`), err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleCapturePendingSub = async () => {
    if (!pendingSub) return
    setBusyKey('capture-sub')
    try {
      const res = await rpc<{ status?: string; message?: string }>('browser.captureOneClick', {
        platform: pendingSub.platform,
        sessionId: pendingSub.sessionId,
        mode: 'isolated',
        accountMode: 'auto',
        confirm: true,
      })
      if (res?.status === 'saved') {
        onToast('success', t('独立窗口登录态已捕获并保存', 'Captured and saved isolated browser session'))
        await rpc('browser.close', { sessionId: pendingSub.sessionId }).catch(() => {})
        setPendingSub(null)
        await load(false)
      } else {
        onToast('info', t('尚未检测到有效登录态，请先在独立窗口完成登录再点击捕获', 'Not signed in yet — finish signing in first'), res?.message)
      }
    } catch (err) {
      onToast('error', t('捕获登录态失败', 'Capture failed'), err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleClosePendingSub = async () => {
    if (!pendingSub) return
    await rpc('browser.close', { sessionId: pendingSub.sessionId }).catch(() => {})
    setPendingSub(null)
  }

  const handleImportCookie = async (pid: string, name: string) => {
    if (!cookieInput.trim()) return
    setBusyKey(`cookie:${pid}`)
    try {
      await rpc('auth.login', {
        platform: pid,
        cookie: cookieInput.trim(),
        account: cookieAlias.trim() || undefined,
        confirm: true,
      })
      setCookieInput('')
      setCookieAlias('')
      setCookiePlatform(null)
      onToast('success', t(`已导入 ${name} Cookie（仅存本机 0600）`, `Imported ${name} cookie locally (0600)`))
      await load(false)
    } catch (err) {
      onToast('error', t(`导入 ${name} Cookie 失败`, `Failed to import ${name} cookie`), err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleVerifyAccount = async (pid: string, account: string) => {
    setBusyKey(`verify:${pid}:${account}`)
    try {
      const res = await rpc<{ status?: { logged_in?: boolean; user?: { name?: string } | null } }>('auth.status', {
        platform: pid,
        account,
      })
      if (res?.status?.logged_in) {
        onToast('success', t(`账号在线有效${res.status.user?.name ? ` · ${res.status.user.name}` : ''}`, 'Account verified online'))
      } else {
        onToast('info', t('登录态可能已失效，建议重新通过浏览器同步', 'Session may have expired; re-sync with browser'))
      }
      await load(false)
    } catch (err) {
      onToast('error', t('在线校验失败', 'Online check failed'), err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleSaveMeta = async () => {
    if (!editingMeta) return
    setBusyKey(`meta:${editingMeta.platform}:${editingMeta.account}`)
    try {
      await rpc('auth.updateMeta', {
        platform: editingMeta.platform,
        account: editingMeta.account,
        label: editingMeta.label.trim(),
        confirm: true,
      })
      setEditingMeta(null)
      onToast('success', t('已更新账号备注', 'Updated account label'))
      await load(false)
    } catch (err) {
      onToast('error', t('更新备注失败', 'Failed to update label'), err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleUseAccount = async (pid: string, account: string) => {
    setBusyKey(`use:${pid}:${account}`)
    try {
      await rpc('auth.use', { platform: pid, account, confirm: true })
      onToast('success', t('已切换默认账号', 'Switched active account'))
      await load(false)
    } catch (err) {
      onToast('error', t('切换失败', 'Switch failed'), err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleLogout = async (pid: string, account: string) => {
    setBusyKey(`out:${pid}:${account}`)
    try {
      await rpc('auth.logout', { platform: pid, account, confirm: true })
      onToast('info', t('已移除本地凭证', 'Removed local credential'))
      await load(false)
    } catch (err) {
      onToast('error', t('登出失败', 'Logout failed'), err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey(null)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" onClick={onClose}>
      <div
        className="flex max-h-[86vh] w-full max-w-[700px] flex-col overflow-hidden rounded-[14px] border shadow-2xl"
        style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b px-5 py-3.5" style={{ borderColor: 'var(--border-subtle)' }}>
          <div className="flex items-center gap-2">
            <ShieldCheck size={16} style={{ color: 'var(--accent)' }} />
            <h3 className="text-[14.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
              {platformId
                ? t(`平台账号配置 · ${groups[0]?.name || platformId}`, `Account Setup · ${groups[0]?.name || platformId}`)
                : t('平台账号与浏览器一键配置', 'Platform Accounts & 1-Click Browser Setup')}
            </h3>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={loading}
              onClick={() => void load(true)}
              className="hs-btn-ghost flex items-center gap-1 !h-7 !px-2.5 text-[12px]"
            >
              {loading ? <Loader2 size={12.5} className="animate-spin" /> : <RefreshCw size={12.5} />}
              <span>{t('在线体检', 'Verify All')}</span>
            </button>
            <button type="button" onClick={onClose} className="hs-icon-btn !h-7 !w-7">
              <X size={14} />
            </button>
          </div>
        </div>

        <div className="flex-1 space-y-3.5 overflow-y-auto p-5">
          {/* Desktop Chrome 1-Click Connection Status Bar */}
          <div
            className="rounded-[12px] border p-3.5"
            style={{ background: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex min-w-0 items-center gap-2.5">
                <div
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[8px]"
                  style={{
                    background: browserStatus?.desktopChromeReady ? 'var(--success-tint)' : 'var(--warning-tint)',
                    color: browserStatus?.desktopChromeReady ? 'var(--success)' : 'var(--warning)',
                  }}
                >
                  <Chrome size={16} />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                    <span>
                      {browserStatus?.desktopChromeReady
                        ? t('桌面 Chrome 已连接（可一键同步）', 'Desktop Chrome Ready (1-Click Sync)')
                        : t('桌面 Chrome 未连接（仍可使用独立浏览器登录）', 'Desktop Chrome Not Connected')}
                    </span>
                  </div>
                  <div className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                    {browserStatus?.desktopChromeReady
                      ? t('凭证仅存本机 ~/.hsocial/auth/ (0600)，同步后全程后台无头运行。', 'Credentials stay local (~/.hsocial/auth/, mode 0600).')
                      : t('在真实 Chrome 打开 chrome://inspect/#remote-debugging 并开启远程调试，或直接点下方「独立浏览器登录」。', 'Enable chrome://inspect/#remote-debugging in Chrome, or use Isolated Browser Login below.')}
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {!browserStatus?.desktopChromeReady && (
                  <button
                    type="button"
                    onClick={() =>
                      void copyText(
                        'chrome://inspect/#remote-debugging',
                        t('已复制 Chrome 调试设置地址', 'Copied chrome://inspect/#remote-debugging'),
                        (kind, msg) => onToast(kind, msg),
                      )
                    }
                    className="hs-btn-ghost flex items-center gap-1 !h-7 !px-2.5 text-[11.5px]"
                  >
                    <Copy size={11.5} />
                    <span>{t('复制开启地址', 'Copy URL')}</span>
                  </button>
                )}
                {!browserStatus?.desktopChromeReady && isMacDesktop() && (
                  <button
                    type="button"
                    disabled={busyKey === 'auth-chrome'}
                    onClick={() => void handleAuthorizeMacChrome()}
                    className="hs-btn-ghost flex items-center gap-1 !h-7 !px-2.5 text-[11.5px]"
                  >
                    {busyKey === 'auth-chrome' ? <Loader2 size={11.5} className="animate-spin" /> : <ShieldCheck size={11.5} />}
                    <span>{t('授权 Chrome', 'Authorize Chrome')}</span>
                  </button>
                )}
                <button
                  type="button"
                  disabled={busyKey === 'chrome-mcp'}
                  onClick={() => void handleInstallChromeMcp()}
                  className="hs-btn-ghost flex items-center gap-1 !h-7 !px-2.5 text-[11.5px]"
                >
                  {busyKey === 'chrome-mcp' ? <Loader2 size={11.5} className="animate-spin" /> : <Wrench size={11.5} />}
                  <span>{t('同步浏览器 MCP', 'Sync Chrome MCP')}</span>
                </button>
                {!platformId && groups.length > 0 && (
                  <button
                    type="button"
                    disabled={busyKey === 'auto-bind-all'}
                    onClick={() => void handleAutoBindAll()}
                    className="hs-btn-primary flex items-center gap-1 !h-7 !px-3 text-[11.5px]"
                  >
                    {busyKey === 'auto-bind-all' ? <Loader2 size={11.5} className="animate-spin" /> : <Sparkles size={11.5} />}
                    <span>{t('一键同步全部平台', 'Sync All Platforms')}</span>
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Pending Isolated Sub-Account Capture Banner */}
          {pendingSub && (
            <div
              className="flex flex-wrap items-center justify-between gap-2.5 rounded-[11px] border px-3.5 py-3"
              style={{ background: 'var(--accent-soft)', borderColor: 'var(--accent)' }}
            >
              <div className="min-w-0 text-[12px]" style={{ color: 'var(--text-primary)' }}>
                <div className="font-semibold">
                  {t(`独立浏览器窗口已打开（${pendingSub.platform} · ${pendingSub.profile}）`, `Isolated login window open (${pendingSub.platform})`)}
                </div>
                <div className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                  {t('在弹出的 Chrome 窗口登录目标账号后，点击右侧按钮保存独立凭证。', 'Sign in inside the browser window, then click Capture below.')}
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={busyKey === 'capture-sub'}
                  onClick={() => void handleCapturePendingSub()}
                  className="hs-btn-primary flex items-center gap-1 !h-7.5 !px-3 text-[12px]"
                >
                  {busyKey === 'capture-sub' ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />}
                  <span>{t('完成登录并捕获', 'Capture Session')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleClosePendingSub()}
                  className="hs-btn-ghost !h-7.5 !px-2.5 text-[12px]"
                >
                  {t('关闭', 'Close')}
                </button>
              </div>
            </div>
          )}

          {/* Platform Account Cards */}
          {loading && groups.length === 0 ? (
            <div className="flex h-[120px] items-center justify-center gap-2 text-[12.5px]" style={{ color: 'var(--text-tertiary)' }}>
              <Loader2 size={15} className="animate-spin" />
              <span>{t('加载中…', 'Loading…')}</span>
            </div>
          ) : groups.length === 0 ? (
            <div className="rounded-[10px] border p-6 text-center text-[12.5px]" style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}>
              {t('当前暂无可配置账号的平台，请先在「市场」中启用或安装对应插件。', 'No active platform adapters found.')}
            </div>
          ) : (
            groups.map((g) => {
              const vis = getPlatformVisual(g.platformId, g.name, lang)
              const showingCookieForm = cookiePlatform === g.platformId
              return (
                <div
                  key={g.platformId}
                  className="rounded-[12px] border p-3.5"
                  style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-canvas)' }}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2.5">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <div
                        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[8px] text-[12px] font-bold"
                        style={{ background: vis.tileBg, color: vis.tileFg }}
                      >
                        {vis.glyph}
                      </div>
                      <div className="min-w-0">
                        <div className="text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                          {g.name}{' '}
                          <span className="font-mono-code text-[11px] font-normal" style={{ color: 'var(--text-tertiary)' }}>
                            ({g.platformId})
                          </span>
                        </div>
                        <div className="text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                          {g.accountCount > 0
                            ? t(`已配置 ${g.accountCount} 个账号（健康 ${g.healthyCount}）`, `${g.accountCount} account(s), ${g.healthyCount} healthy`)
                            : t('尚未配置本地账号', 'No connected accounts yet')}
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {g.supportsChromeCapture && (
                        <>
                          <button
                            type="button"
                            disabled={busyKey === `sync:${g.platformId}`}
                            onClick={() => void handleChromeSync(g.platformId, g.name)}
                            className="hs-btn-primary flex items-center gap-1 !h-7 !px-2.5 text-[11.5px]"
                          >
                            {busyKey === `sync:${g.platformId}` ? <Loader2 size={12} className="animate-spin" /> : <Chrome size={12} />}
                            <span>{t('Chrome 同步', 'Sync Chrome')}</span>
                          </button>
                          <button
                            type="button"
                            disabled={busyKey === `sub:${g.platformId}`}
                            onClick={() => void handleLaunchIsolatedLogin(g.platformId, g.name)}
                            className="hs-btn-ghost flex items-center gap-1 !h-7 !px-2.5 text-[11.5px]"
                          >
                            {busyKey === `sub:${g.platformId}` ? <Loader2 size={12} className="animate-spin" /> : <UserPlus size={12} />}
                            <span>{t('独立浏览器登录', 'Isolated Login')}</span>
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          setCookiePlatform(showingCookieForm ? null : g.platformId)
                          setCookieInput('')
                          setCookieAlias('')
                        }}
                        className="hs-btn-ghost flex items-center gap-1 !h-7 !px-2.5 text-[11.5px]"
                      >
                        <KeyRound size={11.5} />
                        <span>{t('手动 Cookie', 'Cookie')}</span>
                      </button>
                    </div>
                  </div>

                  {/* Manual Cookie Import Drawer */}
                  {showingCookieForm && (
                    <div
                      className="mt-3 space-y-2 rounded-[9px] border p-3"
                      style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-default)' }}
                    >
                      <div className="flex items-center gap-2">
                        <input
                          type="password"
                          value={cookieInput}
                          onChange={(e) => setCookieInput(e.target.value)}
                          placeholder={t(`粘贴 ${g.name} 浏览器 Cookie 字符串（仅存本机 0600，不外传）`, `Paste ${g.name} Cookie header string`)}
                          className="hs-input font-mono-code h-8 flex-1 px-2.5 text-[12px]"
                        />
                        <input
                          value={cookieAlias}
                          onChange={(e) => setCookieAlias(e.target.value)}
                          placeholder={t('别名(可选)', 'Alias')}
                          className="hs-input h-8 w-[108px] px-2.5 text-[12px]"
                        />
                      </div>
                      <div className="flex justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={() => setCookiePlatform(null)}
                          className="hs-btn-ghost !h-7 !px-2.5 text-[11.5px]"
                        >
                          {t('取消', 'Cancel')}
                        </button>
                        <button
                          type="button"
                          disabled={busyKey === `cookie:${g.platformId}` || !cookieInput.trim()}
                          onClick={() => void handleImportCookie(g.platformId, g.name)}
                          className="hs-btn-primary flex items-center gap-1 !h-7 !px-3 text-[11.5px]"
                        >
                          {busyKey === `cookie:${g.platformId}` ? <Loader2 size={11.5} className="animate-spin" /> : <Plus size={11.5} />}
                          <span>{t('导入凭证', 'Import')}</span>
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Connected Account Rows */}
                  {g.accounts.length > 0 && (
                    <div className="mt-3 space-y-1.5">
                      {g.accounts.map((acc) => {
                        const healthy = acc.status === 'healthy'
                        const isEditing = editingMeta?.platform === acc.platform && editingMeta?.account === acc.account
                        return (
                          <div
                            key={`${acc.platform}:${acc.account}`}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border px-3 py-2 text-[12px]"
                            style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}
                          >
                            <div className="flex min-w-0 flex-1 items-center gap-2">
                              {healthy ? (
                                <CheckCircle2 size={13.5} className="shrink-0" style={{ color: 'var(--success)' }} />
                              ) : (
                                <ShieldAlert size={13.5} className="shrink-0" style={{ color: 'var(--warning)' }} />
                              )}
                              {isEditing ? (
                                <div className="flex items-center gap-1.5">
                                  <input
                                    value={editingMeta.label}
                                    onChange={(e) => setEditingMeta({ ...editingMeta, label: e.target.value })}
                                    onKeyDown={(e) => {
                                      if (e.key === 'Enter') void handleSaveMeta()
                                      if (e.key === 'Escape') setEditingMeta(null)
                                    }}
                                    placeholder={t('输入账号备注', 'Account label')}
                                    className="hs-input h-6.5 w-[150px] px-2 text-[11.5px]"
                                    autoFocus
                                  />
                                  <button
                                    type="button"
                                    onClick={() => void handleSaveMeta()}
                                    className="hs-btn-primary !h-6.5 !px-2 text-[11px]"
                                  >
                                    {t('保存', 'Save')}
                                  </button>
                                </div>
                              ) : (
                                <>
                                  <span className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
                                    {acc.user?.name || acc.label || acc.account}
                                  </span>
                                  <span className="font-mono-code text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                                    {acc.account}
                                  </span>
                                </>
                              )}
                              {acc.current && (
                                <span
                                  className="shrink-0 rounded-full px-1.5 py-0.2 text-[10px] font-medium"
                                  style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                                >
                                  {t('默认', 'Active')}
                                </span>
                              )}
                              {acc.days_until_expiry != null && acc.days_until_expiry >= 0 && (
                                <span className="shrink-0 text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>
                                  {t(`余 ${acc.days_until_expiry} 天`, `${acc.days_until_expiry}d left`)}
                                </span>
                              )}
                            </div>

                            <div className="flex shrink-0 items-center gap-1">
                              <button
                                type="button"
                                disabled={busyKey === `verify:${acc.platform}:${acc.account}`}
                                onClick={() => void handleVerifyAccount(acc.platform, acc.account)}
                                title={t('在线校验登录态', 'Verify online')}
                                className="hs-btn-ghost !h-6.5 !px-2 text-[11px]"
                              >
                                {busyKey === `verify:${acc.platform}:${acc.account}` ? <Loader2 size={11} className="animate-spin" /> : t('校验', 'Check')}
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  setEditingMeta({
                                    platform: acc.platform,
                                    account: acc.account,
                                    label: acc.label || '',
                                  })
                                }
                                title={t('修改备注', 'Edit label')}
                                className="hs-icon-btn !h-6.5 !w-6.5"
                              >
                                <Edit3 size={11.5} />
                              </button>
                              {!acc.current && (
                                <button
                                  type="button"
                                  disabled={busyKey === `use:${acc.platform}:${acc.account}`}
                                  onClick={() => void handleUseAccount(acc.platform, acc.account)}
                                  className="hs-btn-ghost !h-6.5 !px-2 text-[11px]"
                                >
                                  {t('设为默认', 'Use')}
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={busyKey === `out:${acc.platform}:${acc.account}`}
                                onClick={() => void handleLogout(acc.platform, acc.account)}
                                title={t('移除本地凭证', 'Remove credential')}
                                className="hs-icon-btn !h-6.5 !w-6.5 hover:text-[var(--danger)]"
                              >
                                <LogOut size={12} />
                              </button>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              )
            })
          )}
        </div>
      </div>
    </div>
  )
}
