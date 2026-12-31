import { useCallback, useSyncExternalStore } from 'react'
import { en } from './locales/en'
import { fr } from './locales/fr'
import { ru } from './locales/ru'
import { es } from './locales/es'
import { ar } from './locales/ar'

export type Locale = 'zh' | 'en' | 'fr' | 'ru' | 'es' | 'ar'

export type LocaleMeta = {
  code: Locale
  nativeLabel: string
  shortLabel: string
  intlLocale: string
  dir: 'ltr' | 'rtl'
}

export const LOCALES: readonly LocaleMeta[] = [
  { code: 'zh', nativeLabel: '简体中文', shortLabel: '中文', intlLocale: 'zh-CN', dir: 'ltr' },
  { code: 'en', nativeLabel: 'English', shortLabel: 'EN', intlLocale: 'en-US', dir: 'ltr' },
  { code: 'fr', nativeLabel: 'Français', shortLabel: 'FR', intlLocale: 'fr-FR', dir: 'ltr' },
  { code: 'ru', nativeLabel: 'Русский', shortLabel: 'RU', intlLocale: 'ru-RU', dir: 'ltr' },
  { code: 'es', nativeLabel: 'Español', shortLabel: 'ES', intlLocale: 'es-ES', dir: 'ltr' },
  { code: 'ar', nativeLabel: 'العربية', shortLabel: 'AR', intlLocale: 'ar', dir: 'rtl' },
] as const

const STORAGE_KEY = 'lsh-lang'

const dictionaries: Record<Exclude<Locale, 'zh'>, Record<string, string>> = {
  en,
  fr,
  ru,
  es,
  ar,
}

const VALID_LOCALES = new Set<string>(LOCALES.map((item) => item.code))

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && VALID_LOCALES.has(value)
}

export function localeMeta(locale: Locale): LocaleMeta {
  return LOCALES.find((item) => item.code === locale) ?? LOCALES[0]
}

function detectInitialLocale(): Locale {
  if (typeof window === 'undefined') return 'zh'
  try {
    if (window.localStorage) {
      const saved = window.localStorage.getItem(STORAGE_KEY)
      if (isLocale(saved)) return saved
    } else {
      return 'zh'
    }
  } catch {
    return 'zh'
  }
  const navLangs =
    typeof navigator !== 'undefined'
      ? navigator.languages?.length
        ? navigator.languages
        : [navigator.language]
      : []
  for (const raw of navLangs) {
    const code = (raw || '').toLowerCase().split(/[-_]/)[0]
    if (isLocale(code)) return code
  }
  return 'zh'
}

let currentLocale: Locale = detectInitialLocale()
const listeners = new Set<() => void>()

export function applyDocumentLocale(locale: Locale = currentLocale) {
  if (typeof document === 'undefined' || !document.documentElement) return
  const meta = localeMeta(locale)
  document.documentElement.lang = meta.intlLocale
  document.documentElement.dir = meta.dir
  document.documentElement.dataset.locale = meta.code
}

applyDocumentLocale(currentLocale)

export function getLocale(): Locale {
  return currentLocale
}

export function setLocale(next: Locale) {
  if (!isLocale(next)) return
  currentLocale = next
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(STORAGE_KEY, next)
    }
  } catch {
    // Ignore storage access errors
  }
  applyDocumentLocale(next)
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useLocale(): Locale {
  return useSyncExternalStore(subscribe, getLocale, getLocale)
}

export function intlLocale(locale: Locale = currentLocale): string {
  return localeMeta(locale).intlLocale
}

function interpolate(template: string, vars?: Record<string, string | number>): string {
  if (!vars) return template
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    Object.hasOwn(vars, key) ? String(vars[key]) : match,
  )
}

export function t(
  source: string,
  vars?: Record<string, string | number>,
  locale: Locale = currentLocale,
): string {
  if (!source) return ''
  if (locale === 'zh') return interpolate(source, vars)
  const table = dictionaries[locale]
  const translated = Object.hasOwn(table, source)
    ? table[source]
    : Object.hasOwn(en, source)
      ? en[source]
      : source
  return interpolate(translated, vars)
}

export function useT() {
  const locale = useLocale()
  return useCallback(
    (source: string, vars?: Record<string, string | number>) => t(source, vars, locale),
    [locale],
  )
}

export function translateBackendText(raw: string, locale: Locale = currentLocale): string {
  if (!raw || locale === 'zh') return raw
  const table = dictionaries[locale]
  if (Object.hasOwn(table, raw)) return table[raw]
  if (Object.hasOwn(en, raw)) return en[raw]
  return raw
}
