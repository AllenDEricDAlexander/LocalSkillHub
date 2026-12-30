import { useEffect, useMemo, useState } from 'react'
import {
  ArrowDownToLine,
  ArrowUpDown,
  ArrowUpFromLine,
  FileText,
  FolderInput,
  GripVertical,
  LoaderCircle,
  RefreshCw,
  Save,
  Trash2,
} from 'lucide-react'
import {
  errorText,
  hiddenToolsSet,
  hub,
  moveArrayItem,
  orderedTools,
  toolNames,
  visibleTools,
  type PromptToolItem,
  type PromptToolState,
  type PromptsStatus,
  type Tool,
} from '../platform/api'
import { useHub } from '../app/state'
import { ToolOrderModal } from '../components/OrderModals'
import { Alert, CopyPath, Loading, Modal, Select } from '../components/ui'

const stateLabels: Record<PromptToolState, string> = {
  synced: '已同步',
  outdated: '有差异',
  hub_only: '待写入',
  disk_only: '本机已有',
  unbound: '待绑定目录',
  empty: '未配置',
  conflict: '异常',
}

function stateDot(state: PromptToolState) {
  switch (state) {
    case 'synced':
      return 'ok'
    case 'outdated':
    case 'hub_only':
      return 'info'
    case 'disk_only':
    case 'unbound':
      return 'warn'
    case 'conflict':
      return 'error'
    default:
      return 'neutral'
  }
}

function parentDir(filePath: string) {
  if (filePath.startsWith('<')) return undefined
  const idx = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'))
  return idx > 0 ? filePath.slice(0, idx) : undefined
}

export function PromptsPage() {
  const { data, notify, refresh: refreshWorkspace } = useHub()
  const hiddenSet = useMemo(() => hiddenToolsSet(data.order), [data.order])
  const allOrderedTools = useMemo(() => orderedTools(data.order), [data.order])
  const [targetId, setTargetId] = useState('global')
  const [status, setStatus] = useState<PromptsStatus>()
  const [activeTool, setActiveTool] = useState<Tool>(() => visibleTools(data.order)[0] ?? 'claude')
  const [toolOrderOpen, setToolOrderOpen] = useState(false)
  const [dragToolIdx, setDragToolIdx] = useState<number | null>(null)
  const [overToolIdx, setOverToolIdx] = useState<number | null>(null)
  const [drafts, setDrafts] = useState<Partial<Record<Tool, string>>>({})
  const [busy, setBusy] = useState(true)
  const [acting, setActing] = useState(false)
  const [error, setError] = useState('')
  const [removeModal, setRemoveModal] = useState<{ open: boolean; removeDisk: boolean }>({
    open: false,
    removeDisk: false,
  })

  async function load(tid = targetId) {
    setBusy(true)
    setError('')
    try {
      const next = await hub<PromptsStatus>('prompts_status', { target_id: tid })
      setStatus(next)
      setDrafts({})
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    void load(targetId)
  }, [targetId])

  const visiblePromptTools = useMemo(() => {
    if (!status) return []
    const filtered = status.tools.filter((t) => !hiddenSet.has(t.tool))
    return filtered.length ? filtered : status.tools
  }, [status, hiddenSet])

  const current: PromptToolItem | undefined = useMemo(
    () =>
      visiblePromptTools.find((t) => t.tool === activeTool) ??
      visiblePromptTools[0] ??
      status?.tools[0],
    [visiblePromptTools, status, activeTool],
  )

  const baseContent = current
    ? current.hub_exists
      ? current.hub_content
      : current.disk_content
    : ''
  const editorValue = current && drafts[current.tool] !== undefined ? drafts[current.tool]! : baseContent
  const isDirty = current
    ? drafts[current.tool] !== undefined && drafts[current.tool] !== baseContent
    : false

  async function saveCurrent(syncToDisk: boolean) {
    if (!current || !status) return
    setActing(true)
    setError('')
    try {
      const next = await hub<PromptsStatus>('prompt_save', {
        target_id: status.target_id,
        tool: current.tool,
        content: editorValue,
        sync_to_disk: syncToDisk,
      })
      setStatus(next)
      setDrafts((prev) => {
        const copy = { ...prev }
        delete copy[current.tool]
        return copy
      })
      notify(
        syncToDisk && status.bound
          ? `已保存并同步 ${current.name} 默认提示词`
          : `已保存 ${current.name} 提示词到资源库`,
      )
      void refreshWorkspace()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setActing(false)
    }
  }

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        if (document.querySelector('dialog[open]')) return
        e.preventDefault()
        if (!busy && !acting && current) {
          void saveCurrent(Boolean(status?.bound))
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  })

  async function importAllDisk() {
    if (!status) return
    setActing(true)
    setError('')
    try {
      const next = await hub<PromptsStatus>('prompt_import', {
        target_id: status.target_id,
        overwrite: false,
      })
      setStatus(next)
      setDrafts({})
      notify(`已从本机导入 ${next.imported ?? 0} 个工具的默认提示词`)
      void refreshWorkspace()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setActing(false)
    }
  }

  async function syncAllToDisk() {
    if (!status) return
    setActing(true)
    setError('')
    try {
      const next = await hub<PromptsStatus>('prompt_sync', {
        target_id: status.target_id,
      })
      setStatus(next)
      notify(`已向本机同步 ${next.synced ?? 0} 个工具的默认提示词`)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setActing(false)
    }
  }

  async function importSingleFromDisk() {
    if (!current || !status) return
    setActing(true)
    setError('')
    try {
      const next = await hub<PromptsStatus>('prompt_import', {
        target_id: status.target_id,
        tool: current.tool,
        overwrite: true,
      })
      setStatus(next)
      setDrafts((prev) => {
        const copy = { ...prev }
        delete copy[current.tool]
        return copy
      })
      notify(`已从本机导入 ${current.name} 的 ${current.file_name}`)
      void refreshWorkspace()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setActing(false)
    }
  }

  async function confirmRemove() {
    if (!current || !status) return
    setActing(true)
    setError('')
    try {
      const next = await hub<PromptsStatus>('prompt_remove', {
        target_id: status.target_id,
        tool: current.tool,
        remove_disk: removeModal.removeDisk,
      })
      setStatus(next)
      setDrafts((prev) => {
        const copy = { ...prev }
        delete copy[current.tool]
        return copy
      })
      setRemoveModal({ open: false, removeDisk: false })
      notify(`已移除 ${current.name} 的托管提示词`)
      void refreshWorkspace()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setActing(false)
    }
  }

  const disabledAll = busy || acting
  const lineCount = editorValue ? editorValue.split('\n').length : 0

  return (
    <div className="eco-workbench">
      <header className="mgmt-topbar">
        <div className="mgmt-topbar-left">
          <h1>默认提示词</h1>
          {status && (
            <div className="mgmt-topbar-metrics" aria-label="默认提示词概览">
              <span>
                已托管{' '}
                <strong>
                  {visiblePromptTools.filter((t) => t.hub_exists).length}/{visiblePromptTools.length}
                </strong>
              </span>
              <i aria-hidden="true" />
              <span>
                已同步 <strong>{status.synced_count}</strong>
              </span>
              {status.outdated_count > 0 && (
                <>
                  <i aria-hidden="true" />
                  <span className="metric-active">
                    待写入 <strong>{status.outdated_count}</strong>
                  </span>
                </>
              )}
              {status.disk_only_count > 0 && (
                <>
                  <i aria-hidden="true" />
                  <span>
                    本机可导入 <strong>{status.disk_only_count}</strong>
                  </span>
                </>
              )}
            </div>
          )}
        </div>

        <div className="mgmt-topbar-right">
          {status && (
            <div className="eco-scope-select">
              <Select
                label="提示词作用域"
                value={targetId}
                disabled={disabledAll}
                onChange={(next) => setTargetId(next)}
              >
                {status.targets.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.id === 'global'
                      ? '全局默认提示词'
                      : `项目 · ${t.name}${t.bound ? '' : ' (未绑定)'}`}
                  </option>
                ))}
              </Select>
            </div>
          )}

          {status && status.disk_only_count > 0 && (
            <button
              type="button"
              className="mgmt-compact-btn"
              disabled={disabledAll}
              onClick={() => void importAllDisk()}
            >
              <FolderInput size={14} />
              <span>导入本机现有 ({status.disk_only_count})</span>
            </button>
          )}

          {status && status.bound && status.outdated_count > 0 && (
            <button
              type="button"
              className="primary mgmt-compact-btn"
              disabled={disabledAll}
              onClick={() => void syncAllToDisk()}
            >
              <ArrowUpFromLine size={14} />
              <span>全部写入本机 ({status.outdated_count})</span>
            </button>
          )}

          <button
            type="button"
            className="mgmt-compact-btn"
            disabled={disabledAll}
            onClick={() => void load(targetId)}
          >
            {busy ? <LoaderCircle size={14} className="spin" /> : <RefreshCw size={14} />}
            <span>刷新</span>
          </button>
        </div>
      </header>

      {!status && busy ? (
        <div className="eco-main">
          <Loading />
        </div>
      ) : !status ? (
        <div className="eco-main">
          <Alert>{error || '无法读取默认提示词状态'}</Alert>
        </div>
      ) : (
        <div className="eco-body">
          <aside className="eco-rail" aria-label="15 工具默认提示词列表">
            <div className="eco-rail-group" role="group" aria-label="按工具独立编辑">
              <div className="eco-rail-heading">
                <span>各工具提示词 ({visiblePromptTools.length})</span>
                <button
                  type="button"
                  className="link"
                  style={{ fontSize: 11.5, minHeight: 0, padding: 0 }}
                  onClick={() => setToolOrderOpen(true)}
                  title="管理全局工具排序与显示/隐藏"
                >
                  <ArrowUpDown size={11.5} />{' '}
                  {hiddenSet.size > 0 ? `管理 (已藏 ${hiddenSet.size})` : '排序/隐藏'}
                </button>
              </div>
              {visiblePromptTools.map((item, idx) => {
                const dirty =
                  drafts[item.tool] !== undefined &&
                  drafts[item.tool] !== (item.hub_exists ? item.hub_content : item.disk_content)
                return (
                  <button
                    key={item.tool}
                    type="button"
                    draggable={!disabledAll}
                    onDragStart={() => setDragToolIdx(idx)}
                    onDragOver={(e) => {
                      e.preventDefault()
                      if (overToolIdx !== idx) setOverToolIdx(idx)
                    }}
                    onDragEnd={() => {
                      setDragToolIdx(null)
                      setOverToolIdx(null)
                    }}
                    onDrop={(e) => {
                      e.preventDefault()
                      if (dragToolIdx !== null && dragToolIdx !== idx) {
                        const reorderedVisible = moveArrayItem(
                          visiblePromptTools.map((t) => t.tool),
                          dragToolIdx,
                          idx,
                        )
                        const hiddenRest = allOrderedTools.filter(
                          (t) => !reorderedVisible.includes(t),
                        )
                        const nextTools = [...reorderedVisible, ...hiddenRest]
                        void (async () => {
                          await hub('order_save', { tools: nextTools })
                          await refreshWorkspace()
                          await load(targetId)
                          notify('已更新全局工具顺序')
                        })()
                      }
                      setDragToolIdx(null)
                      setOverToolIdx(null)
                    }}
                    className={
                      'eco-rail-btn' +
                      (dragToolIdx === idx ? ' is-dragging' : '') +
                      (overToolIdx === idx && dragToolIdx !== idx ? ' is-drag-over' : '')
                    }
                    aria-pressed={current?.tool === item.tool}
                    title="点击编辑提示词，或上下拖拽调整全局工具顺序"
                    onClick={() => setActiveTool(item.tool)}
                  >
                    <span className="eco-rail-title">
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                        <GripVertical size={11.5} style={{ opacity: 0.4, flexShrink: 0 }} />
                        {item.name}
                      </span>
                      <code>{item.file_name}</code>
                    </span>
                    <small className="eco-rail-meta">
                      <i
                        className={`status-dot ${dirty ? 'info' : stateDot(item.state)}`}
                        aria-hidden="true"
                      />
                      {dirty ? '未保存' : stateLabels[item.state]}
                    </small>
                  </button>
                )
              })}
            </div>
          </aside>

          <div className="eco-main">
            <div className="eco-sections">
              {error && <Alert>{error}</Alert>}

              {!status.bound && (
                <div className="eco-banner-warn" role="status">
                  <span>
                    当前项目尚未在本机绑定目录：你仍可在资源库中独立编辑各工具的项目提示词，绑定项目路径后即可一键写入本机。
                  </span>
                </div>
              )}

              {current && (
                <section className="swiss-section" aria-label={`${current.name} 默认提示词编辑`}>
                  <div className="swiss-section-head">
                    <div className="hooks-head-title">
                      <h2>
                        {current.name} · <code>{current.file_name}</code>
                      </h2>
                      <span className="hooks-state-badge">
                        <i
                          className={`status-dot ${isDirty ? 'info' : stateDot(current.state)}`}
                          aria-hidden="true"
                        />
                        {isDirty ? '编辑中未保存' : stateLabels[current.state]}
                      </span>
                    </div>

                    <div className="hooks-head-actions">
                      {current.disk_exists && (
                        <button
                          type="button"
                          className="mgmt-compact-btn"
                          disabled={disabledAll}
                          title="将本机当前提示词文件内容导入到资源库"
                          onClick={() => void importSingleFromDisk()}
                        >
                          <ArrowDownToLine size={14} />
                          <span>从本机导入纳管</span>
                        </button>
                      )}

                      {current.hub_exists && (
                        <button
                          type="button"
                          className="mgmt-compact-btn hooks-danger-btn"
                          disabled={disabledAll}
                          onClick={() => setRemoveModal({ open: true, removeDisk: false })}
                        >
                          <Trash2 size={14} />
                          <span>移除托管</span>
                        </button>
                      )}

                      <button
                        type="button"
                        className="mgmt-compact-btn"
                        disabled={disabledAll}
                        onClick={() => void saveCurrent(false)}
                      >
                        <FileText size={14} />
                        <span>仅存资源库</span>
                      </button>

                      {status.bound && (
                        <button
                          type="button"
                          className="primary mgmt-compact-btn"
                          disabled={disabledAll}
                          onClick={() => void saveCurrent(true)}
                        >
                          {acting ? <LoaderCircle size={14} className="spin" /> : <Save size={14} />}
                          <span>保存并同步到本机</span>
                        </button>
                      )}
                    </div>
                  </div>

                  <p className="hooks-note">{current.note}</p>

                  {current.shared_with.length > 0 && (
                    <div className="eco-banner-info">
                      <span>
                        提示：在当前项目目录下，<code>{current.file_name}</code> 与{' '}
                        {current.shared_with.map((t) => toolNames[t]).join('、')} 指向同一项目文件；全局默认提示词则各工具完全独立。
                      </span>
                    </div>
                  )}

                  <dl className="swiss-kv-list">
                    <div className="swiss-kv-row">
                      <dt>本机目标文件</dt>
                      <dd>
                        <CopyPath
                          text={current.target_path}
                          directory={parentDir(current.target_path)}
                        />
                      </dd>
                    </div>
                    <div className="swiss-kv-row">
                      <dt>资源库持久化路径</dt>
                      <dd>
                        <code>{current.hub_path}</code>
                        <small className="swiss-device-note">
                          随 Git 同步或通过 ZIP 迁移包跨设备导入导出；覆盖本机旧文件前自动备份至 .local/prompt-backups/。
                        </small>
                      </dd>
                    </div>
                  </dl>

                  {current.state === 'outdated' && current.disk_exists && (
                    <details className="issues">
                      <summary>
                        本机文件与资源库版本不一致（点击查看本机当前 {current.file_name} 内容）
                      </summary>
                      <pre className="hooks-code">
                        <code>{current.disk_content || '(空文件)'}</code>
                      </pre>
                    </details>
                  )}

                  <div className="eco-editor-wrap">
                    <div className="eco-editor-toolbar">
                      <small>
                        独立编辑 {current.name} 的 Markdown 默认提示词（支持快捷键 ⌘S / Ctrl+S 保存）
                      </small>
                      <small className="tabular">
                        {lineCount} 行 · {editorValue.length} 字符
                      </small>
                    </div>
                    <textarea
                      className="eco-textarea"
                      spellCheck={false}
                      disabled={disabledAll}
                      placeholder={`在此输入 ${current.name} 的默认系统提示词（例如代码规范、语言偏好、安全约束与常用工具约定）...`}
                      value={editorValue}
                      onChange={(e) =>
                        setDrafts((prev) => ({
                          ...prev,
                          [current.tool]: e.target.value,
                        }))
                      }
                    />
                  </div>
                </section>
              )}
            </div>
          </div>
        </div>
      )}

      {removeModal.open && current && (
        <Modal
          title={`移除 ${current.name} 的托管提示词`}
          close={() => setRemoveModal({ open: false, removeDisk: false })}
          locked={acting}
        >
          <div className="modal-body">
            <p>
              确定从资源库移除 <strong>{current.name}</strong> 的托管提示词（
              <code>{current.hub_path}</code>）吗？
            </p>
            {status?.bound && current.disk_exists && (
              <label>
                <input
                  type="checkbox"
                  checked={removeModal.removeDisk}
                  onChange={(e) =>
                    setRemoveModal((prev) => ({ ...prev, removeDisk: e.target.checked }))
                  }
                />
                同时清理本机目标文件（清理前将自动备份到 .local/prompt-backups/）
              </label>
            )}
          </div>
          <footer className="actions">
            <button
              type="button"
              disabled={acting}
              onClick={() => setRemoveModal({ open: false, removeDisk: false })}
            >
              取消
            </button>
            <button
              type="button"
              className="danger"
              disabled={acting}
              onClick={() => void confirmRemove()}
            >
              确认移除
            </button>
          </footer>
        </Modal>
      )}
      {toolOrderOpen && (
        <ToolOrderModal
          close={() => setToolOrderOpen(false)}
          onSaved={() => load(targetId)}
        />
      )}
    </div>
  )
}
