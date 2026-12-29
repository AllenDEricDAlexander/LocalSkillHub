import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { AlertCircle, Bot, Check, ChevronDown, Copy, FileCode2, LoaderCircle, Search, X } from 'lucide-react'
import { errorText, type Kind } from './api'

export function ResourceIcon({ kind }: { kind: Kind }) {
  return <span className={'resource-icon ' + kind}>{kind === 'skill' ? <FileCode2 /> : <Bot />}</span>
}

export function Alert({ children }: { children: ReactNode }) {
  return children ? (
    <div className="alert" role="alert">
      <AlertCircle size={17} />
      <div>{children}</div>
    </div>
  ) : null
}
export function Loading() {
  return (
    <div className="loading">
      <LoaderCircle className="spin" size={21} /> 载入中
    </div>
  )
}
export function Empty({
  icon,
  title,
  description,
  children,
}: {
  icon: ReactNode
  title: string
  description: string
  children?: ReactNode
}) {
  return (
    <div className="empty simple">
      <div className="empty-icon">{icon}</div>
      <h3>{title}</h3>
      <p>{description}</p>
      {children}
    </div>
  )
}
export function CopyPath({ text }: { text: string }) {
  const [done, setDone] = useState(false)
  return (
    <div className="path">
      <code dir="ltr" title={text}>
        {text}
      </code>
      <button
        className="icon-btn small"
        title={done ? '已复制' : '复制路径'}
        aria-label="复制路径"
        type="button"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(text)
            setDone(true)
            setTimeout(() => setDone(false), 1600)
          } catch {
            window.prompt('请复制路径', text)
          }
        }}
      >
        {done ? <Check /> : <Copy />}
      </button>
    </div>
  )
}
export function Modal({
  title,
  close,
  children,
  wide = false,
  locked = false,
}: {
  title: string
  close: () => void
  children: ReactNode
  wide?: boolean
  locked?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const id = useId()
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return (
    <dialog
      aria-labelledby={id}
      className={wide ? 'modal wide' : 'modal'}
      ref={ref}
      onCancel={(event) => {
        event.preventDefault()
        if (!locked) close()
      }}
    >
      <div className="modal-bar">
        <h2 id={id}>{title}</h2>
        <button type="button" aria-label="关闭" className="icon-btn" disabled={locked} onClick={close}>
          <X />
        </button>
      </div>
      {children}
    </dialog>
  )
}

export function DialogButtons({
  close,
  busy,
  action,
  disabled = false,
  danger = false,
}: {
  close: () => void
  busy: boolean
  action: string
  disabled?: boolean
  danger?: boolean
}) {
  return (
    <footer className="actions">
      <button type="button" disabled={busy} onClick={close}>
        取消
      </button>
      <button type="submit" className={danger ? 'danger' : 'primary'} disabled={busy || disabled}>
        {busy && <LoaderCircle className="spin" />}
        {action}
      </button>
    </footer>
  )
}

export function SearchBox({
  value,
  set,
  placeholder = '搜索名称、描述或标签',
}: {
  value: string
  set: (s: string) => void
  placeholder?: string
}) {
  return (
    <div className="search">
      <Search />
      <input
        type="search"
        autoComplete="off"
        value={value}
        onChange={(e) => set(e.target.value)}
        aria-label={placeholder}
        placeholder={placeholder}
      />
    </div>
  )
}
export function Select({
  value,
  onChange,
  children,
  label,
}: {
  value: string
  onChange: (s: string) => void
  children: ReactNode
  label: string
}) {
  return (
    <div className="select">
      <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
        {children}
      </select>
      <ChevronDown />
    </div>
  )
}
export function useTask() {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  async function run(task: () => Promise<unknown>) {
    if (busy) return
    setError('')
    setBusy(true)
    try {
      await task()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }
  return { busy, error, run, setError }
}
