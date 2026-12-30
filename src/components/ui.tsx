import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import {
  AlertCircle,
  ArchiveRestore,
  Bot,
  Box,
  Braces,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Clapperboard,
  CodeXml,
  Copy,
  Cpu,
  FileText,
  FlaskConical,
  FolderOpen,
  FolderPlus,
  LoaderCircle,
  Paintbrush,
  Search,
  Server,
  Spline,
  Wrench,
  X,
  type LucideIcon,
} from 'lucide-react'
import {
  copyText,
  createLocalWorkspace,
  errorText,
  pickPath,
  restoreWorkspaceFromBundle,
  selectWorkspace,
  showFolder,
  type Kind,
} from '../platform/api'
import { useT } from '../i18n'

const topics: Record<string, LucideIcon> = {
  前端: CodeXml,
  后端: Server,
  设计: Paintbrush,
  硬件: Cpu,
  动效: Spline,
  视频: Clapperboard,
  工程制造: Box,
  机器人: Bot,
  测试: FlaskConical,
  研发工具: Wrench,
}

export function resourceGlyph(kind: Kind, category: string) {
  return kind === 'subagent' ? Bot : Object.hasOwn(topics, category) ? topics[category] : Braces
}

export function ResourceIcon({ kind, category = '' }: { kind: Kind; category?: string }) {
  const Icon = resourceGlyph(kind, category)
  return (
    <span className={'resource-icon ' + kind} data-topic={category} aria-hidden="true">
      <Icon />
    </span>
  )
}

export function Alert({ children }: { children: ReactNode }) {
  return children ? (
    <div className="alert" role="alert">
      <AlertCircle size={15} />
      <div>{children}</div>
    </div>
  ) : null
}
export function Loading() {
  const t = useT()
  return (
    <div className="loading" role="status">
      <LoaderCircle className="spin" size={18} /> {t('载入中')}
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
export function CopyPath({ text, directory }: { text: string; directory?: string }) {
  const t = useT()
  const [done, setDone] = useState(false)
  const { busy, error, run } = useTask()
  return (
    <div className="path-container">
      <div className="path">
        <code dir="ltr" title={text}>
          {text}
        </code>
        <button
          className="icon-btn small"
          title={done ? t('已复制') : t('复制路径')}
          aria-label={done ? t('已复制路径') : t('复制路径')}
          type="button"
          disabled={busy}
          onClick={() =>
            run(async () => {
              await copyText(text)
              setDone(true)
              window.setTimeout(() => setDone(false), 1600)
            })
          }
        >
          {done ? <Check /> : <Copy />}
        </button>
        {directory && (
          <button
            className="icon-btn small"
            type="button"
            aria-label={t('在文件管理器中打开目录')}
            title={t('在文件管理器中打开目录')}
            disabled={busy}
            onClick={() => run(() => showFolder(directory))}
          >
            <FolderOpen />
          </button>
        )}
      </div>
      {error && (
        <small className="path-error" role="alert">
          {error}
        </small>
      )}
    </div>
  )
}

export function PathField({
  label,
  value,
  onChange,
  placeholder,
  required,
  disabled,
  autoFocus,
  allowToml = false,
  hint,
}: {
  label: string
  value: string
  onChange: (s: string) => void
  placeholder?: string
  required?: boolean
  disabled?: boolean
  autoFocus?: boolean
  allowToml?: boolean
  hint?: string
}) {
  const id = useId()
  const t = useT()
  const { run, error, busy } = useTask()
  function choose(kind: 'folder' | 'toml') {
    void run(async () => {
      const path = await pickPath(kind)
      if (path !== null) onChange(path)
    })
  }
  return (
    <div className="path-field">
      <label htmlFor={id}>{label}</label>
      <div className="path-field-control">
        <input
          id={id}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          required={required}
          disabled={disabled || busy}
          autoFocus={autoFocus}
          spellCheck={false}
          autoComplete="off"
          aria-describedby={hint ? id + '-hint' : undefined}
        />
        <button
          type="button"
          disabled={disabled || busy}
          onClick={() => choose('folder')}
          aria-label={label + ' · ' + t('选择目录')}
        >
          <FolderOpen />
          {t('选择目录')}
        </button>
        {allowToml && (
          <button
            type="button"
            disabled={disabled || busy}
            onClick={() => choose('toml')}
            aria-label={label + ' · ' + t('选择文件 (.toml / .md)')}
          >
            <FileText />
            {t('选择文件 (.toml / .md)')}
          </button>
        )}
      </div>
      {hint && <small id={id + '-hint'}>{hint}</small>}
      <Alert>{error}</Alert>
    </div>
  )
}

export function WorkspaceChooser({
  switching = false,
  disabled = false,
}: {
  switching?: boolean
  disabled?: boolean
}) {
  const t = useT()
  const { run, busy, error } = useTask()
  return (
    <div className="workspace-picker">
      <div className="row-wrap">
        <button
          type="button"
          className={switching ? undefined : 'primary'}
          disabled={disabled || busy}
          onClick={() => run(selectWorkspace)}
        >
          {busy ? <LoaderCircle className="spin" /> : <FolderOpen />}
          {switching ? t('切换已有资源库') : t('打开已有资源库')}
        </button>
        <button
          type="button"
          disabled={disabled || busy}
          onClick={() => run(createLocalWorkspace)}
          title={t('在任意文件夹新建纯本地资源库（无需 GitHub 或 Git 仓库）')}
        >
          <FolderPlus />
          {t('新建本地资源库')}
        </button>
        <button
          type="button"
          disabled={disabled || busy}
          onClick={() => run(restoreWorkspaceFromBundle)}
          title={t('从导出的 .zip 迁移包一键恢复并初始化本地资源库')}
        >
          <ArchiveRestore />
          {t('从迁移包 (.zip) 恢复')}
        </button>
      </div>
      <Alert>{error}</Alert>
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
  const t = useT()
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
        <button type="button" aria-label={t('关闭')} className="icon-btn" disabled={locked} onClick={close}>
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
  const t = useT()
  return (
    <footer className="actions">
      <button type="button" disabled={busy} onClick={close}>
        {t('取消')}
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
  shortcut,
}: {
  value: string
  set: (s: string) => void
  placeholder?: string
  shortcut?: string
}) {
  const t = useT()
  const label = t(placeholder)
  return (
    <div className="search">
      <Search />
      <input
        type="search"
        autoComplete="off"
        value={value}
        onChange={(e) => set(e.target.value)}
        aria-label={label}
        placeholder={label}
      />
      {shortcut && !value && <kbd aria-hidden="true">{shortcut}</kbd>}
    </div>
  )
}
export function Select({
  value,
  onChange,
  children,
  label,
  disabled = false,
}: {
  value: string
  onChange: (s: string) => void
  children: ReactNode
  label: string
  disabled?: boolean
}) {
  return (
    <div className="select">
      <select aria-label={label} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
        {children}
      </select>
      <ChevronDown />
    </div>
  )
}

function buildPageNumbers(current: number, totalPages: number): (number | '...')[] {
  if (totalPages <= 7) return Array.from({ length: totalPages }, (_, i) => i + 1)
  const pages: (number | '...')[] = [1]
  const start = Math.max(2, current - 1)
  const end = Math.min(totalPages - 1, current + 1)
  if (start > 2) pages.push('...')
  for (let p = start; p <= end; p++) pages.push(p)
  if (end < totalPages - 1) pages.push('...')
  pages.push(totalPages)
  return pages
}

export function PaginationBar({
  total,
  page,
  pageSize,
  pageSizes = [10, 20, 50],
  unit = '条',
  disabled = false,
  onPageChange,
  onPageSizeChange,
}: {
  total: number
  page: number
  pageSize: number
  pageSizes?: number[]
  unit?: string
  disabled?: boolean
  onPageChange: (next: number) => void
  onPageSizeChange: (size: number) => void
}) {
  const t = useT()
  const totalPages = Math.max(1, Math.ceil(total / pageSize))
  const current = Math.min(Math.max(1, page), totalPages)
  const unitLabel = t(unit)
  return (
    <footer className="app-pagination" aria-label={t('分页导航')}>
      <div className="app-pagination-info">
        <span>
          {t('共 {total} {unit} · 第 {current} / {totalPages} 页', {
            total: total.toLocaleString(),
            unit: unitLabel,
            current,
            totalPages,
          })}
        </span>
        <Select
          label={t('每页显示数量')}
          value={String(pageSize)}
          disabled={disabled}
          onChange={(v) => onPageSizeChange(Number(v))}
        >
          {pageSizes.map((size) => (
            <option key={size} value={String(size)}>
              {t('{size} {unit} / 页', { size, unit: unitLabel })}
            </option>
          ))}
        </Select>
      </div>
      {totalPages > 1 && (
        <div className="app-pagination-controls">
          <button
            type="button"
            className="icon-btn"
            aria-label={t('首页')}
            title={t('首页')}
            disabled={current <= 1 || disabled}
            onClick={() => onPageChange(1)}
          >
            <ChevronsLeft />
          </button>
          <button
            type="button"
            disabled={current <= 1 || disabled}
            onClick={() => onPageChange(current - 1)}
          >
            <ChevronLeft />
            {t('上一页')}
          </button>
          <div className="app-pagination-numbers">
            {buildPageNumbers(current, totalPages).map((item, idx) =>
              item === '...' ? (
                <span key={'dots-' + idx} className="page-ellipsis">
                  …
                </span>
              ) : (
                <button
                  key={item}
                  type="button"
                  className="page-num-btn"
                  aria-current={item === current ? 'page' : undefined}
                  disabled={disabled}
                  onClick={() => onPageChange(item)}
                >
                  {item}
                </button>
              ),
            )}
          </div>
          <button
            type="button"
            disabled={current >= totalPages || disabled}
            onClick={() => onPageChange(current + 1)}
          >
            {t('下一页')}
            <ChevronRight />
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label={t('末页')}
            title={t('末页')}
            disabled={current >= totalPages || disabled}
            onClick={() => onPageChange(totalPages)}
          >
            <ChevronsRight />
          </button>
        </div>
      )}
    </footer>
  )
}
export function useTask() {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const pending = useRef(false)
  async function run(task: () => Promise<unknown>) {
    if (pending.current) return
    pending.current = true
    setError('')
    setBusy(true)
    try {
      await task()
    } catch (err) {
      setError(errorText(err))
    } finally {
      pending.current = false
      setBusy(false)
    }
  }
  return { busy, error, run, setError }
}
