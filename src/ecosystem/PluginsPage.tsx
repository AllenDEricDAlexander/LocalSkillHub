import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ArrowUpToLine,
  Blocks,
  FolderOpen,
  FolderSearch,
  GripVertical,
  Link2,
  LoaderCircle,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
} from 'lucide-react'
import {
  errorText,
  hiddenToolsSet,
  hub,
  moveArrayItem,
  orderedTools,
  pickPath,
  showFolder,
  toolNames,
  visibleTools,
  type GlobalOrder,
  type PluginCandidate,
  type PluginFormat,
  type PluginItem,
  type PluginsStatus,
  type Tool,
} from '../platform/api'
import { useHub } from '../app/state'
import { useT } from '../i18n'
import { ToolOrderModal } from '../components/OrderModals'
import { Alert, CopyPath, DialogButtons, Empty, Loading, Modal, SearchBox, Select } from '../components/ui'

const formatLabels: Record<PluginFormat, string> = {
  agy: 'Antigravity Plugin',
  claude: 'Claude Plugin',
  codex: 'Codex Plugin',
  gemini: 'Gemini Extension',
  opencode: 'OpenCode JS',
  openclaw: 'OpenClaw Extension',
  hermes: 'Hermes Plugin',
  pi: 'Pi / omp TS',
  generic: '通用插件包',
}

function toolStateMeta(state: string) {
  switch (state) {
    case 'synced':
      return { label: '已链接', dot: 'ok' }
    case 'pending':
      return { label: '待同步', dot: 'info' }
    case 'adopt':
      return { label: '待接管', dot: 'warn' }
    case 'unbound':
      return { label: '待绑定', dot: 'warn' }
    default:
      return { label: '未分配', dot: 'neutral' }
  }
}

export function PluginsPage() {
  const t = useT()
  const { data, notify, refresh: refreshWorkspace } = useHub()
  const toolOrder = useMemo(() => visibleTools(data.order), [data.order])
  const hiddenSet = useMemo(() => hiddenToolsSet(data.order), [data.order])
  const [targetId, setTargetId] = useState('global')
  const [status, setStatus] = useState<PluginsStatus>()
  const [view, setView] = useState<'catalog' | Tool>('catalog')
  useEffect(() => {
    if (view !== 'catalog' && hiddenSet.has(view)) {
      setView('catalog')
    }
  }, [view, hiddenSet])
  const [query, setQuery] = useState('')
  const [allowAdopt, setAllowAdopt] = useState(false)
  const [busy, setBusy] = useState(true)
  const [acting, setActing] = useState(false)
  const [error, setError] = useState('')
  const [createOpen, setCreateOpen] = useState(false)
  const [scanOpen, setScanOpen] = useState(false)
  const [toolOrderOpen, setToolOrderOpen] = useState(false)
  const [removing, setRemoving] = useState<PluginItem>()
  const [dragIdx, setDragIdx] = useState<number | null>(null)
  const [overIdx, setOverIdx] = useState<number | null>(null)

  async function load(tid = targetId) {
    setBusy(true)
    setError('')
    try {
      const next = await hub<PluginsStatus>('plugins_status', { target_id: tid })
      setStatus(next)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    void load(targetId)
  }, [targetId])

  const filteredPlugins = useMemo(() => {
    if (!status) return []
    const q = query.trim().toLowerCase()
    if (!q) return status.plugins
    return status.plugins.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.slug.toLowerCase().includes(q) ||
        p.description.toLowerCase().includes(q) ||
        p.format.toLowerCase().includes(q),
    )
  }, [status, query])

  async function toggleToolPlugin(tool: Tool, slug: string) {
    if (!status) return
    const cur = status.assignments[tool] ?? []
    const nextSlugs = cur.includes(slug) ? cur.filter((s) => s !== slug) : [...cur, slug]
    setActing(true)
    setError('')
    try {
      const next = await hub<PluginsStatus>('plugin_assign', {
        target_id: status.target_id,
        tool,
        slugs: nextSlugs,
      })
      setStatus(next)
      void refreshWorkspace()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setActing(false)
    }
  }

  async function syncPlugins(tool?: Tool) {
    if (!status) return
    setActing(true)
    setError('')
    try {
      const next = await hub<PluginsStatus>('plugin_sync', {
        target_id: status.target_id,
        tool: tool ?? null,
        allow_adopt: allowAdopt,
      })
      setStatus(next)
      if (next.sync_errors?.length) {
        setError(next.sync_errors.join('；'))
      } else {
        notify(
          tool
            ? t('已同步 {tool} 的 Plugin 软链接（变更 {count} 处）', {
                tool: toolNames[tool],
                count: next.applied ?? 0,
              })
            : t('已同步全部工具的 Plugin 软链接（变更 {count} 处）', {
                count: next.applied ?? 0,
              }),
        )
      }
    } catch (err) {
      setError(errorText(err))
    } finally {
      setActing(false)
    }
  }

  async function confirmRemove() {
    if (!removing) return
    setActing(true)
    setError('')
    try {
      await hub('plugin_remove', { slug: removing.slug })
      setRemoving(undefined)
      await load(targetId)
      notify(t('已移除 Plugin {name}', { name: removing.name }))
      void refreshWorkspace()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setActing(false)
    }
  }

  async function reorderPlugins(fromIdx: number, toIdx: number) {
    if (!status) return
    const slugs = status.plugins.map((p) => p.slug)
    const nextSlugs = moveArrayItem(slugs, fromIdx, toIdx)
    setActing(true)
    setError('')
    try {
      await hub('order_save', { plugins: nextSlugs })
      await refreshWorkspace()
      await load(targetId)
      notify(t('已更新全局 Plugin 排序'))
    } catch (err) {
      setError(errorText(err))
    } finally {
      setActing(false)
    }
  }

  async function resetPluginsOrder() {
    setActing(true)
    setError('')
    try {
      await hub('order_save', { reset: 'plugins' })
      await refreshWorkspace()
      await load(targetId)
      notify(t('已恢复默认 Plugin 顺序'))
    } catch (err) {
      setError(errorText(err))
    } finally {
      setActing(false)
    }
  }

  const disabledAll = busy || acting
  const activeToolRow = view !== 'catalog' ? status?.tools.find((item) => item.tool === view) : undefined
  const activePlanRows = useMemo(
    () => (view !== 'catalog' ? (status?.plan ?? []).filter((r) => r.tool === view) : []),
    [status, view],
  )
  const hasAnyAdopt = useMemo(
    () => (status?.plan ?? []).some((r) => r.action === 'adopt'),
    [status],
  )

  return (
    <div className="eco-workbench">
      <header className="mgmt-topbar">
        <div className="mgmt-topbar-left">
          <h1>{t('Plugin 管理')}</h1>
          {status && (
            <div className="mgmt-topbar-metrics" aria-label={t('Plugin 管理概览')}>
              <span>
                {t('托管插件')} <strong>{status.plugins.length}</strong>
              </span>
              <i aria-hidden="true" />
              <span className={status.pending_count > 0 ? 'metric-active' : undefined}>
                {t('待同步软链')} <strong>{status.pending_count}</strong>
              </span>
            </div>
          )}
        </div>

        <div className="mgmt-topbar-right">
          {status && (
            <div className="eco-scope-select">
              <Select
                label={t('Plugin 作用域')}
                value={targetId}
                disabled={disabledAll}
                onChange={(next) => setTargetId(next)}
              >
                {status.targets.map((target) => (
                  <option key={target.id} value={target.id}>
                    {target.id === 'global'
                      ? t('全局 Plugin / 扩展')
                      : target.bound
                        ? t('项目 · {name}', { name: target.name })
                        : t('项目 · {name} (未绑定)', { name: target.name })}
                  </option>
                ))}
              </Select>
            </div>
          )}

          <button
            type="button"
            className="mgmt-compact-btn"
            disabled={disabledAll}
            onClick={() => setScanOpen(true)}
          >
            <FolderSearch size={14} />
            <span>{t('扫描导入插件')}</span>
          </button>

          <button
            type="button"
            className="mgmt-compact-btn"
            disabled={disabledAll}
            onClick={() => setCreateOpen(true)}
          >
            <Plus size={14} />
            <span>{t('新建插件')}</span>
          </button>

          {status && status.bound && (
            <button
              type="button"
              className="primary mgmt-compact-btn"
              disabled={disabledAll || status.pending_count === 0}
              onClick={() => void syncPlugins()}
            >
              {acting ? <LoaderCircle size={14} className="spin" /> : <Link2 size={14} />}
              <span>
                {t('同步全部软链')}{status.pending_count > 0 ? ` (${status.pending_count})` : ''}
              </span>
            </button>
          )}

          <button
            type="button"
            className="mgmt-compact-btn"
            disabled={disabledAll}
            onClick={() => void load(targetId)}
          >
            {busy ? <LoaderCircle size={14} className="spin" /> : <RefreshCw size={14} />}
            <span>{t('刷新')}</span>
          </button>
        </div>
      </header>

      {!status && busy ? (
        <div className="eco-main">
          <Loading />
        </div>
      ) : !status ? (
        <div className="eco-main">
          <Alert>{error || t('无法读取 Plugin 状态')}</Alert>
        </div>
      ) : (
        <div className="eco-body">
          <aside className="eco-rail" aria-label={t('Plugin 库与各工具目录')}>
            <div className="eco-rail-group" role="group" aria-label={t('Plugin 资源库')}>
              <div className="eco-rail-heading">
                <span>{t('Plugin 资源库')}</span>
              </div>
              <button
                type="button"
                className="eco-rail-btn"
                aria-pressed={view === 'catalog'}
                onClick={() => setView('catalog')}
              >
                <span className="eco-rail-title">
                  <span>{t('全部托管 Plugin')}</span>
                </span>
                <small className="eco-rail-meta">{t('{count} 项', { count: status.plugins.length })}</small>
              </button>
            </div>

            <div className="eco-rail-group" role="group" aria-label={t('15 工具插件目录')}>
              <div className="eco-rail-heading">
                <span>{t('按工具分发 ({count})', { count: status.tools.filter((r) => !hiddenSet.has(r.tool)).length })}</span>
                <button
                  type="button"
                  className="link"
                  style={{ fontSize: 11.5, minHeight: 0, padding: 0 }}
                  onClick={() => setToolOrderOpen(true)}
                  title={t('管理全局工具排序与显示/隐藏')}
                >
                  <ArrowUpDown size={11.5} />{' '}
                  {hiddenSet.size > 0 ? t('管理 (已藏 {count})', { count: hiddenSet.size }) : t('排序/隐藏')}
                </button>
              </div>
              {status.tools
                .filter((row) => !hiddenSet.has(row.tool))
                .map((row) => {
                const meta = toolStateMeta(row.state)
                return (
                  <button
                    key={row.tool}
                    type="button"
                    className="eco-rail-btn"
                    aria-pressed={view === row.tool}
                    onClick={() => setView(row.tool)}
                  >
                    <span className="eco-rail-title">
                      <span>{row.name}</span>
                      {row.assigned.length > 0 && <code>{t('已分配 {count} 项', { count: row.assigned.length })}</code>}
                    </span>
                    <small className="eco-rail-meta">
                      <i className={`status-dot ${meta.dot}`} aria-hidden="true" />
                      {t(meta.label)}
                    </small>
                  </button>
                )
              })}
            </div>
          </aside>

          <div className="eco-main">
            <div className="eco-sections">
              {error && <Alert>{error}</Alert>}

              {hasAnyAdopt && (
                <div className="eco-banner-warn">
                  <span>
                    {t('检测到部分目标工具目录已存在同名本地插件原件：勾选右侧选项后执行同步，将先自动备份原目录到')}{' '}
                    <code>.local/plugin-backups/</code> {t('再替换为受管软链接。')}
                  </span>
                  <label>
                    <input
                      type="checkbox"
                      checked={allowAdopt}
                      onChange={(e) => setAllowAdopt(e.target.checked)}
                    />
                    {t('自动备份并接管同名插件')}
                  </label>
                </div>
              )}

              {view === 'catalog' ? (
                <section className="swiss-section" aria-label={t('全部托管 Plugin')}>
                  <div className="swiss-section-head">
                    <div>
                      <h2>{t('全部托管 Plugin ({count})', { count: status.plugins.length })}</h2>
                      <small>
                        {t('支持直接拖拽或置顶排序（全站及各工具分配列表同步生效）；通过符号链接分发到各工具的')}{' '}
                        <code>plugins/</code> {t('或')} <code>extensions/</code> {t('目录。')}
                      </small>
                    </div>
                    <div className="buttons">
                      {(data.order?.plugins?.length ?? 0) > 0 && (
                        <button
                          type="button"
                          className="mgmt-compact-btn"
                          disabled={disabledAll}
                          onClick={() => void resetPluginsOrder()}
                          title={t('恢复默认按字母顺序排列')}
                        >
                          <RotateCcw size={13} />
                          <span>{t('默认排序')}</span>
                        </button>
                      )}
                      {status.plugins.length > 0 && (
                        <div style={{ minWidth: 210 }}>
                          <SearchBox
                            value={query}
                            set={setQuery}
                            placeholder={t('搜索插件名称或描述')}
                          />
                        </div>
                      )}
                    </div>
                  </div>

                  {status.plugins.length === 0 ? (
                    <Empty
                      icon={<Blocks />}
                      title={t('尚未托管任何 Plugin 或扩展')}
                      description={t('可自动扫描本机 Antigravity、Claude Code、Gemini CLI、OpenCode、OpenClaw、Hermes、Pi/omp 等工具中已安装的本地插件目录，或按模板新建。')}
                    >
                      <div className="buttons">
                        <button
                          type="button"
                          className="primary"
                          onClick={() => setScanOpen(true)}
                        >
                          <FolderSearch size={14} />
                          {t('扫描本机插件')}
                        </button>
                        <button type="button" onClick={() => setCreateOpen(true)}>
                          <Plus size={14} />
                          {t('新建插件模板')}
                        </button>
                      </div>
                    </Empty>
                  ) : (
                    <div className="eco-grid">
                      {filteredPlugins.map((plg, idx) => {
                        const canDrag = !query.trim() && !disabledAll && filteredPlugins.length > 1
                        const fullIdx = status.plugins.findIndex((x) => x.slug === plg.slug)
                        return (
                        <article
                          key={plg.slug}
                          draggable={canDrag}
                          onDragStart={canDrag ? () => setDragIdx(idx) : undefined}
                          onDragOver={
                            canDrag
                              ? (e) => {
                                  e.preventDefault()
                                  if (overIdx !== idx) setOverIdx(idx)
                                }
                              : undefined
                          }
                          onDragEnd={
                            canDrag
                              ? () => {
                                  setDragIdx(null)
                                  setOverIdx(null)
                                }
                              : undefined
                          }
                          onDrop={
                            canDrag
                              ? (e) => {
                                  e.preventDefault()
                                  if (dragIdx !== null && dragIdx !== idx) {
                                    void reorderPlugins(dragIdx, idx)
                                  }
                                  setDragIdx(null)
                                  setOverIdx(null)
                                }
                              : undefined
                          }
                          className={
                            'eco-card' +
                            (dragIdx === idx ? ' is-dragging' : '') +
                            (overIdx === idx && dragIdx !== idx ? ' is-drag-over' : '')
                          }
                        >
                          <div className="eco-card-head">
                            <div className="eco-card-title">
                              {canDrag && (
                                <span
                                  className="sortable-grip"
                                  title={t('拖拽调整全局 Plugin 顺序')}
                                  aria-hidden="true"
                                >
                                  <GripVertical size={14} />
                                </span>
                              )}
                              <strong>{plg.name}</strong>
                              <span className="chip blue">
                                {t(formatLabels[plg.format] ?? plg.format)}
                              </span>
                              <span className="chip">
                                {plg.payload_kind === 'dir'
                                  ? t('{count} 个文件', { count: plg.files })
                                  : t('单文件扩展')}
                              </span>
                              <code>plugin/{plg.slug}</code>
                            </div>

                            <div className="buttons">
                              {status.plugins.length > 1 && (
                                <>
                                  <button
                                    type="button"
                                    className="icon-btn small"
                                    title={t('置顶')}
                                    disabled={disabledAll || fullIdx <= 0}
                                    onClick={() => void reorderPlugins(fullIdx, 0)}
                                  >
                                    <ArrowUpToLine size={13} />
                                  </button>
                                  <button
                                    type="button"
                                    className="icon-btn small"
                                    title={t('上移')}
                                    disabled={disabledAll || fullIdx <= 0}
                                    onClick={() => void reorderPlugins(fullIdx, fullIdx - 1)}
                                  >
                                    <ArrowUp size={13} />
                                  </button>
                                  <button
                                    type="button"
                                    className="icon-btn small"
                                    title={t('下移')}
                                    disabled={
                                      disabledAll ||
                                      fullIdx < 0 ||
                                      fullIdx >= status.plugins.length - 1
                                    }
                                    onClick={() => void reorderPlugins(fullIdx, fullIdx + 1)}
                                  >
                                    <ArrowDown size={13} />
                                  </button>
                                </>
                              )}
                              {plg.payload_kind === 'dir' && (
                                <button
                                  type="button"
                                  className="mgmt-compact-btn"
                                  title={t('在文件管理器中打开资源库内的插件目录')}
                                  onClick={() => void showFolder(plg.source)}
                                >
                                  <FolderOpen size={13} />
                                  <span>{t('打开目录')}</span>
                                </button>
                              )}
                              <button
                                type="button"
                                className="mgmt-compact-btn hooks-danger-btn"
                                disabled={disabledAll}
                                onClick={() => setRemoving(plg)}
                              >
                                <Trash2 size={13} />
                              </button>
                            </div>
                          </div>

                          {plg.description && <p className="eco-card-desc">{plg.description}</p>}

                          {plg.tree.length > 0 && (
                            <details>
                              <summary>{t('包含文件清单 ({count})', { count: plg.tree.length })}</summary>
                              <div className="eco-command-preview">
                                {plg.tree.slice(0, 30).join('\n')}
                                {plg.tree.length > 30
                                  ? '\n' + t('... 共 {count} 个文件', { count: plg.tree.length })
                                  : ''}
                              </div>
                            </details>
                          )}

                          <div>
                            <small style={{ display: 'block', marginBottom: 6 }}>
                              {t('分配到工具（{scope}）：', {
                                scope: status.target_id === 'global' ? t('全局') : status.target_name,
                              })}
                            </small>
                            <div className="eco-tool-pills">
                              {toolOrder.map((tool) => {
                                const active = (status.assignments[tool] ?? []).includes(plg.slug)
                                return (
                                  <button
                                    key={tool}
                                    type="button"
                                    disabled={disabledAll}
                                    className={'eco-tool-pill ' + (active ? 'active' : '')}
                                    onClick={() => void toggleToolPlugin(tool, plg.slug)}
                                  >
                                    {toolNames[tool]}
                                  </button>
                                )
                              })}
                            </div>
                          </div>
                        </article>
                      )})}
                    </div>
                  )}
                </section>
              ) : (
                activeToolRow && (
                  <section
                    className="swiss-section"
                    aria-label={t('{name} Plugin 分配', { name: activeToolRow.name })}
                  >
                    <div className="swiss-section-head">
                      <div className="hooks-head-title">
                        <h2>{t('{name} · 插件目录软链', { name: activeToolRow.name })}</h2>
                        <span className="hooks-state-badge">
                          <i
                            className={`status-dot ${toolStateMeta(activeToolRow.state).dot}`}
                            aria-hidden="true"
                          />
                          {t(toolStateMeta(activeToolRow.state).label)}
                        </span>
                      </div>

                      {status.bound && (
                        <button
                          type="button"
                          className="primary mgmt-compact-btn"
                          disabled={disabledAll}
                          onClick={() => void syncPlugins(activeToolRow.tool)}
                        >
                          {acting ? <LoaderCircle size={14} className="spin" /> : <Link2 size={14} />}
                          <span>{t('同步 {name} 软链', { name: activeToolRow.name })}</span>
                        </button>
                      )}
                    </div>

                    <dl className="swiss-kv-list">
                      <div className="swiss-kv-row">
                        <dt>{t('目标插件目录')}</dt>
                        <dd>
                          <CopyPath
                            text={activeToolRow.plugin_dir}
                            directory={
                              activeToolRow.plugin_dir.startsWith('<')
                                ? undefined
                                : activeToolRow.plugin_dir
                            }
                          />
                        </dd>
                      </div>
                    </dl>

                    {status.plugins.length === 0 ? (
                      <Empty
                        icon={<Blocks />}
                        title={t('资源库暂无可分配的 Plugin')}
                        description={t('请先扫描导入或新建插件。')}
                      />
                    ) : (
                      <div>
                        {status.plugins.map((plg) => {
                          const checked = activeToolRow.assigned.includes(plg.slug)
                          const planRow = activePlanRows.find((r) => r.slug === plg.slug)
                          return (
                            <div key={plg.slug} className="eco-assign-row">
                              <label className="eco-assign-label">
                                <input
                                  type="checkbox"
                                  disabled={disabledAll}
                                  checked={checked}
                                  onChange={() =>
                                    void toggleToolPlugin(activeToolRow.tool, plg.slug)
                                  }
                                />
                                <span className="eco-assign-info">
                                  <span className="eco-card-title">
                                    <strong>{plg.name}</strong>
                                    <span className="chip">
                                      {t(formatLabels[plg.format] ?? plg.format)}
                                    </span>
                                    {planRow && (
                                      <span className={`chip ${planRow.action}`}>
                                        {planRow.action === 'keep'
                                          ? t('已链接')
                                          : planRow.action === 'create'
                                            ? t('待建软链')
                                            : planRow.action === 'adopt'
                                              ? t('需接管原件')
                                              : planRow.reason}
                                      </span>
                                    )}
                                  </span>
                                  <small>{plg.description}</small>
                                </span>
                              </label>
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </section>
                )
              )}
            </div>
          </div>
        </div>
      )}

      {createOpen && (
        <PluginCreateModal
          close={() => setCreateOpen(false)}
          onCreated={async (name) => {
            setCreateOpen(false)
            await load(targetId)
            notify(t('已创建本地插件 {name}', { name }))
            void refreshWorkspace()
          }}
        />
      )}

      {scanOpen && status && (
        <PluginScanModal
          targetId={status.target_id}
          close={() => setScanOpen(false)}
          onImported={async (count) => {
            setScanOpen(false)
            await load(targetId)
            notify(t('已导入 {count} 个插件到资源库', { count }))
            void refreshWorkspace()
          }}
        />
      )}

      {removing && (
        <Modal
          title={t('删除 Plugin · {name}', { name: removing.name })}
          close={() => setRemoving(undefined)}
          locked={acting}
        >
          <div className="modal-body">
            <p>
              {t('确定从资源库移除')} <strong>{removing.name}</strong>{t('（')}<code>plugin/{removing.slug}</code>
              {t('）吗？已指向该插件的受管软链接也会一并安全清理。')}
            </p>
          </div>
          <footer className="actions">
            <button type="button" disabled={acting} onClick={() => setRemoving(undefined)}>
              {t('取消')}
            </button>
            <button
              type="button"
              className="danger"
              disabled={acting}
              onClick={() => void confirmRemove()}
            >
              {t('确认删除')}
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

function PluginCreateModal({
  close,
  onCreated,
}: {
  close: () => void
  onCreated: (name: string) => Promise<void>
}) {
  const t = useT()
  const [slug, setSlug] = useState('')
  const [format, setFormat] = useState<PluginFormat>('agy')
  const [description, setDescription] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError('')
    try {
      await hub('plugin_create', {
        slug: slug.trim(),
        name: '',
        description: description.trim(),
        format,
        tags: [],
      })
      await onCreated(slug.trim())
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title={t('新建本地 Plugin 模板')} close={close} locked={busy}>
      <form onSubmit={submit}>
        <div className="modal-body">
          <label>
            {t('插件标识 (Slug)')}
            <input
              required
              disabled={busy}
              placeholder={t('例如 team-workflow')}
              value={slug}
              onChange={(e) => setSlug(e.target.value)}
            />
          </label>
          <label>
            {t('插件清单规范模板')}
            <select
              value={format}
              disabled={busy}
              onChange={(e) => setFormat(e.target.value as PluginFormat)}
            >
              <option value="agy">{t('Antigravity / 通用插件包 (plugin.json)')}</option>
              <option value="claude">{t('Claude Code 插件 (.claude-plugin/plugin.json)')}</option>
              <option value="codex">{t('Codex 插件 (.codex-plugin/plugin.json)')}</option>
              <option value="gemini">{t('Gemini CLI 扩展 (gemini-extension.json)')}</option>
              <option value="openclaw">{t('OpenClaw 扩展包 (openclaw.plugin.json)')}</option>
              <option value="hermes">{t('Hermes 插件 (plugin.yaml)')}</option>
              <option value="opencode">{t('OpenCode 单文件插件 (.js)')}</option>
              <option value="pi">{t('Pi / omp 单文件扩展 (.ts)')}</option>
            </select>
          </label>
          <label>
            {t('用途描述')}
            <input
              disabled={busy}
              placeholder={t('简述该插件包含的技能、规则或钩子能力')}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </label>
          <Alert>{error}</Alert>
        </div>
        <DialogButtons close={close} busy={busy} action={t('创建插件')} />
      </form>
    </Modal>
  )
}

export type PluginScanSourceKey = Tool | '__custom__'

export type PluginScanSourceGroup = {
  key: PluginScanSourceKey
  label: string
  count: number
}

export function pluginScanSourceKey(item: PluginCandidate): PluginScanSourceKey {
  return item.source_tool ?? '__custom__'
}

function buildPluginScanRankMap(order?: GlobalOrder | null): Map<string, number> {
  const all = orderedTools(order)
  const hidden = hiddenToolsSet(order)
  const rankedTools = hidden.size
    ? [...all.filter((tool) => !hidden.has(tool)), ...all.filter((tool) => hidden.has(tool))]
    : all
  const map = new Map<string, number>()
  rankedTools.forEach((tool, idx) => {
    map.set(tool, idx)
  })
  return map
}

export function sortPluginCandidates(
  items: readonly PluginCandidate[],
  order?: GlobalOrder | null,
): PluginCandidate[] {
  const rankMap = buildPluginScanRankMap(order)
  const unknownToolRank = rankMap.size
  const customRank = rankMap.size + 1
  const rankOf = (item: PluginCandidate) => {
    const key = pluginScanSourceKey(item)
    if (key === '__custom__') return customRank
    return rankMap.get(key) ?? unknownToolRank
  }
  return [...items].sort((a, b) => {
    const rDiff = rankOf(a) - rankOf(b)
    if (rDiff !== 0) return rDiff
    const mDiff = Number(a.already_managed) - Number(b.already_managed)
    if (mDiff !== 0) return mDiff
    const nDiff = a.name.localeCompare(b.name)
    if (nDiff !== 0) return nDiff
    return a.path.localeCompare(b.path)
  })
}

export function buildPluginScanSourceGroups(
  items: readonly PluginCandidate[],
  order?: GlobalOrder | null,
  translate: (key: string) => string = (k) => k,
): PluginScanSourceGroup[] {
  const buckets = new Map<PluginScanSourceKey, PluginCandidate[]>()
  for (const item of items) {
    const key = pluginScanSourceKey(item)
    const list = buckets.get(key)
    if (list) list.push(item)
    else buckets.set(key, [item])
  }
  const rankMap = buildPluginScanRankMap(order)
  const unknownToolRank = rankMap.size
  const customRank = rankMap.size + 1
  const rankOfKey = (key: PluginScanSourceKey) =>
    key === '__custom__' ? customRank : (rankMap.get(key) ?? unknownToolRank)

  return [...buckets.entries()]
    .sort(([a], [b]) => rankOfKey(a) - rankOfKey(b))
    .map(([key, groupItems]) => {
      let label: string
      if (key !== '__custom__') {
        label = Object.hasOwn(toolNames, key)
          ? toolNames[key]
          : translate(groupItems[0].source_tool_name)
      } else {
        const distinctNames = new Set(groupItems.map((i) => i.source_tool_name).filter(Boolean))
        const raw = distinctNames.size === 1 ? [...distinctNames][0] : '自定义目录'
        label = translate(raw)
      }
      return {
        key,
        label,
        count: groupItems.length,
      }
    })
}

export function filterPluginCandidates(
  sortedItems: readonly PluginCandidate[],
  activeSource: 'all' | PluginScanSourceKey,
  query: string,
  translate: (key: string) => string = (k) => k,
): PluginCandidate[] {
  const q = query.trim().toLowerCase()
  return sortedItems.filter((item) => {
    if (activeSource !== 'all' && pluginScanSourceKey(item) !== activeSource) {
      return false
    }
    if (!q) return true
    const toolLabel =
      item.source_tool && Object.hasOwn(toolNames, item.source_tool)
        ? toolNames[item.source_tool]
        : item.source_tool_name
    const formatLabel = formatLabels[item.format] ?? item.format
    return (
      item.name.toLowerCase().includes(q) ||
      item.suggested_slug.toLowerCase().includes(q) ||
      item.description.toLowerCase().includes(q) ||
      (item.source_tool ? item.source_tool.toLowerCase().includes(q) : false) ||
      item.source_tool_name.toLowerCase().includes(q) ||
      translate(toolLabel).toLowerCase().includes(q) ||
      translate(item.source_tool_name).toLowerCase().includes(q) ||
      item.format.toLowerCase().includes(q) ||
      translate(formatLabel).toLowerCase().includes(q) ||
      item.path.toLowerCase().includes(q)
    )
  })
}

export function selectOnlyPluginCandidates(candidates: readonly PluginCandidate[]): Set<string> {
  const next = new Set<string>()
  const seenSlugs = new Set<string>()
  for (const item of candidates) {
    if (item.already_managed) continue
    if (seenSlugs.has(item.suggested_slug)) continue
    seenSlugs.add(item.suggested_slug)
    next.add(item.path)
  }
  return next
}

export function addImportablePluginCandidates(
  allItems: readonly PluginCandidate[],
  currentSelected: ReadonlySet<string>,
  candidatesToAdd: readonly PluginCandidate[],
): Set<string> {
  const next = new Set(currentSelected)
  const seenSlugs = new Set<string>()
  for (const item of allItems) {
    if (next.has(item.path)) {
      seenSlugs.add(item.suggested_slug)
    }
  }
  for (const item of candidatesToAdd) {
    if (item.already_managed || next.has(item.path)) continue
    if (seenSlugs.has(item.suggested_slug)) continue
    seenSlugs.add(item.suggested_slug)
    next.add(item.path)
  }
  return next
}

export function PluginScanModal({
  targetId,
  close,
  onImported,
  initialItems,
}: {
  targetId: string
  close: () => void
  onImported: (count: number) => Promise<void>
  initialItems?: PluginCandidate[]
}) {
  const t = useT()
  const { data } = useHub()
  const orderRef = useRef(data.order)
  useEffect(() => {
    orderRef.current = data.order
  }, [data.order])
  const scanReqRef = useRef(0)
  const [items, setItems] = useState<PluginCandidate[]>(() => initialItems ?? [])
  const [selected, setSelected] = useState<Set<string>>(() =>
    initialItems ? selectOnlyPluginCandidates(sortPluginCandidates(initialItems, data.order)) : new Set(),
  )
  const [activeSource, setActiveSource] = useState<'all' | PluginScanSourceKey>('all')
  const [scanQuery, setScanQuery] = useState('')
  const [loading, setLoading] = useState(() => initialItems === undefined)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    return () => {
      scanReqRef.current += 1
    }
  }, [])

  async function scanPath(customPath?: string) {
    const reqId = ++scanReqRef.current
    setLoading(true)
    setError('')
    setActiveSource('all')
    setScanQuery('')
    try {
      const res = await hub<{ items: PluginCandidate[] }>('plugin_scan', {
        target_id: targetId,
        path: customPath ?? null,
      })
      if (reqId !== scanReqRef.current) return
      setItems(res.items)
      const ordered = sortPluginCandidates(res.items, orderRef.current)
      setSelected(selectOnlyPluginCandidates(ordered))
    } catch (err) {
      if (reqId !== scanReqRef.current) return
      setError(errorText(err))
    } finally {
      if (reqId === scanReqRef.current) {
        setLoading(false)
      }
    }
  }

  useEffect(() => {
    if (initialItems !== undefined) return
    void scanPath()
  }, [targetId, initialItems])

  const sortedItems = useMemo(() => sortPluginCandidates(items, data.order), [items, data.order])
  const sourceGroups = useMemo(
    () => buildPluginScanSourceGroups(items, data.order, t),
    [items, data.order, t],
  )
  const filteredItems = useMemo(
    () => filterPluginCandidates(sortedItems, activeSource, scanQuery, t),
    [sortedItems, activeSource, scanQuery, t],
  )
  const hasSelectableInView = useMemo(
    () => filteredItems.some((item) => !item.already_managed),
    [filteredItems],
  )

  async function pickCustom(kind: 'folder' | 'plugin_file') {
    try {
      const p = await pickPath(kind)
      if (p) await scanPath(p)
    } catch (err) {
      setError(errorText(err))
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!selected.size) return
    setBusy(true)
    setError('')
    try {
      let imported = 0
      for (const item of sortedItems) {
        if (!selected.has(item.path)) continue
        await hub('plugin_import', {
          path: item.path,
          name: item.name,
          slug: item.suggested_slug,
          description: item.description,
          tags: item.source_tool ? [item.source_tool] : [],
          source_tool: item.source_tool,
          assign_target: item.source_tool ? targetId : null,
        })
        imported += 1
      }
      await onImported(imported)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal wide title={t('扫描或导入本机 Plugin')} close={close} locked={busy}>
      <form onSubmit={submit}>
        <div className="modal-body">
          <div className="row-wrap">
            <button
              type="button"
              className="mgmt-compact-btn"
              disabled={busy || loading}
              onClick={() => void scanPath()}
            >
              {t('自动扫描 15 工具插件目录')}
            </button>
            <button
              type="button"
              className="mgmt-compact-btn"
              disabled={busy || loading}
              onClick={() => void pickCustom('folder')}
            >
              <FolderOpen size={13} />
              {t('选择外部插件目录...')}
            </button>
            <button
              type="button"
              className="mgmt-compact-btn"
              disabled={busy || loading}
              onClick={() => void pickCustom('plugin_file')}
            >
              {t('选择单文件脚本 (.js/.ts)...')}
            </button>
          </div>

          {loading ? (
            <Loading />
          ) : items.length === 0 ? (
            <p>{t('未发现可导入的未托管本地插件。你也可以点击上方按钮直接选择任意插件文件夹或脚本。')}</p>
          ) : (
            <>
              <div className="eco-tool-pills" role="group" aria-label={t('按来源工具筛选')}>
                <button
                  type="button"
                  disabled={busy}
                  className={'eco-tool-pill' + (activeSource === 'all' ? ' active' : '')}
                  aria-pressed={activeSource === 'all'}
                  onClick={() => setActiveSource('all')}
                >
                  {t('全部 ({count})', { count: items.length })}
                </button>
                {sourceGroups.map((group) => (
                  <button
                    key={group.key}
                    type="button"
                    disabled={busy}
                    className={'eco-tool-pill' + (activeSource === group.key ? ' active' : '')}
                    aria-pressed={activeSource === group.key}
                    onClick={() => setActiveSource(group.key)}
                  >
                    {group.label} ({group.count})
                  </button>
                ))}
              </div>

              <div className="eco-editor-toolbar">
                <SearchBox
                  value={scanQuery}
                  set={setScanQuery}
                  placeholder={t('搜索插件名称、工具或路径')}
                />
                <div className="row-wrap">
                  <button
                    type="button"
                    className="mgmt-compact-btn"
                    disabled={busy || !hasSelectableInView}
                    onClick={() => setSelected(selectOnlyPluginCandidates(filteredItems))}
                  >
                    {t('仅选当前列表')}
                  </button>
                  <button
                    type="button"
                    className="mgmt-compact-btn"
                    disabled={busy || !hasSelectableInView}
                    onClick={() =>
                      setSelected((prev) =>
                        addImportablePluginCandidates(sortedItems, prev, filteredItems),
                      )
                    }
                  >
                    {t('全选可导入')}
                  </button>
                  <button
                    type="button"
                    className="mgmt-compact-btn"
                    disabled={busy || selected.size === 0}
                    onClick={() => setSelected(new Set())}
                  >
                    {t('清空所选')}
                  </button>
                </div>
              </div>

              {filteredItems.length === 0 ? (
                <p>{t('当前筛选条件下没有匹配的插件。')}</p>
              ) : (
                <div style={{ maxHeight: 360, overflowY: 'auto', border: '1px solid var(--line)', borderRadius: 8 }}>
                  {filteredItems.map((item) => {
                    const checked = selected.has(item.path)
                    return (
                      <div key={item.path} className="eco-assign-row">
                        <label className="eco-assign-label">
                          <input
                            type="checkbox"
                            disabled={busy || item.already_managed}
                            checked={checked}
                            onChange={() => {
                              setSelected((prev) => {
                                const next = new Set(prev)
                                if (next.has(item.path)) next.delete(item.path)
                                else next.add(item.path)
                                return next
                              })
                            }}
                          />
                          <span className="eco-assign-info">
                            <span className="eco-card-title">
                              <strong>{item.name}</strong>
                              <span className="chip blue">{t(item.source_tool_name)}</span>
                              <span className="chip">
                                {t(formatLabels[item.format] ?? item.format)}
                              </span>
                              <span className="chip">{t('{count} 个文件', { count: item.files })}</span>
                              {item.already_managed && <span className="chip">{t('已托管')}</span>}
                            </span>
                            <small>{item.description}</small>
                            <code>{item.path}</code>
                          </span>
                        </label>
                      </div>
                    )
                  })}
                </div>
              )}
            </>
          )}
          <Alert>{error}</Alert>
        </div>
        <DialogButtons
          close={close}
          busy={busy}
          disabled={loading || selected.size === 0}
          action={t('导入所选 ({count})', { count: selected.size })}
        />
      </form>
    </Modal>
  )
}
