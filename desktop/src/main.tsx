import { Component, StrictMode, type ErrorInfo, type ReactNode } from 'react'
import { App } from './App'
import { DynamicIslandHud } from './components/DynamicIslandHud'
import { openExternalUrl, rpc } from './lib/api'
import { DesktopI18nProvider } from './lib/i18n'
import { restoreAfterUpdate } from './lib/update-resume'
import { createRoot } from 'react-dom/client'
import './index.css'

const REPO_NEW_ISSUE = 'https://github.com/honestTai/hsocial/issues/new'

function scrubFallbackStack(raw: string): string {
  return String(raw || '')
    .replace(/\/Users\/[^/\s:'"`)]+/g, '<HOME>')
    .replace(/\/home\/[^/\s:'"`)]+/g, '<HOME>')
    .replace(/[A-Za-z]:\\Users\\[^\\\s:'"`)]+/g, '<HOME>')
    .replace(/\b(?:sk|pk|rk)-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, '[REDACTED]')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, '[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/gi, '[REDACTED]')
    .slice(0, 2600)
}

function reportClientError(kind: string, message: string, stack: string) {
  try {
    void rpc('diagnostics.recordUiError', {
      kind,
      title: message.split('\n')[0].slice(0, 180),
      message: message.slice(0, 800),
      stack: stack.slice(0, 3500),
      route: typeof window !== 'undefined' ? window.location.hash.slice(0, 48) : '',
    }).catch(() => {})
  } catch {}
}

if (typeof window !== 'undefined') {
  window.addEventListener('error', (ev) => {
    const err = ev.error
    const msg = err instanceof Error ? err.message : String(ev.message || 'Window error')
    const stack = err instanceof Error && err.stack ? err.stack : `${msg} (${ev.filename || ''}:${ev.lineno || 0})`
    reportClientError('windowError', msg, stack)
  })
  window.addEventListener('unhandledrejection', (ev) => {
    const r = ev.reason
    const msg = r instanceof Error ? r.message : String(r || 'Unhandled promise rejection')
    const stack = r instanceof Error && r.stack ? r.stack : msg
    reportClientError('unhandledRejection', msg, stack)
  })
}

class RootErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null; copied: boolean }> {
  state: { error: Error | null; copied: boolean } = { error: null, copied: false }

  static getDerivedStateFromError(error: Error) {
    return { error, copied: false }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    const combinedStack = [error.stack || error.message, info?.componentStack || ''].filter(Boolean).join('\n')
    reportClientError('errorBoundary', error.message || 'React render crash', combinedStack)
  }

  handleFeedback = () => {
    const err = this.state.error
    const safeMsg = scrubFallbackStack(err?.message || 'Unknown render error')
    const safeStack = scrubFallbackStack(err?.stack || safeMsg)
    const body = [
      '### 现象',
      '桌面端工作台界面触发渲染异常（ErrorBoundary 捕获）。',
      '',
      '<details>',
      '<summary>脱敏渲染异常堆栈</summary>',
      '',
      '```text',
      safeStack,
      '```',
      '</details>',
    ].join('\n')
    try {
      void navigator.clipboard?.writeText(body)
    } catch {}
    this.setState({ copied: true })
    const url = `${REPO_NEW_ISSUE}?labels=bug&title=${encodeURIComponent(`[Crash] ${safeMsg.slice(0, 90)}`)}&body=${encodeURIComponent(body.slice(0, 2800))}`
    try {
      void Promise.resolve(openExternalUrl(url)).catch(() => {
        window.open(url, '_blank', 'noopener')
      })
    } catch {
      window.open(url, '_blank', 'noopener')
    }
  }

  render() {
    if (this.state.error) {
      const safePreview = scrubFallbackStack(this.state.error.stack || this.state.error.message || '工作台渲染异常')
      return (
        <div
          style={{
            height: '100%',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: '#ececed',
            color: '#1c1c1e',
            padding: 24,
            fontFamily: 'Inter, -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif',
          }}
        >
          <div
            style={{
              maxWidth: 540,
              width: '100%',
              background: '#ffffff',
              borderRadius: 14,
              padding: 22,
              boxShadow: '0 0 0 0.5px rgba(0,0,0,0.1), 0 8px 24px rgba(0,0,0,0.08)',
            }}
          >
            <h2 style={{ margin: 0, fontSize: 16, fontWeight: 600, color: '#d8423b' }}>工作台界面发生渲染异常</h2>
            <p style={{ margin: '8px 0 0', fontSize: 13, lineHeight: 1.55, color: '#525760' }}>
              异常堆栈已自动脱敏记录到本地崩溃日志（不含密钥、Cookie 与对话正文）。你可以重新加载工作台，或直接带脱敏堆栈前往 GitHub 反馈。
            </p>
            <pre
              style={{
                marginTop: 12,
                padding: 12,
                borderRadius: 8,
                background: '#f4f5f7',
                fontSize: 11.5,
                maxHeight: 160,
                overflow: 'auto',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
              }}
            >
              {safePreview}
            </pre>
            <div style={{ marginTop: 14, display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              <button
                type="button"
                onClick={() => window.location.reload()}
                style={{
                  height: 32,
                  padding: '0 14px',
                  borderRadius: 8,
                  border: 'none',
                  background: '#18181b',
                  color: '#ffffff',
                  fontSize: 13,
                  fontWeight: 500,
                  cursor: 'pointer',
                }}
              >
                重新加载工作台
              </button>
              <button
                type="button"
                onClick={this.handleFeedback}
                style={{
                  height: 32,
                  padding: '0 14px',
                  borderRadius: 8,
                  border: '1px solid rgba(15, 23, 42, 0.16)',
                  background: '#ffffff',
                  color: '#141416',
                  fontSize: 13,
                  fontWeight: 500,
                  cursor: 'pointer',
                }}
              >
                {this.state.copied ? '已复制脱敏报告并打开 GitHub ↗' : '复制脱敏报告并去 GitHub 反馈 ↗'}
              </button>
            </div>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}

const isIslandWindow =
  typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('window') === 'island'
const updated = isIslandWindow ? null : restoreAfterUpdate()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RootErrorBoundary>
      <DesktopI18nProvider>
        {isIslandWindow ? <DynamicIslandHud /> : <App updated={updated} />}
      </DesktopI18nProvider>
    </RootErrorBoundary>
  </StrictMode>,
)
