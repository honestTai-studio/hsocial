import { Component, StrictMode, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { DynamicIslandHud } from './components/DynamicIslandHud'
import { DesktopI18nProvider } from './lib/i18n'
import { restoreAfterUpdate } from './lib/update-resume'
import './index.css'

class RootErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  render() {
    if (this.state.error) {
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
            fontFamily: 'Inter, -apple-system, sans-serif',
          }}
        >
          <div
            style={{
              maxWidth: 520,
              background: '#ffffff',
              borderRadius: 14,
              padding: 24,
              boxShadow: '0 0 0 0.5px rgba(0,0,0,0.1), 0 8px 24px rgba(0,0,0,0.08)',
            }}
          >
            <h2 style={{ margin: 0, fontSize: 16, fontWeight: 600, color: '#d8423b' }}>工作台加载异常</h2>
            <pre
              style={{
                marginTop: 12,
                padding: 12,
                borderRadius: 8,
                background: '#f4f5f7',
                fontSize: 12,
                overflow: 'auto',
                whiteSpace: 'pre-wrap',
              }}
            >
              请重新打开工作台后再试。
            </pre>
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
