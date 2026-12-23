import { Loader2, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { useDesktopI18n } from '../lib/i18n'
import type { BrowserCall } from '../lib/browser-live'

export interface ExternalBrowserInfo {
  id: string
  name: string
  channel: string
  profiles: Array<{ dirName: string; displayName: string }>
}

/** Copies sign-ins and bookmarks from Chrome, Edge or Brave into a profile of the separate browser. */
export function BrowserImport({ call, browsers: externalBrowsers, onClose, onDone }: {
  call: BrowserCall
  browsers: ExternalBrowserInfo[]
  onClose: () => void
  onDone: (result: { profile: string; profiles: string[]; copiedCount: number; skippedCount: number }) => void
}) {
  const { t } = useDesktopI18n()
  const [importBrowserId, setImportBrowserId] = useState(externalBrowsers[0]?.id ?? '')
  const [importProfileDir, setImportProfileDir] = useState(externalBrowsers[0]?.profiles[0]?.dirName ?? 'Default')
  const [importTargetName, setImportTargetName] = useState('imported-work')
  const [importCookies, setImportCookies] = useState(true)
  const [importBookmarks, setImportBookmarks] = useState(true)
  const [importStorage, setImportStorage] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const selectedExternal = externalBrowsers.find((b) => b.id === importBrowserId) ?? externalBrowsers[0]

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      onClose()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])

  const submit = async () => {
    if (!importBrowserId || busy) return
    setBusy(true)
    setError('')
    try {
      onDone(await call('importProfile', {
        browserId: importBrowserId,
        profileDirName: importProfileDir,
        targetProfile: importTargetName.trim() || `import-${importBrowserId}`,
        includeCookies: importCookies,
        includeBookmarks: importBookmarks,
        includeStorage: importStorage,
      }))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setBusy(false)
    }
  }

  return createPortal(
          <div
            className="fixed inset-0 z-[10000] flex items-center justify-center p-4 backdrop-blur-sm"
            style={{ background: 'rgba(0, 0, 0, 0.45)' }}
            onClick={() => onClose()}
          >
            <div
              className="animate-modal w-full max-w-[500px] overflow-hidden rounded-[16px] border"
              style={{ background: 'var(--bg-sheet)', borderColor: 'var(--border-default)', boxShadow: 'var(--shadow-modal)' }}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex h-[46px] items-center justify-between border-b px-4" style={{ borderColor: 'var(--border-subtle)' }}>
                <span className="text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                  {t('从外部浏览器导入数据至隔离持久档案', 'Import External Browser Profile')}
                </span>
                <button type="button" onClick={() => onClose()} className="hs-icon-btn !size-7">
                  <X size={14} />
                </button>
              </div>

              <div className="space-y-3 p-4 text-[12px]">
                {externalBrowsers.length === 0 ? (
                  <div className="rounded-[10px] border p-4 text-center" style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}>
                    {t('未检测到本机 Chrome / Edge / Brave 配置目录，可直接切换到「我的 Chrome」直连或在内置持久档案中登录。', 'No local Chromium browser profile detected.')}
                  </div>
                ) : (
                  <>
                    <div className="grid grid-cols-2 gap-2.5">
                      <label className="space-y-1">
                        <span className="font-medium" style={{ color: 'var(--text-secondary)' }}>{t('来源浏览器', 'Source Browser')}</span>
                        <select
                          value={selectedExternal?.id || ''}
                          onChange={(e) => {
                            const b = externalBrowsers.find((x) => x.id === e.target.value)
                            setImportBrowserId(e.target.value)
                            setImportProfileDir(b?.profiles[0]?.dirName || 'Default')
                          }}
                          className="hs-input h-8 w-full px-2 text-[12px]"
                        >
                          {externalBrowsers.map((b) => (
                            <option key={b.id} value={b.id}>{b.name}</option>
                          ))}
                        </select>
                      </label>
                      <label className="space-y-1">
                        <span className="font-medium" style={{ color: 'var(--text-secondary)' }}>{t('来源配置 (Profile)', 'Profile')}</span>
                        <select
                          value={importProfileDir}
                          onChange={(e) => setImportProfileDir(e.target.value)}
                          className="hs-input h-8 w-full px-2 text-[12px]"
                        >
                          {(selectedExternal?.profiles ?? []).map((p) => (
                            <option key={p.dirName} value={p.dirName}>
                              {p.displayName} ({p.dirName})
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>

                    <label className="block space-y-1">
                      <span className="font-medium" style={{ color: 'var(--text-secondary)' }}>{t('目标工作区档案名', 'Target Workspace Profile')}</span>
                      <input
                        value={importTargetName}
                        onChange={(e) => setImportTargetName(e.target.value)}
                        placeholder="imported-work"
                        className="hs-input font-mono-code h-8 w-full px-2.5 text-[12px]"
                      />
                    </label>

                    <div className="space-y-1.5">
                      <label className="flex cursor-pointer items-start gap-2 rounded-[9px] border p-2.5" style={{ background: 'var(--bg-card-soft)', borderColor: 'var(--border-subtle)' }}>
                        <input type="checkbox" checked={importCookies} onChange={(e) => setImportCookies(e.target.checked)} className="mt-0.5" />
                        <span>
                          <strong style={{ color: 'var(--text-primary)' }}>{t('登录态（Cookies）', 'Session Cookies')}</strong>
                          <span className="block text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                            {t('仅做本地 0700 隔离克隆，绝不向日志或模型上下文输出明文', 'Cloned locally into 0700 storage; never logged or exposed.')}
                          </span>
                        </span>
                      </label>
                      <label className="flex cursor-pointer items-start gap-2 rounded-[9px] border p-2.5" style={{ background: 'var(--bg-card-soft)', borderColor: 'var(--border-subtle)' }}>
                        <input type="checkbox" checked={importStorage} onChange={(e) => setImportStorage(e.target.checked)} className="mt-0.5" />
                        <span>
                          <strong style={{ color: 'var(--text-primary)' }}>{t('站点本地存储（LocalStorage / SessionStorage）', 'Site Storage')}</strong>
                        </span>
                      </label>
                      <label className="flex cursor-pointer items-start gap-2 rounded-[9px] border p-2.5" style={{ background: 'var(--bg-card-soft)', borderColor: 'var(--border-subtle)' }}>
                        <input type="checkbox" checked={importBookmarks} onChange={(e) => setImportBookmarks(e.target.checked)} className="mt-0.5" />
                        <span>
                          <strong style={{ color: 'var(--text-primary)' }}>{t('书签与偏好设置', 'Bookmarks & Preferences')}</strong>
                        </span>
                      </label>
                    </div>
                  </>
                )}

                {error && <p role="alert" className="text-[11.5px]" style={{ color: 'var(--danger)' }}>{error}</p>}

                <div className="flex justify-end gap-2 pt-1">
                  <button type="button" onClick={() => onClose()} className="hs-btn-surface h-8 px-3 text-[12px]">
                    {t('取消', 'Cancel')}
                  </button>
                  {externalBrowsers.length > 0 && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void submit()}
                      className="flex h-8 items-center gap-1.5 rounded-[8px] px-3.5 text-[12px] font-semibold text-white transition hover:brightness-95 disabled:opacity-50"
                      style={{ background: 'var(--fox)' }}
                    >
                      {busy && <Loader2 size={13} className="animate-spin" />}
                      <span>{t('开始本地隔离导入', 'Import to Isolated Profile')}</span>
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>,
    document.body,
  )
}
