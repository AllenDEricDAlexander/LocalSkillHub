import { useEffect, useMemo, useState } from 'react'
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ArrowUpFromLine,
  ArrowUpToLine,
  FolderSearch,
  GripVertical,
  KeyRound,
  Layers,
  LoaderCircle,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Server,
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
  type McpDiscoveredItem,
  type McpServerView,
  type McpStatus,
  type McpTransport,
  type Tool,
} from '../platform/api'
import { useHub } from '../app/state'
import { useT } from '../i18n'
import { ToolOrderModal } from '../components/OrderModals'
import { Alert, CopyPath, DialogButtons, Empty, Loading, Modal, SearchBox, Select } from '../components/ui'

type KvPair = { key: string; value: string }

function recordToPairs(rec: Record<string, string>): KvPair[] {
  const entries = Object.entries(rec)
  return entries.length ? entries.map(([key, value]) => ({ key, value })) : []
}

function pairsToRecord(pairs: KvPair[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const p of pairs) {
    const k = p.key.trim()
    if (k) out[k] = p.value
  }
  return out
}

function parentDir(filePath: string) {
  if (filePath.startsWith('<')) return undefined
  const idx = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'))
  return idx > 0 ? filePath.slice(0, idx) : undefined
}

function toolStateMeta(state: string) {
  switch (state) {
    case 'synced':
      return { label: '已同步', dot: 'ok' }
    case 'pending':
      return { label: '待同步', dot: 'info' }
    case 'missing_secret':
      return { label: '缺密钥', dot: 'warn' }
    case 'unbound':
      return { label: '待绑定', dot: 'warn' }
    case 'error':
      return { label: '解析异常', dot: 'error' }
    default:
      return { label: '未分配', dot: 'neutral' }
  }
}

export function McpPage() {
  const t = useT()
  const { data, notify, refresh: refreshWorkspace } = useHub()
  const toolOrder = useMemo(() => visibleTools(data.order), [data.order])
  const hiddenSet = useMemo(() => hiddenToolsSet(data.order), [data.order])
  const [targetId, setTargetId] = useState('global')
  const [status, setStatus] = useState<McpStatus>()
  const [view, setView] = useState<'catalog' | Tool>('catalog')
  useEffect(() => {
    if (view !== 'catalog' && hiddenSet.has(view)) {
      setView('catalog')
    }
  }, [view, hiddenSet])
  void orderedTools
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(true)
  const [acting, setActing] = useState(false)
  const [error, setError] = useState('')
  const [editor, setEditor] = useState<{ open: boolean; existing?: McpServerView }>({ open: false })
  const [scanOpen, setScanOpen] = useState(false)
  const [toolOrderOpen, setToolOrderOpen] = useState(false)
  const [removing, setRemoving] = useState<McpServerView>()
  const [dragIdx, setDragIdx] = useState<number | null>(null)
  const [overIdx, setOverIdx] = useState<number | null>(null)

  async function load(tid = targetId) {
    setBusy(true)
    setError('')
    try {
      const next = await hub<McpStatus>('mcp_status', { target_id: tid })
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

  const filteredServers = useMemo(() => {
    if (!status) return []
    const q = query.trim().toLowerCase()
    if (!q) return status.servers
    return status.servers.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.slug.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.command.toLowerCase().includes(q) ||
        s.url.toLowerCase().includes(q),
    )
  }, [status, query])

  async function toggleToolServer(tool: Tool, slug: string) {
    if (!status) return
    const cur = status.assignments[tool] ?? []
    const nextSlugs = cur.includes(slug) ? cur.filter((s) => s !== slug) : [...cur, slug]
    setActing(true)
    setError('')
    try {
      const next = await hub<McpStatus>('mcp_assign', {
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

  async function syncMcp(tool?: Tool) {
    if (!status) return
    setActing(true)
    setError('')
    try {
      const next = await hub<McpStatus>('mcp_sync', {
        target_id: status.target_id,
        tool: tool ?? null,
      })
      setStatus(next)
      if (next.sync_errors?.length) {
        setError(next.sync_errors.join('；'))
      } else {
        notify(
          tool
            ? t('已增量同步 {tool} 的 MCP 配置', { tool: toolNames[tool] })
            : t('已增量同步 {count} 个工具的 MCP 配置', { count: next.synced_tools ?? 0 }),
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
      await hub('mcp_remove', { slug: removing.slug })
      setRemoving(undefined)
      await load(targetId)
      notify(t('已移除 MCP 服务 {name}', { name: removing.name }))
      void refreshWorkspace()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setActing(false)
    }
  }

  async function reorderMcp(fromIdx: number, toIdx: number) {
    if (!status) return
    const slugs = status.servers.map((s) => s.slug)
    const nextSlugs = moveArrayItem(slugs, fromIdx, toIdx)
    setActing(true)
    setError('')
    try {
      await hub('order_save', { mcp: nextSlugs })
      await refreshWorkspace()
      await load(targetId)
      notify(t('已更新全局 MCP 排序'))
    } catch (err) {
      setError(errorText(err))
    } finally {
      setActing(false)
    }
  }

  async function resetMcpOrder() {
    setActing(true)
    setError('')
    try {
      await hub('order_save', { reset: 'mcp' })
      await refreshWorkspace()
      await load(targetId)
      notify(t('已恢复默认 MCP 顺序'))
    } catch (err) {
      setError(errorText(err))
    } finally {
      setActing(false)
    }
  }

  const disabledAll = busy || acting
  const activeToolRow = view !== 'catalog' ? status?.tools.find((item) => item.tool === view) : undefined

  return (
    <div className="eco-workbench">
      <header className="mgmt-topbar">
        <div className="mgmt-topbar-left">
          <h1>{t('MCP 管理')}</h1>
          {status && (
            <div className="mgmt-topbar-metrics" aria-label={t('MCP 管理概览')}>
              <span>
                {t('托管服务')} <strong>{status.servers.length}</strong>
              </span>
              <i aria-hidden="true" />
              <span className={status.pending_tools > 0 ? 'metric-active' : undefined}>
                {t('待同步工具')} <strong>{status.pending_tools}</strong>
              </span>
            </div>
          )}
        </div>

        <div className="mgmt-topbar-right">
          {status && (
            <div className="eco-scope-select">
              <Select
                label={t('MCP 作用域')}
                value={targetId}
                disabled={disabledAll}
                onChange={(next) => setTargetId(next)}
              >
                {status.targets.map((target) => (
                  <option key={target.id} value={target.id}>
                    {target.id === 'global'
                      ? t('全局 MCP 配置')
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
            <span>{t('扫描本机 MCP')}</span>
          </button>

          <button
            type="button"
            className="mgmt-compact-btn"
            disabled={disabledAll}
            onClick={() => setEditor({ open: true })}
          >
            <Plus size={14} />
            <span>{t('新建 MCP')}</span>
          </button>

          {status && status.bound && (
            <button
              type="button"
              className="primary mgmt-compact-btn"
              disabled={disabledAll || status.pending_tools === 0}
              onClick={() => void syncMcp()}
            >
              {acting ? (
                <LoaderCircle size={14} className="spin" />
              ) : (
                <ArrowUpFromLine size={14} />
              )}
              <span>
                {t('同步全部工具')}{status.pending_tools > 0 ? ` (${status.pending_tools})` : ''}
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
          <Alert>{error || t('无法读取 MCP 管理状态')}</Alert>
        </div>
      ) : (
        <div className="eco-body">
          <aside className="eco-rail" aria-label={t('MCP 视图与工具列表')}>
            <div className="eco-rail-group" role="group" aria-label={t('资源库总览')}>
              <div className="eco-rail-heading">
                <span>{t('MCP 资源库')}</span>
              </div>
              <button
                type="button"
                className="eco-rail-btn"
                aria-pressed={view === 'catalog'}
                onClick={() => setView('catalog')}
              >
                <span className="eco-rail-title">
                  <span>{t('全部托管 MCP 服务')}</span>
                </span>
                <small className="eco-rail-meta">{t('{count} 项', { count: status.servers.length })}</small>
              </button>
            </div>

            <div className="eco-rail-group" role="group" aria-label={t('15 工具 MCP 配置分配')}>
              <div className="eco-rail-heading">
                <span>{t('按工具分配 ({count})', { count: status.tools.filter((r) => !hiddenSet.has(r.tool)).length })}</span>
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
                      {row.assigned.length > 0 && <code>{t('已选 {count} 项', { count: row.assigned.length })}</code>}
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

              {view === 'catalog' ? (
                <>
                  <section className="swiss-section" aria-label={t('托管 MCP 服务列表')}>
                    <div className="swiss-section-head">
                      <div>
                        <h2>{t('全部托管 MCP 服务 ({count})', { count: status.servers.length })}</h2>
                        <small>
                          {t('支持直接拖拽或置顶排序（全站及各工具配置同步顺序统一生效）；私密 Token 隔离保存在本机')}{' '}
                          <code>.local/mcp-secrets.toml</code>{t('。')}
                        </small>
                      </div>
                      <div className="buttons">
                        {(data.order?.mcp?.length ?? 0) > 0 && (
                          <button
                            type="button"
                            className="mgmt-compact-btn"
                            disabled={disabledAll}
                            onClick={() => void resetMcpOrder()}
                            title={t('恢复默认按字母顺序排列')}
                          >
                            <RotateCcw size={13} />
                            <span>{t('默认排序')}</span>
                          </button>
                        )}
                        {status.servers.length > 0 && (
                          <div style={{ minWidth: 210 }}>
                            <SearchBox
                              value={query}
                              set={setQuery}
                              placeholder={t('搜索 MCP 名称、命令或 URL')}
                            />
                          </div>
                        )}
                      </div>
                    </div>

                    {status.servers.length === 0 ? (
                      <Empty
                        icon={<Server />}
                        title={t('尚未托管任何 MCP 服务')}
                        description={t('你可以一键扫描导入 Claude Code、Codex、Gemini CLI、Antigravity、OpenCode 等本机工具中已配置的 MCP 服务，或手动新建。')}
                      >
                        <div className="buttons">
                          <button
                            type="button"
                            className="primary"
                            onClick={() => setScanOpen(true)}
                          >
                            <FolderSearch size={14} />
                            {t('扫描并导入本机 MCP')}
                          </button>
                          <button type="button" onClick={() => setEditor({ open: true })}>
                            <Plus size={14} />
                            {t('手动新建 MCP')}
                          </button>
                        </div>
                      </Empty>
                    ) : (
                      <div className="eco-grid">
                        {filteredServers.map((srv, idx) => {
                          const canDrag = !query.trim() && !disabledAll && filteredServers.length > 1
                          const fullIdx = status.servers.findIndex((x) => x.slug === srv.slug)
                          const cmdPreview =
                            srv.transport === 'stdio'
                              ? [srv.command, ...srv.args].join(' ')
                              : srv.url
                          return (
                            <article
                              key={srv.slug}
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
                                        void reorderMcp(dragIdx, idx)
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
                                      title={t('拖拽调整全局 MCP 顺序')}
                                      aria-hidden="true"
                                    >
                                      <GripVertical size={14} />
                                    </span>
                                  )}
                                  <strong>{srv.name}</strong>
                                  <span className="chip">{srv.transport.toUpperCase()}</span>
                                  <code>mcp/{srv.slug}</code>
                                  {srv.missing_secrets.length > 0 ? (
                                    <span className="chip adopt">
                                      <KeyRound size={12} /> {t('待填本机密钥 ({count})', { count: srv.missing_secrets.length })}
                                    </span>
                                  ) : (
                                    (srv.secret_env.length > 0 ||
                                      srv.secret_headers.length > 0) && (
                                      <span className="chip keep">
                                        <KeyRound size={12} /> {t('本机密钥已就绪')}
                                      </span>
                                    )
                                  )}
                                </div>

                                <div className="buttons">
                                  {status.servers.length > 1 && (
                                    <>
                                      <button
                                        type="button"
                                        className="icon-btn small"
                                        title={t('置顶')}
                                        disabled={disabledAll || fullIdx <= 0}
                                        onClick={() => void reorderMcp(fullIdx, 0)}
                                      >
                                        <ArrowUpToLine size={13} />
                                      </button>
                                      <button
                                        type="button"
                                        className="icon-btn small"
                                        title={t('上移')}
                                        disabled={disabledAll || fullIdx <= 0}
                                        onClick={() => void reorderMcp(fullIdx, fullIdx - 1)}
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
                                          fullIdx >= status.servers.length - 1
                                        }
                                        onClick={() => void reorderMcp(fullIdx, fullIdx + 1)}
                                      >
                                        <ArrowDown size={13} />
                                      </button>
                                    </>
                                  )}
                                  <button
                                    type="button"
                                    className="mgmt-compact-btn"
                                    disabled={disabledAll}
                                    onClick={() => setEditor({ open: true, existing: srv })}
                                  >
                                    <Pencil size={13} />
                                    <span>{t('编辑 / 密钥')}</span>
                                  </button>
                                  <button
                                    type="button"
                                    className="mgmt-compact-btn hooks-danger-btn"
                                    disabled={disabledAll}
                                    onClick={() => setRemoving(srv)}
                                  >
                                    <Trash2 size={13} />
                                  </button>
                                </div>
                              </div>

                              {srv.description && (
                                <p className="eco-card-desc">{srv.description}</p>
                              )}

                              <div className="eco-command-preview">{cmdPreview}</div>

                              <div>
                                <small style={{ display: 'block', marginBottom: 6 }}>
                                  {t('快速开关分配（{scope} · 修改后点击顶部「同步全部工具」生效）：', {
                                    scope: status.target_id === 'global' ? t('全局') : status.target_name,
                                  })}
                                </small>
                                <div className="eco-tool-pills">
                                  {toolOrder.map((tool) => {
                                    const active = (status.assignments[tool] ?? []).includes(srv.slug)
                                    return (
                                      <button
                                        key={tool}
                                        type="button"
                                        disabled={disabledAll}
                                        className={'eco-tool-pill ' + (active ? 'active' : '')}
                                        onClick={() => void toggleToolServer(tool, srv.slug)}
                                      >
                                        {toolNames[tool]}
                                      </button>
                                    )
                                  })}
                                </div>
                              </div>
                            </article>
                          )
                        })}
                      </div>
                    )}
                  </section>
                </>
              ) : (
                activeToolRow && (
                  <section
                    className="swiss-section"
                    aria-label={t('{name} MCP 分配配置', { name: activeToolRow.name })}
                  >
                    <div className="swiss-section-head">
                      <div className="hooks-head-title">
                        <h2>{t('{name} · MCP 配置', { name: activeToolRow.name })}</h2>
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
                          onClick={() => void syncMcp(activeToolRow.tool)}
                        >
                          {acting ? (
                            <LoaderCircle size={14} className="spin" />
                          ) : (
                            <ArrowUpFromLine size={14} />
                          )}
                          <span>{t('同步写入 {name}', { name: activeToolRow.name })}</span>
                        </button>
                      )}
                    </div>

                    {activeToolRow.error && <Alert>{activeToolRow.error}</Alert>}

                    <dl className="swiss-kv-list">
                      <div className="swiss-kv-row">
                        <dt>{t('目标配置文件')}</dt>
                        <dd>
                          <CopyPath
                            text={activeToolRow.config_path}
                            directory={parentDir(activeToolRow.config_path)}
                          />
                        </dd>
                      </div>
                      <div className="swiss-kv-row">
                        <dt>{t('增量合并保护')}</dt>
                        <dd>
                          <span>
                            {t('当前配置文件内检测到')}{' '}
                            <strong>{activeToolRow.unmanaged_count}</strong>{' '}
                            {t('个非托管 MCP 服务；同步时仅增删由 LocalSkillHub 托管的条目，其余配置与注释表项原样保留，写前自动备份至')}{' '}
                            <code>.local/mcp-backups/</code>{t('。')}
                          </span>
                        </dd>
                      </div>
                    </dl>

                    {status.servers.length === 0 ? (
                      <Empty
                        icon={<Layers />}
                        title={t('资源库暂无可分配的 MCP 服务')}
                        description={t('请先扫描导入本机现有 MCP 服务或手动新建。')}
                      />
                    ) : (
                      <div>
                        {status.servers.map((srv) => {
                          const checked = activeToolRow.assigned.includes(srv.slug)
                          return (
                            <div key={srv.slug} className="eco-assign-row">
                              <label className="eco-assign-label">
                                <input
                                  type="checkbox"
                                  disabled={disabledAll}
                                  checked={checked}
                                  onChange={() =>
                                    void toggleToolServer(activeToolRow.tool, srv.slug)
                                  }
                                />
                                <span className="eco-assign-info">
                                  <span className="eco-card-title">
                                    <strong>{srv.name}</strong>
                                    <span className="chip">{srv.transport.toUpperCase()}</span>
                                    {srv.missing_secrets.length > 0 && (
                                      <span className="chip adopt">{t('待填密钥')}</span>
                                    )}
                                  </span>
                                  <small>
                                    {srv.transport === 'stdio'
                                      ? [srv.command, ...srv.args].join(' ')
                                      : srv.url}
                                  </small>
                                </span>
                              </label>
                              <button
                                type="button"
                                className="mgmt-compact-btn"
                                onClick={() => setEditor({ open: true, existing: srv })}
                              >
                                <Pencil size={13} />
                                <span>{t('编辑')}</span>
                              </button>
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

      {editor.open && (
        <McpEditorModal
          existing={editor.existing}
          close={() => setEditor({ open: false })}
          onSaved={async (msg) => {
            setEditor({ open: false })
            await load(targetId)
            notify(msg)
            void refreshWorkspace()
          }}
        />
      )}

      {scanOpen && status && (
        <McpScanModal
          targetId={status.target_id}
          close={() => setScanOpen(false)}
          onImported={async (next, count) => {
            setScanOpen(false)
            setStatus(next)
            notify(t('已导入 {count} 个 MCP 服务并关联对应工具', { count }))
            void refreshWorkspace()
          }}
        />
      )}

      {removing && (
        <Modal
          title={t('删除 MCP 服务 · {name}', { name: removing.name })}
          close={() => setRemoving(undefined)}
          locked={acting}
        >
          <div className="modal-body">
            <p>
              {t('确定从资源库移除')} <strong>{removing.name}</strong>{t('（')}<code>mcp/{removing.slug}</code>
              {t('）吗？移除后如需同步从各工具配置文件清理该条目，请点击「同步全部工具」。')}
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

function McpEditorModal({
  existing,
  close,
  onSaved,
}: {
  existing?: McpServerView
  close: () => void
  onSaved: (msg: string) => Promise<void>
}) {
  const t = useT()
  const [slug, setSlug] = useState(existing?.slug ?? '')
  const [name, setName] = useState(existing?.name ?? '')
  const [description, setDescription] = useState(existing?.description ?? '')
  const [transport, setTransport] = useState<McpTransport>(existing?.transport ?? 'stdio')
  const [command, setCommand] = useState(existing?.command ?? 'npx')
  const [argsText, setArgsText] = useState((existing?.args ?? []).join('\n'))
  const [cwd, setCwd] = useState(existing?.cwd ?? '')
  const [url, setUrl] = useState(existing?.url ?? '')
  const [envPairs, setEnvPairs] = useState<KvPair[]>(() => recordToPairs(existing?.env ?? {}))
  const [headerPairs, setHeaderPairs] = useState<KvPair[]>(() =>
    recordToPairs(existing?.headers ?? {}),
  )
  const [secretEnvPairs, setSecretEnvPairs] = useState<KvPair[]>(() =>
    (existing?.secret_env ?? []).map((k) => ({ key: k, value: '' })),
  )
  const [secretHeaderPairs, setSecretHeaderPairs] = useState<KvPair[]>(() =>
    (existing?.secret_headers ?? []).map((k) => ({ key: k, value: '' })),
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError('')
    try {
      const effectiveSlug =
        slug.trim() ||
        name
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9._-]+/g, '-')
          .replace(/^-+|-+$/g, '')
      const secretEnvKeys = secretEnvPairs.map((p) => p.key.trim()).filter(Boolean)
      const secretHeaderKeys = secretHeaderPairs.map((p) => p.key.trim()).filter(Boolean)
      const secretEnvValues: Record<string, string> = {}
      for (const p of secretEnvPairs) {
        if (p.key.trim() && p.value.trim()) secretEnvValues[p.key.trim()] = p.value.trim()
      }
      const secretHeaderValues: Record<string, string> = {}
      for (const p of secretHeaderPairs) {
        if (p.key.trim() && p.value.trim()) secretHeaderValues[p.key.trim()] = p.value.trim()
      }
      await hub('mcp_save', {
        slug: effectiveSlug,
        name: name.trim(),
        description: description.trim(),
        transport,
        command: command.trim(),
        args: argsText
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean),
        cwd: cwd.trim() || null,
        url: url.trim(),
        env: pairsToRecord(envPairs),
        headers: pairsToRecord(headerPairs),
        secret_env: secretEnvKeys,
        secret_headers: secretHeaderKeys,
        secret_env_values: secretEnvValues,
        secret_header_values: secretHeaderValues,
        tags: existing?.tags ?? [],
      })
      await onSaved(
        existing
          ? t('已更新 MCP 服务 {name}', { name })
          : t('已新建 MCP 服务 {name}', { name }),
      )
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      wide
      title={existing ? t('编辑 MCP 服务 · {name}', { name: existing.name }) : t('新建 MCP 服务')}
      close={close}
      locked={busy}
    >
      <form onSubmit={submit}>
        <div className="modal-body">
          <div className="bundle-grid">
            <label>
              {t('服务名称 (写入工具配置的名称)')}
              <input
                required
                value={name}
                disabled={busy}
                placeholder={t('例如 context7 或 github')}
                onChange={(e) => {
                  setName(e.target.value)
                  if (!existing && !slug) {
                    setSlug(
                      e.target.value
                        .toLowerCase()
                        .replace(/[^a-z0-9._-]+/g, '-')
                        .replace(/^-+|-+$/g, ''),
                    )
                  }
                }}
              />
            </label>
            <label>
              {t('资源库标识 (Slug)')}
              <input
                required
                value={slug}
                disabled={busy || Boolean(existing)}
                placeholder={t('例如 context7')}
                onChange={(e) => setSlug(e.target.value)}
              />
            </label>
          </div>

          <div className="bundle-grid">
            <label>
              {t('传输协议')}
              <select
                value={transport}
                disabled={busy}
                onChange={(e) => setTransport(e.target.value as McpTransport)}
              >
                <option value="stdio">{t('stdio（本地命令行进程）')}</option>
                <option value="http">{t('Streamable HTTP（远程 URL）')}</option>
                <option value="sse">{t('SSE（传统远程事件流）')}</option>
              </select>
            </label>
            <label>
              {t('用途说明（可选）')}
              <input
                value={description}
                disabled={busy}
                placeholder={t('简述该 MCP 提供的工具能力')}
                onChange={(e) => setDescription(e.target.value)}
              />
            </label>
          </div>

          {transport === 'stdio' ? (
            <>
              <div className="bundle-grid">
                <label>
                  {t('启动命令 (command)')}
                  <input
                    required
                    value={command}
                    disabled={busy}
                    placeholder={t('例如 npx、uvx、node')}
                    onChange={(e) => setCommand(e.target.value)}
                  />
                </label>
                <label>
                  {t('工作目录 (cwd，可选)')}
                  <input
                    value={cwd}
                    disabled={busy}
                    placeholder={t('留空默认当前工作目录')}
                    onChange={(e) => setCwd(e.target.value)}
                  />
                </label>
              </div>
              <label>
                {t('启动参数 (args，每行一个参数，避免空格路径歧义)')}
                <textarea
                  rows={3}
                  className="editor"
                  value={argsText}
                  disabled={busy}
                  placeholder={'-y\n@upstash/context7-mcp'}
                  onChange={(e) => setArgsText(e.target.value)}
                />
              </label>

              <div className="eco-kv-editor">
                <div className="row">
                  <strong>{t('普通环境变量 (env，随资源库同步)')}</strong>
                  <button
                    type="button"
                    className="mgmt-compact-btn"
                    onClick={() => setEnvPairs([...envPairs, { key: '', value: '' }])}
                  >
                    {t('+ 添加变量')}
                  </button>
                </div>
                {envPairs.map((pair, idx) => (
                  <div key={idx} className="eco-kv-row">
                    <input
                      placeholder={t('变量名')}
                      value={pair.key}
                      onChange={(e) =>
                        setEnvPairs(
                          envPairs.map((p, i) => (i === idx ? { ...p, key: e.target.value } : p)),
                        )
                      }
                    />
                    <input
                      placeholder={t('变量值')}
                      value={pair.value}
                      onChange={(e) =>
                        setEnvPairs(
                          envPairs.map((p, i) => (i === idx ? { ...p, value: e.target.value } : p)),
                        )
                      }
                    />
                    <button
                      type="button"
                      className="icon-btn small"
                      onClick={() => setEnvPairs(envPairs.filter((_, i) => i !== idx))}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                ))}
              </div>

              <div className="eco-kv-editor">
                <div className="row">
                  <strong>{t('私密环境变量 (仅存本机 .local/mcp-secrets.toml，不入 Git)')}</strong>
                  <button
                    type="button"
                    className="mgmt-compact-btn"
                    onClick={() =>
                      setSecretEnvPairs([...secretEnvPairs, { key: '', value: '' }])
                    }
                  >
                    {t('+ 添加密钥')}
                  </button>
                </div>
                {secretEnvPairs.map((pair, idx) => {
                  const alreadySet = existing?.secret_env_status?.[pair.key]
                  return (
                    <div key={idx} className="eco-kv-row">
                      <input
                        placeholder={t('如 GITHUB_PERSONAL_ACCESS_TOKEN')}
                        value={pair.key}
                        onChange={(e) =>
                          setSecretEnvPairs(
                            secretEnvPairs.map((p, i) =>
                              i === idx ? { ...p, key: e.target.value } : p,
                            ),
                          )
                        }
                      />
                      <input
                        type="password"
                        placeholder={
                          alreadySet ? t('本机已保存密钥（留空保持不变）') : t('输入本机密钥值')
                        }
                        value={pair.value}
                        onChange={(e) =>
                          setSecretEnvPairs(
                            secretEnvPairs.map((p, i) =>
                              i === idx ? { ...p, value: e.target.value } : p,
                            ),
                          )
                        }
                      />
                      <button
                        type="button"
                        className="icon-btn small"
                        onClick={() =>
                          setSecretEnvPairs(secretEnvPairs.filter((_, i) => i !== idx))
                        }
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  )
                })}
              </div>
            </>
          ) : (
            <>
              <label>
                {t('远程 MCP 地址 (URL)')}
                <input
                  required
                  value={url}
                  disabled={busy}
                  placeholder="https://mcp.example.com/mcp"
                  onChange={(e) => setUrl(e.target.value)}
                />
              </label>

              <div className="eco-kv-editor">
                <div className="row">
                  <strong>{t('普通 HTTP 请求头 (随资源库同步)')}</strong>
                  <button
                    type="button"
                    className="mgmt-compact-btn"
                    onClick={() => setHeaderPairs([...headerPairs, { key: '', value: '' }])}
                  >
                    {t('+ 添加请求头')}
                  </button>
                </div>
                {headerPairs.map((pair, idx) => (
                  <div key={idx} className="eco-kv-row">
                    <input
                      placeholder={t('Header 名称')}
                      value={pair.key}
                      onChange={(e) =>
                        setHeaderPairs(
                          headerPairs.map((p, i) =>
                            i === idx ? { ...p, key: e.target.value } : p,
                          ),
                        )
                      }
                    />
                    <input
                      placeholder={t('Header 值')}
                      value={pair.value}
                      onChange={(e) =>
                        setHeaderPairs(
                          headerPairs.map((p, i) =>
                            i === idx ? { ...p, value: e.target.value } : p,
                          ),
                        )
                      }
                    />
                    <button
                      type="button"
                      className="icon-btn small"
                      onClick={() => setHeaderPairs(headerPairs.filter((_, i) => i !== idx))}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                ))}
              </div>

              <div className="eco-kv-editor">
                <div className="row">
                  <strong>{t('私密请求头 (如 Authorization，仅存本机 .local/mcp-secrets.toml)')}</strong>
                  <button
                    type="button"
                    className="mgmt-compact-btn"
                    onClick={() =>
                      setSecretHeaderPairs([
                        ...secretHeaderPairs,
                        { key: 'Authorization', value: '' },
                      ])
                    }
                  >
                    {t('+ 添加私密头')}
                  </button>
                </div>
                {secretHeaderPairs.map((pair, idx) => {
                  const alreadySet = existing?.secret_header_status?.[pair.key]
                  return (
                    <div key={idx} className="eco-kv-row">
                      <input
                        placeholder={t('如 Authorization')}
                        value={pair.key}
                        onChange={(e) =>
                          setSecretHeaderPairs(
                            secretHeaderPairs.map((p, i) =>
                              i === idx ? { ...p, key: e.target.value } : p,
                            ),
                          )
                        }
                      />
                      <input
                        type="password"
                        placeholder={
                          alreadySet ? t('本机已保存密钥（留空保持不变）') : t('如 Bearer sk-...')
                        }
                        value={pair.value}
                        onChange={(e) =>
                          setSecretHeaderPairs(
                            secretHeaderPairs.map((p, i) =>
                              i === idx ? { ...p, value: e.target.value } : p,
                            ),
                          )
                        }
                      />
                      <button
                        type="button"
                        className="icon-btn small"
                        onClick={() =>
                          setSecretHeaderPairs(secretHeaderPairs.filter((_, i) => i !== idx))
                        }
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  )
                })}
              </div>
            </>
          )}

          <Alert>{error}</Alert>
        </div>
        <DialogButtons close={close} busy={busy} action={existing ? t('保存修改') : t('创建服务')} />
      </form>
    </Modal>
  )
}

function McpScanModal({
  targetId,
  close,
  onImported,
}: {
  targetId: string
  close: () => void
  onImported: (next: McpStatus, count: number) => Promise<void>
}) {
  const t = useT()
  const [items, setItems] = useState<McpDiscoveredItem[]>([])
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    setLoading(true)
    hub<{ items: McpDiscoveredItem[] }>('mcp_scan', { target_id: targetId })
      .then((res) => {
        if (!active) return
        setItems(res.items)
        const defaults = new Set<string>()
        const seenNames = new Set<string>()
        for (const item of res.items) {
          if (!item.already_managed && !seenNames.has(item.suggested_slug)) {
            seenNames.add(item.suggested_slug)
            defaults.add(`${item.source_tool}::${item.name}`)
          }
        }
        setSelected(defaults)
      })
      .catch((err) => {
        if (active) setError(errorText(err))
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [targetId])

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!selected.size) return
    setBusy(true)
    setError('')
    try {
      const payload = items
        .filter((item) => selected.has(`${item.source_tool}::${item.name}`))
        .map((item) => ({
          source_tool: item.source_tool,
          name: item.name,
          slug: item.suggested_slug,
        }))
      const next = await hub<McpStatus>('mcp_import', {
        target_id: targetId,
        items: payload,
      })
      await onImported(next, payload.length)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal wide title={t('扫描并导入本机现有 MCP 服务')} close={close} locked={busy}>
      <form onSubmit={submit}>
        <div className="modal-body">
          {loading ? (
            <Loading />
          ) : items.length === 0 ? (
            <p>{t('当前作用域下未在 15 个工具的配置文件中发现任何 MCP 服务。')}</p>
          ) : (
            <>
              <small>
                {t('检测到')} <strong>{items.length}</strong> {t('条现有 MCP 配置。识别到的 API Key / Token 会自动分离保存到本机')}{' '}
                <code>.local/mcp-secrets.toml</code>{t('，不会泄露到 Git 仓库。')}
              </small>
              <div style={{ maxHeight: 380, overflowY: 'auto', border: '1px solid var(--line)', borderRadius: 8 }}>
                {items.map((item) => {
                  const key = `${item.source_tool}::${item.name}`
                  const checked = selected.has(key)
                  return (
                    <div key={key} className="eco-assign-row">
                      <label className="eco-assign-label">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => {
                            const next = new Set(selected)
                            if (checked) next.delete(key)
                            else next.add(key)
                            setSelected(next)
                          }}
                        />
                        <span className="eco-assign-info">
                          <span className="eco-card-title">
                            <strong>{item.name}</strong>
                            <span className="chip blue">{item.source_tool_name}</span>
                            <span className="chip">{item.transport.toUpperCase()}</span>
                            {item.secret_keys.length > 0 && (
                              <span className="chip keep">
                                {t('自动保护 {count} 项密钥', { count: item.secret_keys.length })}
                              </span>
                            )}
                            {item.already_managed && (
                              <span className="chip">{t('资源库已有同名项')}</span>
                            )}
                          </span>
                          <small>
                            {item.transport === 'stdio'
                              ? [item.command, ...item.args].join(' ')
                              : item.url}
                          </small>
                        </span>
                      </label>
                    </div>
                  )
                })}
              </div>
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
