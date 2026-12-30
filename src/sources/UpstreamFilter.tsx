import { useEffect, useId, useRef, useState } from 'react'
import { Check, ChevronDown, FolderGit2 } from 'lucide-react'
import { providerLabels } from '../platform/api'
import type { UpstreamOption } from '../library/catalog'
import { useT } from '../i18n'

type Props = {
  value: string
  options: UpstreamOption[]
  onChange: (value: string) => void
}

export function UpstreamFilter({ value, options, onChange }: Props) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState(0)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const listId = useId()
  const selected = options.find((option) => option.key === value)
  const search = query.trim().toLowerCase()
  const rows = search
    ? options.filter((o) => o.key.includes(search))
    : [{ key: '', repo: t('全部上游'), provider: null, count: 0 }, ...options]
  const active = Math.max(0, Math.min(cursor, rows.length - 1))

  useEffect(() => {
    if (!open) return
    function dismiss(event: PointerEvent) {
      if (!root.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [open])
  useEffect(() => {
    if (open) document.getElementById(listId + '-' + active)?.scrollIntoView({ block: 'nearest' })
  }, [open, active, listId, query])

  function choose(key: string) {
    onChange(key)
    setOpen(false)
    trigger.current?.focus()
  }
  return (
    <div className="repo-filter" ref={root}>
      <button
        ref={trigger}
        type="button"
        className={'repo-trigger' + (selected ? ' has-repo' : '')}
        title={selected?.repo || t('按上游仓库或包名筛选')}
        aria-label={t('按上游筛选 · {repo}', { repo: selected?.repo || t('全部上游') })}
        aria-expanded={open}
        aria-haspopup="listbox"
        onClick={() => {
          setQuery('')
          setCursor(options.findIndex((item) => item.key === value) + 1)
          setOpen(!open)
        }}
      >
        <FolderGit2 />
        <span>{selected?.repo || t('全部上游')}</span>
        <ChevronDown />
      </button>
      {open && (
        <div className="repo-menu">
          <input
            autoFocus
            type="search"
            role="combobox"
            autoComplete="off"
            spellCheck={false}
            aria-label={t('搜索上游仓库或包名')}
            placeholder={t('搜索上游仓库或包名')}
            aria-controls={listId}
            aria-expanded="true"
            aria-activedescendant={rows.length ? listId + '-' + active : undefined}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value)
              setCursor(0)
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return
              if (event.key === 'Tab') {
                setOpen(false)
              } else if (event.key === 'Escape') {
                event.preventDefault()
                setOpen(false)
                trigger.current?.focus()
              } else if (event.key === 'Enter') {
                event.preventDefault()
                if (rows[active]) choose(rows[active].key)
              } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault()
                if (rows.length)
                  setCursor((active + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length)
              }
            }}
          />
          <div role="listbox" id={listId} aria-label={t('上游仓库与包')}>
            {rows.map((row, i) => (
              <div
                key={row.key}
                role="option"
                id={listId + '-' + i}
                aria-selected={row.key === value}
                className={i === active ? 'repo-option active' : 'repo-option'}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => choose(row.key)}
              >
                <span>{row.key === value && <Check />}</span>
                <span>{row.repo}</span>
                {row.provider && <small>{providerLabels[row.provider]}</small>}
                {row.provider && <code>{row.count}</code>}
              </div>
            ))}
          </div>
          {!rows.length && <p role="status">{t('没有匹配的上游')}</p>}
        </div>
      )}
    </div>
  )
}
