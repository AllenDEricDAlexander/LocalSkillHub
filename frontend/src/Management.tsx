import { useEffect, useMemo, useState } from 'react'
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  Check,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  FileClock,
  FolderGit2,
  GitBranch,
  RefreshCw,
  RotateCcw,
  Save,
} from 'lucide-react'
import {
  hub,
  actionLabels,
  errorText,
  time,
  linkedToolNames,
  linkTools,
  toolNames,
  tools,
  type Tool,
  type ActionResult,
  type HistoryFacets,
  type HistoryPageResponse,
  type HistoryRow,
  type LinkRow,
} from './api'
import { allToolPaths, effectivePath, globalResourcePath, sharedDirectory } from './toolPaths'
import { storageGet, storageSet, useHub } from './state'
import {
  Alert,
  CopyPath,
  DialogButtons,
  Empty,
  Loading,
  Modal,
  PathField,
  SearchBox,
  Select,
  WorkspaceChooser,
  useTask,
} from './ui'

const label = (key: string) =>
  ({ rollback: '回滚', merge: '合并资源' })[key as 'rollback' | 'merge'] ||
  actionLabels[key as LinkRow['action']] ||
  key

function buildClientPage(
  rows: HistoryRow[],
  params: {
    page: number
    page_size: number
    target_id: string
    tool: string
    action: string
    status: string
    query: string
  },
): HistoryPageResponse {
  const facets: HistoryFacets = {
    total: rows.length,
    actions: {},
    targets: {},
    tools: {},
    statuses: { success: 0, error: 0 },
  }
  for (const row of rows) {
    facets.actions[row.action] = (facets.actions[row.action] || 0) + 1
    facets.targets[row.target_id] = (facets.targets[row.target_id] || 0) + 1
    for (const t of linkTools(row)) facets.tools[t] = (facets.tools[t] || 0) + 1
    facets.statuses[row.status] = (facets.statuses[row.status] || 0) + 1
  }
  const q = params.query.trim().toLowerCase()
  const filtered = rows.filter((r) => {
    if (params.target_id && r.target_id !== params.target_id) return false
    if (params.tool && !linkTools(r).includes(params.tool as Tool)) return false
    if (params.action && r.action !== params.action) return false
    if (params.status === 'rollbackable' && !r.can_rollback) return false
    if ((params.status === 'success' || params.status === 'error') && r.status !== params.status) return false
    if (
      q &&
      !`${r.asset_id} ${r.destination} ${r.message} ${r.target_id}`.toLowerCase().includes(q)
    ) {
      return false
    }
    return true
  })
  const total = filtered.length
  const maxPage = Math.max(1, Math.ceil(total / params.page_size))
  const actualPage = Math.min(Math.max(1, params.page), maxPage)
  const start = (actualPage - 1) * params.page_size
  return {
    items: filtered.slice(start, start + params.page_size),
    total,
    page: actualPage,
    page_size: params.page_size,
    facets,
  }
}

function pageNumbers(current: number, totalPages: number): (number | '...')[] {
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

export function HistoryPage() {
  const { refresh, data } = useHub()
  const { busy, error, run, setError } = useTask()
  const [response, setResponse] = useState<HistoryPageResponse>()
  const [loading, setLoading] = useState(true)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState<number>(() => {
    const saved = Number(storageGet('lsh-history-size') || 0)
    return [20, 50, 100].includes(saved) ? saved : 20
  })
  const [targetId, setTargetId] = useState('')
  const [tool, setTool] = useState('')
  const [action, setAction] = useState('')
  const [status, setStatus] = useState<'' | 'success' | 'error' | 'rollbackable'>('')
  const [query, setQuery] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [selected, setSelected] = useState<HistoryRow>()

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query), 180)
    return () => window.clearTimeout(timer)
  }, [query])

  useEffect(() => {
    let active = true
    setLoading(true)
    const params = {
      page,
      page_size: pageSize,
      target_id: targetId,
      tool,
      action,
      status,
      query: debouncedQuery,
    }
    hub<HistoryPageResponse | HistoryRow[]>('history', params)
      .then((res) => {
        if (!active) return
        const normalized = Array.isArray(res) ? buildClientPage(res, params) : res
        setResponse(normalized)
        if (normalized.page !== page) setPage(normalized.page)
      })
      .catch((e) => {
        if (active) setError(errorText(e))
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [data, page, pageSize, targetId, tool, action, status, debouncedQuery])

  const targetNames = useMemo(
    () =>
      new Map<string, string>([
        ['global', '全局'],
        ...data.targets.map((t): [string, string] => [t.id, t.id === 'global' ? '全局' : t.name]),
      ]),
    [data.targets],
  )
  const assetNames = useMemo(
    () => new Map<string, string>(data.assets.map((a) => [a.id, a.name])),
    [data.assets],
  )

  const facets = response?.facets
  const targetOptions = useMemo(() => {
    if (!facets) return []
    return Object.entries(facets.targets)
      .filter(([, count]) => count > 0)
      .sort(([a, ac], [b, bc]) => {
        if (a === 'global') return -1
        if (b === 'global') return 1
        return bc - ac || a.localeCompare(b)
      })
  }, [facets])

  const actionOptions = useMemo(() => {
    if (!facets) return []
    return Object.entries(facets.actions)
      .filter(([, count]) => count > 0)
      .sort((a, b) => b[1] - a[1])
  }, [facets])

  const toolOptions = useMemo(() => {
    if (!facets) return []
    return tools
      .map((t) => ({ tool: t, name: toolNames[t], count: facets.tools[t] || 0 }))
      .filter((item) => item.count > 0)
      .sort((a, b) => b.count - a.count)
  }, [facets])

  const hasFilters = !!(targetId || tool || action || status || query.trim())
  const total = response?.total || 0
  const totalPages = Math.max(1, Math.ceil(total / pageSize))
  const currentPage = response?.page || 1

  function resetFilters() {
    setTargetId('')
    setTool('')
    setAction('')
    setStatus('')
    setQuery('')
    setDebouncedQuery('')
    setPage(1)
  }

  return (
    <div className="history-page">
      <div className="page-heading">
        <div>
          <h1>操作记录</h1>
          <p>
            本机软链接创建、接管、合并与回滚的完整历史记录。回滚仅还原此设备上的本机链接，共享分配清单保持不变。
          </p>
        </div>
        {facets && facets.total > 0 && (
          <div className="history-summary-badges">
            <span className="chip">总计 {facets.total.toLocaleString()} 条</span>
            {(facets.statuses.error || 0) > 0 && (
              <span className="chip conflict">失败 {facets.statuses.error}</span>
            )}
          </div>
        )}
      </div>

      {facets && facets.total > 0 && (
        <div className="history-filters" role="group" aria-label="操作记录筛选">
          <SearchBox
            value={query}
            set={(v) => {
              setQuery(v)
              setPage(1)
            }}
            placeholder="搜索资源 ID、目标路径或消息"
          />
          <Select
            label="按作用域或项目筛选"
            value={targetId}
            onChange={(v) => {
              setTargetId(v)
              setPage(1)
            }}
          >
            <option value="">全部作用域 ({facets.total})</option>
            {targetOptions.map(([id, cnt]) => (
              <option key={id} value={id}>
                {targetNames.get(id) || id} ({cnt})
              </option>
            ))}
          </Select>
          <Select
            label="按操作类型筛选"
            value={action}
            onChange={(v) => {
              setAction(v)
              setPage(1)
            }}
          >
            <option value="">全部操作类型</option>
            {actionOptions.map(([act, cnt]) => (
              <option key={act} value={act}>
                {label(act)} ({cnt})
              </option>
            ))}
          </Select>
          <Select
            label="按执行状态筛选"
            value={status}
            onChange={(v) => {
              setStatus(v as typeof status)
              setPage(1)
            }}
          >
            <option value="">全部状态</option>
            <option value="rollbackable">可回滚操作</option>
            <option value="success">执行成功 ({facets.statuses.success || 0})</option>
            {(facets.statuses.error || 0) > 0 && (
              <option value="error">执行失败 ({facets.statuses.error})</option>
            )}
          </Select>
          {(toolOptions.length > 0 || tool) && (
            <Select
              label="按工具筛选"
              value={tool}
              onChange={(v) => {
                setTool(v)
                setPage(1)
              }}
            >
              <option value="">全部工具</option>
              {toolOptions.map((item) => (
                <option key={item.tool} value={item.tool}>
                  {item.name} ({item.count})
                </option>
              ))}
            </Select>
          )}
          {hasFilters && (
            <button type="button" className="link" onClick={resetFilters}>
              清除筛选
            </button>
          )}
        </div>
      )}

      {!selected && <Alert>{error}</Alert>}
      {!response && loading && !error && <Loading />}

      {response &&
        (!response.items.length ? (
          <Empty
            icon={<FileClock />}
            title={hasFilters ? '没有符合筛选条件的操作记录' : '暂无操作记录'}
            description={
              hasFilters
                ? '调整或重置筛选条件查看其他操作历史。'
                : '在全局分配或项目管理中同步链接后，执行结果与可回滚操作会显示在这里。'
            }
          >
            {hasFilters && <button onClick={resetFilters}>重置筛选条件</button>}
          </Empty>
        ) : (
          <>
            <div className="table-panel event-list">
              {response.items.map((r) => {
                const friendlyAsset = assetNames.get(r.asset_id)
                const friendlyTarget = targetNames.get(r.target_id) || r.target_id
                return (
                  <div key={r.id} className="event">
                    <FileClock aria-hidden="true" />
                    <div className="flex">
                      <div className="event-header-row">
                        <div className="event-title-group">
                          <strong>{friendlyAsset || r.asset_id}</strong>
                          {friendlyAsset && <code>{r.asset_id}</code>}
                          <span className={'chip ' + (r.status === 'success' ? 'keep' : 'conflict')}>
                            {label(r.action)} · {r.status === 'success' ? '成功' : '失败'}
                          </span>
                        </div>
                        <time className="event-time">{time(r.created_at)}</time>
                      </div>
                      <div className="event-meta">
                        <span>作用域：{friendlyTarget}</span>
                        {r.tool && <span>· 工具：{linkedToolNames(r)}</span>}
                        {r.message && r.status === 'success' && <span>· {r.message}</span>}
                      </div>
                      {r.destination && <CopyPath text={r.destination} />}
                      {r.status === 'error' && <Alert>{r.message}</Alert>}
                    </div>
                    {r.can_rollback && (
                      <button
                        type="button"
                        onClick={() => {
                          setError('')
                          setSelected(r)
                        }}
                      >
                        <RotateCcw />
                        回滚
                      </button>
                    )}
                  </div>
                )
              })}
            </div>

            <footer className="history-pagination" aria-label="操作记录分页">
              <div className="history-page-info">
                <span>
                  共 <strong>{total.toLocaleString()}</strong> 条记录 · 第 <strong>{currentPage}</strong> /{' '}
                  {totalPages} 页
                </span>
                <Select
                  label="每页条数"
                  value={String(pageSize)}
                  onChange={(v) => {
                    const nextSize = Number(v)
                    setPageSize(nextSize)
                    setPage(1)
                    storageSet('lsh-history-size', String(nextSize))
                  }}
                >
                  <option value="20">20 条 / 页</option>
                  <option value="50">50 条 / 页</option>
                  <option value="100">100 条 / 页</option>
                </Select>
              </div>
              {totalPages > 1 && (
                <div className="history-page-controls">
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label="首页"
                    title="首页"
                    disabled={currentPage <= 1 || loading}
                    onClick={() => setPage(1)}
                  >
                    <ChevronsLeft />
                  </button>
                  <button
                    type="button"
                    disabled={currentPage <= 1 || loading}
                    onClick={() => setPage(currentPage - 1)}
                  >
                    <ChevronLeft />
                    上一页
                  </button>
                  <div className="history-page-numbers">
                    {pageNumbers(currentPage, totalPages).map((item, idx) =>
                      item === '...' ? (
                        <span key={'dots-' + idx} className="page-ellipsis">
                          …
                        </span>
                      ) : (
                        <button
                          key={item}
                          type="button"
                          className="page-num-btn"
                          aria-current={item === currentPage ? 'page' : undefined}
                          disabled={loading}
                          onClick={() => setPage(item)}
                        >
                          {item}
                        </button>
                      ),
                    )}
                  </div>
                  <button
                    type="button"
                    disabled={currentPage >= totalPages || loading}
                    onClick={() => setPage(currentPage + 1)}
                  >
                    下一页
                    <ChevronRight />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label="末页"
                    title="末页"
                    disabled={currentPage >= totalPages || loading}
                    onClick={() => setPage(totalPages)}
                  >
                    <ChevronsRight />
                  </button>
                </div>
              )}
            </footer>
          </>
        ))}

      {selected && (
        <Modal title="回滚链接操作" locked={busy} close={() => setSelected(undefined)}>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void run(async () => {
                const res = await hub<ActionResult>('rollback', { event_id: selected.id })
                if (res.errors.length) throw new Error(res.errors.join('\n'))
                setSelected(undefined)
                await refresh('已回滚链接操作')
              })
            }}
          >
            <div className="modal-body">
              <p>确认撤销「{label(selected.action)}」并还原下列位置的状态？</p>
              <CopyPath text={selected.destination} />
              <Alert>{error}</Alert>
            </div>
            <DialogButtons close={() => setSelected(undefined)} busy={busy} action="确认回滚" danger />
          </form>
        </Modal>
      )}
    </div>
  )
}

export function GitPage() {
  const { git, gitError, refresh } = useHub()
  const { run, busy, error, setError } = useTask()
  const [mode, setMode] = useState<'pull' | 'publish'>()
  const [message, setMessage] = useState('更新资源库和分配清单')
  const close = () => setMode(undefined)
  function open(action: 'pull' | 'publish') {
    setError('')
    setMode(action)
  }
  if (!git) return gitError ? <Alert>{gitError}</Alert> : <Loading />
  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Git 同步</h1>
          <p>通过 origin 同步仓库资源和分配配置。本地路径与安装记录只保留在本机。</p>
        </div>
        <button
          disabled={busy || !git.remote}
          onClick={() =>
            run(async () => {
              await hub('git_fetch')
              await refresh('远端状态已更新')
            })
          }
        >
          <RefreshCw className={busy ? 'spin' : ''} />
          检查远端
        </button>
      </div>
      {!mode && <Alert>{error}</Alert>}
      <div className="git-summary">
        <div className="identity">
          <span className="resource-icon">
            <FolderGit2 />
          </span>
          <div className="flex">
            <strong>{git.remote || '未配置 origin'}</strong>
            <small>
              <GitBranch size={13} /> {git.branch || '无分支'} · {git.head || '尚无提交'}
            </small>
          </div>
        </div>
        <div className="git-counts">
          <span>
            <ArrowUpFromLine />
            领先 {git.ahead} 个提交
          </span>
          <span>
            <ArrowDownToLine />
            落后 {git.behind} 个提交
          </span>
        </div>
        {git.message && <p>{git.message}</p>}
        <div className="buttons">
          <button onClick={() => open('pull')} disabled={busy || !git.can_pull}>
            <ArrowDownToLine />
            拉取更新
          </button>
          <button className="primary" onClick={() => open('publish')} disabled={busy || !git.can_push}>
            <ArrowUpFromLine />
            提交并推送
          </button>
        </div>
      </div>
      <h2 className="section-title">资源变更 · {git.changes.length}</h2>
      {git.other_changes > 0 && (
        <div className="notice">另有 {git.other_changes} 处程序或其他文件变更，请在 Git 中单独处理。</div>
      )}
      {git.changes.length ? (
        <div className="table-panel">
          {git.changes.map((i) => (
            <div className="change" key={i.path}>
              <span className="chip blue">{i.status.trim() === '??' ? '新增' : i.status.trim()}</span>
              <code>{i.path}</code>
            </div>
          ))}
        </div>
      ) : (
        <div className="notice">
          <Check />
          资源库没有待提交的变更
        </div>
      )}
      {mode && (
        <Modal title={mode === 'pull' ? '拉取更新' : '提交并推送'} close={close} locked={busy}>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void run(async () => {
                try {
                  if (mode === 'publish') await hub('git_publish', { message })
                  else await hub('git_pull')
                } catch (err) {
                  await refresh()
                  throw err
                }
                close()
                await refresh(
                  mode === 'pull' ? '已快进更新，可在全局分配或项目管理中同步链接' : '资源已推送',
                )
              })
            }}
          >
            <div className="modal-body">
              <p>
                {mode === 'pull'
                  ? '将快进更新当前分支。已链接的资源内容会立即改变，新增和移除链接可在全局分配或项目管理中同步。'
                  : '将提交 ' +
                    git.changes.length +
                    ' 个资源文件变更，并推送本地待发布的资源提交至 origin/' +
                    git.branch +
                    '。'}
              </p>
              <code>{git.remote}</code>
              {mode === 'publish' && (
                <label>
                  提交说明
                  <input
                    required
                    maxLength={300}
                    value={message}
                    onChange={(e) => setMessage(e.target.value)}
                  />
                </label>
              )}
              <Alert>{error}</Alert>
            </div>
            <DialogButtons close={close} busy={busy} action={mode === 'pull' ? '确认拉取' : '确认推送'} />
          </form>
        </Modal>
      )}
    </>
  )
}

export function Settings() {
  const { data, refresh } = useHub()
  const [homes, setHomes] = useState(() => allToolPaths(data.homes))
  const [projectDirs, setProjectDirs] = useState(() => allToolPaths(data.project_dirs))
  const [activeTool, setActiveTool] = useState<Tool>('codex')
  const { run, error, busy } = useTask()
  const defaultHomes = allToolPaths(data.defaults)
  const defaultProjects = allToolPaths(data.default_project_dirs)
  const resolvedHomes = allToolPaths(
    Object.fromEntries(tools.map((tool) => [tool, effectivePath(homes[tool], defaultHomes[tool])])),
  )
  const resolvedProjects = allToolPaths(
    Object.fromEntries(tools.map((tool) => [tool, effectivePath(projectDirs[tool], defaultProjects[tool])])),
  )
  const sharedGlobal = sharedDirectory(resolvedHomes, activeTool, data.platform)
  const sharedProject = sharedDirectory(resolvedProjects, activeTool, data.platform)
  const changed = (tool: Tool) =>
    resolvedHomes[tool] !== (data.homes[tool] ?? '') ||
    resolvedProjects[tool] !== (data.project_dirs?.[tool] ?? '')
  const changedCount = tools.filter(changed).length
  const toolNote: Partial<Record<Tool, string>> = {
    openclaw:
      'OpenClaw 项目需要加载工作区外的软链时，可能要在客户端 skills.load.allowSymlinkTargets 中配置可信的资源库目录。',
    hermes: 'Hermes 的项目级技能发现依赖项目的信任状态。可信项目可通过 hermes skills trust 确认。',
    workbuddy: 'WorkBuddy 项目目录按其代码开发配置设置，请在桌面客户端技能列表确认此版本支持外部目录软链接。',
  }
  return (
    <div className="settings-workspace">
      <aside className="settings-rail">
        <div className="settings-title">
          <h1>本机设置</h1>
          <small>{tools.length} 个工具</small>
        </div>
        <div className="tool-settings-list" role="group" aria-label="选择配置工具">
          {tools.map((tool) => {
            const complete = !!resolvedHomes[tool] && !!resolvedProjects[tool]
            return (
              <button
                type="button"
                key={tool}
                aria-pressed={tool === activeTool}
                disabled={busy}
                onClick={() => setActiveTool(tool)}
              >
                <span>{toolNames[tool]}</span>
                <small className={changed(tool) ? 'tool-path-changed' : ''}>
                  {changed(tool) ? '未保存' : complete ? '已配置' : '待配置'}
                </small>
              </button>
            )
          })}
        </div>
        <div className="buttons">
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setHomes(defaultHomes)
              setProjectDirs(defaultProjects)
            }}
          >
            恢复所有默认值
          </button>
          {changedCount > 0 && <small role="status">{changedCount} 个工具有未保存修改</small>}
        </div>
      </aside>
      <div className="settings-editor">
        <div className="page-heading">
          <div>
            <h2>{toolNames[activeTool]}</h2>
            <p>目录设置仅保存在这台设备上。</p>
          </div>
          <button className="primary" disabled={busy} type="submit" form="tool-settings-form">
            <Save />
            保存配置
          </button>
        </div>
        <form
          id="tool-settings-form"
          className="settings"
          onSubmit={(e) => {
            e.preventDefault()
            void run(async () => {
              await hub('settings', { ...homes, project_dirs: projectDirs })
              await refresh('本机配置已保存，可在全局分配或项目管理中同步链接')
            })
          }}
        >
          <div className="tool-settings-detail">
            <PathField
              label="全局配置目录"
              disabled={busy}
              value={homes[activeTool]}
              placeholder={defaultHomes[activeTool] || '选择本机工具的配置目录'}
              onChange={(path) => setHomes((current) => ({ ...current, [activeTool]: path }))}
              hint={
                defaultHomes[activeTool]
                  ? '留空时使用默认目录 ' + defaultHomes[activeTool]
                  : '该工具需手动配置全局目录。'
              }
            />
            {resolvedHomes[activeTool] && (
              <div className="tool-path-example">
                <small>全局 Skill 链接位置</small>
                <code>{globalResourcePath(resolvedHomes[activeTool], 'skill', data.platform)}</code>
              </div>
            )}
            <label>
              项目 Skill 相对目录
              <input
                disabled={busy}
                value={projectDirs[activeTool]}
                onChange={(e) => setProjectDirs((current) => ({ ...current, [activeTool]: e.target.value }))}
                placeholder={defaultProjects[activeTool] || '例如 .agents/skills'}
                spellCheck={false}
                autoComplete="off"
                aria-describedby="project-tool-path-hint"
              />
              <small id="project-tool-path-hint">
                {defaultProjects[activeTool]
                  ? '留空时使用 ' + defaultProjects[activeTool]
                  : '该工具需手动配置项目内的 Skill 目录。'}{' '}
                相对于已绑定的项目根目录。
              </small>
            </label>
            {activeTool === 'codex' && (
              <div className="tool-path-example">
                <small>Subagent TOML 链接位置</small>
                {resolvedHomes.codex && (
                  <code>{globalResourcePath(resolvedHomes.codex, 'subagent', data.platform)}</code>
                )}
                <code>.codex/agents/（项目）</code>
              </div>
            )}
            {sharedGlobal.length > 0 && (
              <div className="tool-path-shared">
                全局目录与 {sharedGlobal.map((tool) => toolNames[tool]).join('、')} 共用。
              </div>
            )}
            {sharedProject.length > 0 && (
              <div className="tool-path-shared">
                项目目录与 {sharedProject.map((tool) => toolNames[tool]).join('、')} 共用。
              </div>
            )}
            <button
              type="button"
              disabled={busy}
              className="link reset-tool"
              onClick={() => {
                setHomes((current) => ({ ...current, [activeTool]: defaultHomes[activeTool] }))
                setProjectDirs((current) => ({ ...current, [activeTool]: defaultProjects[activeTool] }))
              }}
            >
              恢复当前工具默认值
            </button>
            <p className="form-hint">
              共用目录内的同一 Skill 只创建一次链接，保留任一工具的分配时链接会继续使用。
            </p>
            {toolNote[activeTool] && <p className="form-hint">{toolNote[activeTool]}</p>}
          </div>
          <Alert>{error}</Alert>
        </form>
        <section className="device-storage">
          <h2>本机存储</h2>
          <div>
            <small>仓库根目录</small>
            <CopyPath text={data.root} directory={data.root} />
            <div className="workspace-actions">
              <WorkspaceChooser switching disabled={busy} />
            </div>
          </div>
          <div>
            <small>设备路径与安装记录</small>
            <code>.local/device.toml · .local/state.sqlite</code>
          </div>
          {data.platform === 'Windows' && <p>Windows 需要开启开发者模式或拥有创建符号链接的权限。</p>}
        </section>
      </div>
    </div>
  )
}
