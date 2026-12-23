import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'

export type DesktopLang = 'zh' | 'en'

const STORAGE_KEY = 'hsocial-desktop-lang'

let currentLangCache: DesktopLang = 'zh'

export function detectInitialDesktopLang(): DesktopLang {
  if (typeof window === 'undefined') return 'zh'
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY)
    if (saved === 'en' || saved === 'zh') {
      currentLangCache = saved
      return saved
    }
    const nav = (window.navigator?.language || '').toLowerCase()
    const detected: DesktopLang = nav.startsWith('zh') ? 'zh' : 'en'
    currentLangCache = detected
    return detected
  } catch {
    return 'zh'
  }
}

export function getCurrentDesktopLang(): DesktopLang {
  return currentLangCache
}

interface DesktopI18nContextValue {
  lang: DesktopLang
  isEn: boolean
  setLang: (next: DesktopLang) => void
  toggleLang: () => void
  t: (zh: string, en: string) => string
}

const DesktopI18nContext = createContext<DesktopI18nContextValue>({
  lang: 'zh',
  isEn: false,
  setLang: () => {},
  toggleLang: () => {},
  t: (zh) => zh,
})

export function DesktopI18nProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<DesktopLang>(() => detectInitialDesktopLang())

  useEffect(() => {
    currentLangCache = lang
    try {
      window.localStorage.setItem(STORAGE_KEY, lang)
    } catch {
      // ignore storage quota errors
    }
    if (typeof document !== 'undefined') {
      document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN'
    }
  }, [lang])

  const setLang = useCallback((next: DesktopLang) => {
    currentLangCache = next
    setLangState(next)
  }, [])

  const toggleLang = useCallback(() => {
    setLangState((prev) => {
      const next: DesktopLang = prev === 'en' ? 'zh' : 'en'
      currentLangCache = next
      return next
    })
  }, [])

  const t = useCallback((zh: string, en: string) => (lang === 'en' ? en : zh), [lang])

  const value = useMemo<DesktopI18nContextValue>(
    () => ({
      lang,
      isEn: lang === 'en',
      setLang,
      toggleLang,
      t,
    }),
    [lang, setLang, toggleLang, t],
  )

  return <DesktopI18nContext.Provider value={value}>{children}</DesktopI18nContext.Provider>
}

export function useDesktopI18n(): DesktopI18nContextValue {
  return useContext(DesktopI18nContext)
}
