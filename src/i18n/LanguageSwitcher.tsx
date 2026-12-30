import { Globe } from 'lucide-react'
import { LOCALES, setLocale, useLocale, useT, type Locale } from './index'

export function LanguageSwitcher({ compact = false }: { compact?: boolean }) {
  const locale = useLocale()
  const t = useT()

  return (
    <label
      className={compact ? 'lang-switcher is-compact' : 'lang-switcher'}
      title={t('界面语言')}
      aria-label={t('界面语言')}
    >
      <Globe size={compact ? 14 : 15} aria-hidden="true" />
      <select
        aria-label={t('界面语言')}
        value={locale}
        onChange={(e) => setLocale(e.target.value as Locale)}
      >
        {LOCALES.map((item) => (
          <option key={item.code} value={item.code}>
            {compact ? item.shortLabel : item.nativeLabel}
          </option>
        ))}
      </select>
    </label>
  )
}
