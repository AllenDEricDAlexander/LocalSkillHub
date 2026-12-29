import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  Check,
  Copy,
  FileClock,
  GitBranch,
  RefreshCw,
  Save,
} from 'lucide-react'
import {
  copyText,
  hub,
  actionLabels,
  errorText,
  time,
  linkedToolNames,
  linkTools,
  toolNames,
  tools,
  type ActionResult,
  type Tool,
  type HistoryFacets,
  type HistoryPageResponse,
  type HistoryRow,
  type LinkRow,
  type Project,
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
  PaginationBar,
  PathField,
  SearchBox,
  Select,
  WorkspaceChooser,
  useTask,
} from './ui'

const actionText = (key: string) =>
  ({ rollback: '历史回滚', merge: '合并资源' })[key as 'rollback' | 'merge'] ||
  actionLabels[key as LinkRow['action']] ||
  key

function auditTime(iso: string, includeSeconds = false) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const pad = (n: number) => String(n).padStart(2, '0')
  const base = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  return includeSeconds ? `${base}:${pad(d.getSeconds())}` : base
}

function truncateMiddlePath(path: string, maxLen = 56) {
  if (!path || path.length <= maxLen) return path
  const head = Math.ceil((maxLen - 1) * 0.42)
  const tail = maxLen - 1 - head
  return `${path.slice(0, head)}…${path.slice(path.length - tail)}`
}

function actionDotTone(action: string, status: 'success' | 'error') {
  if (status === 'error') return 'error'
  if (action === 'remove' || action === 'rollback') return 'neutral'
  if (action === 'adopt') return 'warn'
  return 'ok'
}

function gitStatusInfo(raw: string) {
  const code = raw.trim()
  if (code === '??' || code === 'A') return { label: '新增', tone: 'ok' }
  if (code === 'D') return { label: '移除', tone: 'error' }
  if (code === 'R') return { label: '重命名', tone: 'info' }
  return { label: '修改', tone: 'info' }
}

function gitChangeFileLabel(rawPath: string) {
  const normalized = rawPath.trim().replace(/\\/g, '/')
  if (normalized === 'targets/devices.toml') return '多设备 MAC 路径绑定'
  if (normalized === 'targets/global.toml') return '全局分配清单'
  if (normalized.startsWith('targets/') && normalized.endsWith('.toml')) return '项目分配清单'
  return ''
}

function isAbsoluteFilePath(value: string) {
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value)
}

type EventAIExtra = {
  resolvedSource?: string
  resolvedBackup?: string
  targetPath?: string | null
  effectiveDir?: string
}

function buildEventAIRecord(
  row: HistoryRow,
  targetNames: ReadonlyMap<string, string>,
  root: string,
  extra?: EventAIExtra,
) {
  const friendlyTarget = targetNames.get(row.target_id) || row.target_id
  const targetLabel =
    friendlyTarget && friendlyTarget !== row.target_id
      ? `${row.target_id} (${friendlyTarget})`
      : row.target_id
  const primaryToolName = row.tool ? toolNames[row.tool] || row.tool : ''
  const sharedToolsSuffix =
    row.tools && row.tools.length > 1
      ? ` [共用目录: ${row.tools.map((t) => `${t} (${toolNames[t] || t})`).join(', ')}]`
      : ''
  const toolLabel = row.tool ? `${row.tool} (${primaryToolName})${sharedToolsSuffix}` : ''

  const source = (extra?.resolvedSource ?? row.source ?? '').trim()
  const beforeSource = (row.before_source ?? '').trim()
  const backupPath = (
    extra?.resolvedBackup ??
    row.backup_path ??
    (row.action === 'adopt' && row.status === 'success' && isAbsoluteFilePath(row.message)
      ? row.message
      : '')
  ).trim()

  const record: Record<string, unknown> = {
    workspace_root: root,
    event_id: row.id,
    time: row.created_at,
    action: `${row.action} (${actionText(row.action)})`,
    status: row.status,
    asset_id: row.asset_id,
    target: targetLabel,
  }
  if (extra?.targetPath) record.target_path = extra.targetPath
  record.tool = toolLabel
  if (extra?.effectiveDir) record.effective_dir = extra.effectiveDir
  if (source) record.source = source
  if (beforeSource) record.before_source = beforeSource
  record.destination = row.destination
  if (backupPath) record.backup_path = backupPath
  record.message = row.message && row.message !== backupPath ? row.message : ''
  return record
}

function reverseOperationHint(
  row: HistoryRow,
  hasBeforeSource: boolean,
  hasBackup: boolean,
): string {
  if (row.status === 'error') {
    return '该操作执行失败，请结合 message、source 与 destination 排查目标路径是否存在非软连接冲突、权限限制或源目录缺失。'
  }
  if (row.action === 'create') {
    return '如需撤销此次创建链接：先确认 destination 当前是指向 source 的软连接，再仅移除软连接 destination（切勿删除 source 资源库原目录）。'
  }
  if (row.action === 'remove') {
    return '如需恢复此次移除的链接：确认 source 存在且 destination 未被占用后，重新创建从 destination 指向 source 的软连接。'
  }
  if (row.action === 'relink') {
    return hasBeforeSource
      ? '如需撤销此次重建链接：确认 before_source 存在后，将 destination 软连接重新切回指向 before_source。'
      : '如需撤销此次重建链接：请先核对变更前源路径，再调整 destination 软连接指向。'
  }
  if (row.action === 'adopt') {
    return hasBackup
      ? '如需撤销此次接管原件：确认 backup_path 备份完整后，移除 destination 软连接并将 backup_path 还原回 destination。'
      : '如需撤销此次接管原件：请先确认原件备份路径，移除 destination 软连接后再还原原件。'
  }
  return '请先核对磁盘上 source 与 destination 的当前实际状态，再执行对应反向软连接操作。'
}

export function formatEventForAI(
  row: HistoryRow,
  targetNames: ReadonlyMap<string, string>,
  root: string,
  extra?: EventAIExtra,
): string {
  const record = buildEventAIRecord(row, targetNames, root, extra)
  const hint = reverseOperationHint(row, Boolean(record.before_source), Boolean(record.backup_path))
  return [
    `# LocalSkillHub 操作诊断记录 #${row.id}`,
    `- AI 分析与反向操作提示: ${hint}`,
    '',
    '```json',
    JSON.stringify(record, null, 2),
    '```',
  ].join('\n')
}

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
    if ((params.status === 'success' || params.status === 'error') && r.status !== params.status) {
      return false
    }
    if (
      q &&
      !`${r.asset_id} ${r.destination} ${r.source || ''} ${r.before_source || ''} ${r.backup_path || ''} ${r.message} ${r.target_id}`
        .toLowerCase()
        .includes(q)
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

export function HistoryPage() {
  const { data, notify } = useHub()
  const { error, setError } = useTask()
  const [response, setResponse] = useState<HistoryPageResponse>()
  const [loading, setLoading] = useState(true)
  const [reloadTick, setReloadTick] = useState(0)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState<number>(() => {
    const saved = Number(storageGet('lsh-history-size') || 0)
    return [10, 15, 30, 50, 100].includes(saved) ? saved : 15
  })
  const [targetId, setTargetId] = useState('')
  const [tool, setTool] = useState('')
  const [action, setAction] = useState('')
  const [status, setStatus] = useState<'' | 'success' | 'error'>('')
  const [query, setQuery] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [selected, setSelected] = useState<HistoryRow>()
  const [copiedToken, setCopiedToken] = useState<string>()
  const copyTimerRef = useRef<number | undefined>(undefined)

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
    }
  }, [])

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query), 160)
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
  }, [data, reloadTick, page, pageSize, targetId, tool, action, status, debouncedQuery])

  const targetById = useMemo(
    () => new Map<string, Project>(data.targets.map((t) => [t.id, t])),
    [data.targets],
  )
  const targetNames = useMemo(
    () =>
      new Map<string, string>([
        ['global', '全局'],
        ...data.targets.map((t): [string, string] => [t.id, t.id === 'global' ? '全局' : t.name]),
      ]),
    [data.targets],
  )
  const assetById = useMemo(
    () => new Map(data.assets.map((a) => [a.id, a])),
    [data.assets],
  )

  function resolveRowSource(r: HistoryRow): string {
    if (r.source) return r.source
    const asset = assetById.get(r.asset_id)
    if (!asset?.source) return ''
    if (isAbsoluteFilePath(asset.source)) return asset.source
    if (!data.root) return asset.source
    const sep = data.platform === 'Windows' ? '\\' : '/'
    const rel = data.platform === 'Windows' ? asset.source.replace(/\//g, '\\') : asset.source
    return data.root.replace(/[/\\]+$/, '') + sep + rel
  }

  function resolveRowBackup(r: HistoryRow): string {
    if (r.backup_path) return r.backup_path
    if (r.action === 'adopt' && r.status === 'success' && isAbsoluteFilePath(r.message)) {
      return r.message
    }
    return ''
  }

  function formatHistoryScope(r: HistoryRow): {
    primary: string
    directory: string
    tooltip: string
    effectiveDir: string
    toolLabel: string
  } {
    const friendlyTarget = targetNames.get(r.target_id) || r.target_id
    const toolLabel = r.tool ? linkedToolNames(r) : ''
    const primary = toolLabel ? `${friendlyTarget} · ${toolLabel}` : friendlyTarget

    if (r.target_id === 'global') {
      const home = r.tool ? data.homes[r.tool] : ''
      const effectiveDir = home
        ? globalResourcePath(
            home,
            r.asset_id.startsWith('subagent/') ? 'subagent' : 'skill',
            data.platform,
          )
        : ''
      return {
        primary,
        directory: effectiveDir ? truncateMiddlePath(effectiveDir, 30) : '',
        tooltip: effectiveDir ? `${primary} (${effectiveDir})` : primary,
        effectiveDir,
        toolLabel,
      }
    }

    if (r.asset_id.startsWith('subagent/') && r.tool === 'codex') {
      return {
        primary: `${friendlyTarget} · Codex`,
        directory: '.codex/agents',
        tooltip: `${friendlyTarget} · Codex (.codex/agents)`,
        effectiveDir: '.codex/agents',
        toolLabel: 'Codex',
      }
    }

    const projDir = r.tool
      ? (data.project_dirs?.[r.tool] || data.default_project_dirs?.[r.tool] || '')
          .trim()
          .replace(/[/\\]+$/, '')
          .replace(/\\/g, '/')
      : ''
    return {
      primary,
      directory: projDir,
      tooltip: projDir ? `${primary} (${projDir})` : primary,
      effectiveDir: projDir,
      toolLabel,
    }
  }

  function rowAIExtra(r: HistoryRow): EventAIExtra {
    const scope = formatHistoryScope(r)
    return {
      resolvedSource: resolveRowSource(r),
      resolvedBackup: resolveRowBackup(r),
      targetPath: targetById.get(r.target_id)?.path ?? null,
      effectiveDir: scope.effectiveDir,
    }
  }

  function formatSingleRowForAI(r: HistoryRow): string {
    return formatEventForAI(r, targetNames, data.root, rowAIExtra(r))
  }

  function formatPageRowsForAI(rows: HistoryRow[]): string {
    const records = rows.map((r) => buildEventAIRecord(r, targetNames, data.root, rowAIExtra(r)))
    return [
      `# LocalSkillHub 操作记录 AI 诊断上下文（当前页 ${rows.length} 条）`,
      `- workspace_root: \`${data.root}\``,
      `- platform: \`${data.platform}\``,
      `- 导出范围: 当前页 ${rows.length} 条记录（第 ${currentPage} 页 / 当前共 ${total} 条）`,
      '- AI 反向操作参考: `create` → 确认后仅移除 `destination` 软连接（勿删 `source`）；`remove` → 将 `destination` 重新软连接到 `source`；`relink` → 将 `destination` 软连接切回 `before_source`；`adopt` → 移除 `destination` 软连接并将 `backup_path` 还原回 `destination`。执行前请先核对当前磁盘状态。',
      '',
      '```json',
      JSON.stringify(records, null, 2),
      '```',
    ].join('\n')
  }

  async function handleCopyForAi(text: string, token: string, toastMessage?: string) {
    if (!text) return
    try {
      await copyText(text)
      setCopiedToken(token)
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => setCopiedToken(undefined), 2000)
      if (toastMessage) notify(toastMessage)
    } catch (e) {
      setError(errorText(e))
    }
  }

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
  const total = response?.total ?? 0
  const allTotal = facets?.total ?? 0
  const successCount = facets?.statuses.success ?? 0
  const errorCount = facets?.statuses.error ?? 0
  const currentPage = response?.page ?? 1
  const pageItems = response?.items ?? []

  function resetFilters() {
    setTargetId('')
    setTool('')
    setAction('')
    setStatus('')
    setQuery('')
    setDebouncedQuery('')
    setPage(1)
  }

  const selectedSource = selected ? resolveRowSource(selected) : ''
  const selectedBackup = selected ? resolveRowBackup(selected) : ''
  const selectedScope = selected ? formatHistoryScope(selected) : undefined
  const selectedAiBlock = selected ? formatSingleRowForAI(selected) : ''

  return (
    <div className="history-workbench">
      {/* 1-Row Compact Topbar */}
      <header className="mgmt-topbar">
        <div className="mgmt-topbar-left">
          <h1>操作记录</h1>
          <div className="mgmt-topbar-metrics" aria-label="记录统计">
            <span>
              共 <strong>{allTotal.toLocaleString()}</strong> 条
            </span>
            <i aria-hidden="true" />
            <span>
              成功 <strong>{successCount.toLocaleString()}</strong> 条
            </span>
            <i aria-hidden="true" />
            <span className={errorCount > 0 ? 'metric-err' : undefined}>
              失败 <strong>{errorCount.toLocaleString()}</strong> 条
            </span>
            {hasFilters && (
              <>
                <i aria-hidden="true" />
                <span className="metric-active">
                  筛选 <strong>{total.toLocaleString()}</strong> 条
                </span>
              </>
            )}
          </div>
        </div>

        <div className="mgmt-topbar-right">
          <button
            type="button"
            className={'mgmt-compact-btn' + (copiedToken === 'page' ? ' is-copied' : '')}
            disabled={loading || pageItems.length === 0}
            title="复制当前页记录的结构化路径与上下文，直接粘贴给 AI 分析或执行反向恢复"
            onClick={() =>
              void handleCopyForAi(
                formatPageRowsForAI(pageItems),
                'page',
                `已复制 ${pageItems.length} 条记录`,
              )
            }
          >
            {copiedToken === 'page' ? <Check size={14} /> : <Copy size={14} />}
            <span>
              {copiedToken === 'page'
                ? `已复制 ${pageItems.length} 条记录`
                : '复制当前页给 AI 分析'}
            </span>
          </button>
          <button
            type="button"
            className="mgmt-compact-btn"
            disabled={loading}
            onClick={() => {
              setError('')
              setReloadTick((n) => n + 1)
            }}
          >
            <RefreshCw size={14} className={loading ? 'spin' : ''} />
            <span>刷新</span>
          </button>
        </div>
      </header>

      {/* 1-Row Multi-Dimensional Filter Bar */}
      <div className="history-filter-bar" role="group" aria-label="操作记录筛选">
        <SearchBox
          value={query}
          set={(v) => {
            setQuery(v)
            setPage(1)
          }}
          placeholder="搜索资源 ID、源/目标路径、说明…"
        />

        <div className="segments compact-seg" role="group" aria-label="记录状态筛选">
          <button
            type="button"
            aria-pressed={status === ''}
            onClick={() => {
              setStatus('')
              setPage(1)
            }}
          >
            全部{facets ? ` (${allTotal})` : ''}
          </button>
          <button
            type="button"
            aria-pressed={status === 'success'}
            onClick={() => {
              setStatus('success')
              setPage(1)
            }}
          >
            成功{facets ? ` (${successCount})` : ''}
          </button>
          <button
            type="button"
            aria-pressed={status === 'error'}
            onClick={() => {
              setStatus('error')
              setPage(1)
            }}
          >
            失败{facets ? ` (${errorCount})` : ''}
          </button>
        </div>

        <Select
          label="按目标筛选"
          value={targetId}
          onChange={(v) => {
            setTargetId(v)
            setPage(1)
          }}
        >
          <option value="">全部目标</option>
          {targetOptions.map(([id, cnt]) => (
            <option key={id} value={id}>
              {targetNames.get(id) || id} ({cnt})
            </option>
          ))}
        </Select>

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

        <Select
          label="按动作筛选"
          value={action}
          onChange={(v) => {
            setAction(v)
            setPage(1)
          }}
        >
          <option value="">全部动作</option>
          {actionOptions.map(([act, cnt]) => (
            <option key={act} value={act}>
              {actionText(act)} ({cnt})
            </option>
          ))}
        </Select>

        {hasFilters && (
          <button type="button" className="link history-reset-btn" onClick={resetFilters}>
            重置
          </button>
        )}
      </div>

      {!selected && error && (
        <div className="mgmt-alert-strip">
          <Alert>{error}</Alert>
        </div>
      )}

      {/* Inner-Scrolling AI Diagnostic Audit Table */}
      <div className="history-table-viewport">
        {!response && loading && !error ? (
          <Loading />
        ) : response && !response.items.length ? (
          <Empty
            icon={<FileClock />}
            title={hasFilters ? '没有符合筛选条件的操作记录' : '暂无操作记录'}
            description={
              hasFilters
                ? '可调整状态、目标、工具或搜索关键词查看其他审计记录。'
                : '在全局分配或项目管理中执行链接同步后，本机软连接创建、重建、接管与移除记录会显示在此处，可一键复制给 AI 分析或反向恢复。'
            }
          >
            {hasFilters && (
              <button type="button" onClick={resetFilters}>
                重置筛选条件
              </button>
            )}
          </Empty>
        ) : (
          response && (
            <table className="history-table">
              <thead>
                <tr>
                  <th scope="col" className="col-time">
                    时间
                  </th>
                  <th scope="col" className="col-action">
                    动作与状态
                  </th>
                  <th scope="col" className="col-asset">
                    资源 ID
                  </th>
                  <th scope="col" className="col-scope">
                    作用域
                  </th>
                  <th scope="col" className="col-path">
                    路径变更（源 → 目标软连接）
                  </th>
                  <th scope="col" className="col-op">
                    复制
                  </th>
                </tr>
              </thead>
              <tbody>
                {response.items.map((r) => {
                  const assetName = assetById.get(r.asset_id)?.name
                  const scope = formatHistoryScope(r)
                  const rowSource = resolveRowSource(r)
                  const rowBackup = resolveRowBackup(r)
                  const dotTone = actionDotTone(r.action, r.status)
                  const destDisplay = r.destination
                    ? truncateMiddlePath(r.destination, 58)
                    : r.message || '—'
                  const rowToken = 'row:' + r.id
                  const rowCopied = copiedToken === rowToken

                  let subInfo = ''
                  if (r.status === 'error' && r.message) {
                    subInfo = `错误: ${r.message}`
                  } else if (r.before_source) {
                    const shortRepoSource = (p: string) => {
                      const idx = p.lastIndexOf('/library/')
                      if (idx > 0) {
                        const prefix = p.slice(0, idx)
                        const repoFolder = prefix.slice(prefix.lastIndexOf('/') + 1)
                        return `${repoFolder}${p.slice(idx)}`
                      }
                      return truncateMiddlePath(p, 32)
                    }
                    subInfo = `变更源: ${truncateMiddlePath(shortRepoSource(r.before_source), 34)} → ${truncateMiddlePath(shortRepoSource(rowSource || '当前源'), 34)}`
                  } else if (rowBackup) {
                    subInfo = rowSource
                      ? `源: ${truncateMiddlePath(rowSource, 28)} · 备份: ${truncateMiddlePath(rowBackup, 24)}`
                      : `原件备份: ${truncateMiddlePath(rowBackup, 48)}`
                  } else if (rowSource) {
                    subInfo = `源: ${truncateMiddlePath(rowSource, 52)}`
                  } else if (r.message) {
                    subInfo = r.message
                  }

                  const pathTooltip = [
                    r.destination ? `目标软连接: ${r.destination}` : '',
                    rowSource ? `源路径: ${rowSource}` : '',
                    r.before_source ? `变更前源路径: ${r.before_source}` : '',
                    rowBackup ? `备份路径: ${rowBackup}` : '',
                    r.message && r.message !== rowBackup ? `说明: ${r.message}` : '',
                  ]
                    .filter(Boolean)
                    .join('\n')

                  return (
                    <tr
                      key={r.id}
                      className={'history-row' + (r.status === 'error' ? ' is-error' : '')}
                      tabIndex={0}
                      onClick={() => {
                        setError('')
                        setSelected(r)
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          setError('')
                          setSelected(r)
                        }
                      }}
                    >
                      <td className="col-time" title={`#${r.id} · ${time(r.created_at)}`}>
                        <code>{auditTime(r.created_at, true)}</code>
                      </td>
                      <td className="col-action">
                        <span className="audit-action-cell">
                          <i className={`status-dot ${dotTone}`} aria-hidden="true" />
                          <span>{actionText(r.action)}</span>
                          {r.status === 'error' && <em className="audit-err-tag">失败</em>}
                        </span>
                      </td>
                      <td
                        className="col-asset"
                        title={assetName ? `${r.asset_id} · ${assetName}` : r.asset_id}
                      >
                        <div className="audit-cell-stack">
                          <code className="audit-asset-id">{r.asset_id}</code>
                          {assetName && <small className="audit-cell-sub">{assetName}</small>}
                        </div>
                      </td>
                      <td className="col-scope" title={scope.tooltip}>
                        <div className="audit-cell-stack">
                          <span className="audit-scope-primary">{scope.primary}</span>
                          {scope.directory && (
                            <small className="audit-cell-sub is-mono">{scope.directory}</small>
                          )}
                        </div>
                      </td>
                      <td className="col-path" title={pathTooltip}>
                        <div className="audit-path-stack">
                          {r.destination ? (
                            <code className="audit-path-code">{destDisplay}</code>
                          ) : (
                            <span className="audit-note-text">{r.message || '—'}</span>
                          )}
                          {subInfo && (
                            <small
                              className={
                                'audit-path-sub' + (r.status === 'error' ? ' is-error' : '')
                              }
                            >
                              {subInfo}
                            </small>
                          )}
                        </div>
                      </td>
                      <td className="col-op" onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          className={'audit-op-btn copy' + (rowCopied ? ' is-copied' : '')}
                          aria-label={`复制记录 #${r.id} 给 AI 分析`}
                          title="复制此条操作的完整路径与上下文给 AI 分析"
                          onClick={(e) => {
                            e.stopPropagation()
                            void handleCopyForAi(formatSingleRowForAI(r), rowToken)
                          }}
                        >
                          {rowCopied ? <Check size={12} /> : <Copy size={12} />}
                          <span>{rowCopied ? '已复制' : '复制'}</span>
                        </button>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          )
        )}
      </div>

      {/* Pinned Bottom PaginationBar */}
      {response && total > 0 && (
        <PaginationBar
          total={total}
          page={currentPage}
          pageSize={pageSize}
          pageSizes={[10, 15, 30, 50, 100]}
          unit="条"
          disabled={loading}
          onPageChange={setPage}
          onPageSizeChange={(nextSize) => {
            setPageSize(nextSize)
            setPage(1)
            storageSet('lsh-history-size', String(nextSize))
          }}
        />
      )}

      {selected && (
        <Modal title="操作诊断详情（供 AI 分析）" close={() => setSelected(undefined)} wide>
          <div className="modal-body audit-detail-modal">
            <div className="audit-modal-toolbar">
              <div className="audit-modal-summary">
                <i
                  className={`status-dot ${actionDotTone(selected.action, selected.status)}`}
                  aria-hidden="true"
                />
                <strong>{actionText(selected.action)}</strong>
                <code className="muted-code">#{selected.id}</code>
                <span className="kv-sep">·</span>
                <span>{auditTime(selected.created_at, true)}</span>
                <span className="kv-sep">·</span>
                <span className={selected.status === 'error' ? 'audit-status-err' : undefined}>
                  {selected.status === 'success' ? '执行成功' : '执行失败'}
                </span>
              </div>
              <button
                type="button"
                className={
                  'primary mgmt-compact-btn' + (copiedToken === 'modal' ? ' is-copied-solid' : '')
                }
                onClick={() =>
                  void handleCopyForAi(
                    selectedAiBlock,
                    'modal',
                    `已复制事件 #${selected.id} 完整 AI 诊断信息`,
                  )
                }
              >
                {copiedToken === 'modal' ? <Check size={14} /> : <Copy size={14} />}
                <span>
                  {copiedToken === 'modal' ? '已复制完整 AI 诊断信息' : '复制完整 AI 诊断信息'}
                </span>
              </button>
            </div>

            <dl className="audit-detail-grid">
              <div>
                <dt>资源 ID</dt>
                <dd>
                  <code>{selected.asset_id}</code>
                  {assetById.get(selected.asset_id)?.name &&
                    assetById.get(selected.asset_id)?.name !== selected.asset_id && (
                      <span className="audit-friendly-name">
                        （{assetById.get(selected.asset_id)!.name}）
                      </span>
                    )}
                </dd>
              </div>
              <div>
                <dt>作用域与工具</dt>
                <dd>
                  {selectedScope?.primary}
                  {selected.tool && (
                    <code className="muted-code">
                      {' '}
                      ({selected.target_id} / {selected.tool})
                    </code>
                  )}
                </dd>
              </div>
            </dl>

            {selected.destination && (
              <div className="audit-detail-block">
                <small>目标软连接路径</small>
                <CopyPath text={selected.destination} />
              </div>
            )}

            {selectedSource && (
              <div className="audit-detail-block">
                <small>资源源路径</small>
                <CopyPath text={selectedSource} />
              </div>
            )}

            {selected.before_source && (
              <div className="audit-detail-block">
                <small>变更前源路径</small>
                <CopyPath text={selected.before_source} />
              </div>
            )}

            {selectedBackup && (
              <div className="audit-detail-block">
                <small>原件备份路径</small>
                <CopyPath text={selectedBackup} />
              </div>
            )}

            {selected.message && selected.message !== selectedBackup && (
              <div className="audit-detail-block">
                <small>{selected.status === 'error' ? '错误诊断信息' : '执行说明'}</small>
                {isAbsoluteFilePath(selected.message) ? (
                  <CopyPath text={selected.message} />
                ) : (
                  <div
                    className={
                      'audit-msg-box' + (selected.status === 'error' ? ' is-error' : '')
                    }
                  >
                    {selected.message}
                  </div>
                )}
              </div>
            )}

            <div className="audit-detail-block">
              <div className="audit-ai-head">
                <small>AI 诊断与反向恢复上下文预览（Markdown / JSON）</small>
              </div>
              <pre className="audit-ai-pre">
                <code>{selectedAiBlock}</code>
              </pre>
            </div>

            <Alert>{error}</Alert>
          </div>
          <footer className="actions">
            <button type="button" onClick={() => setSelected(undefined)}>
              关闭
            </button>
          </footer>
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

  return (
    <div className="git-workbench">
      {/* 1-Row Compact Workbench Topbar */}
      <header className="mgmt-topbar">
        <div className="mgmt-topbar-left">
          <h1>Git 同步</h1>
          {git && (
            <div className="mgmt-topbar-metrics" aria-label="仓库同步状态">
              <span>
                <GitBranch size={13} /> <strong>{git.branch || '未初始化'}</strong>
              </span>
              <i aria-hidden="true" />
              <span>
                领先 <strong>{git.ahead}</strong>
              </span>
              <i aria-hidden="true" />
              <span>
                落后 <strong>{git.behind}</strong>
              </span>
              <i aria-hidden="true" />
              <span>
                待提交 <strong>{git.changes.length}</strong>
              </span>
            </div>
          )}
        </div>

        {git && (
          <div className="mgmt-topbar-right">
            <button
              type="button"
              className="mgmt-compact-btn"
              disabled={busy || !git.remote}
              onClick={() =>
                run(async () => {
                  await hub('git_fetch')
                  await refresh('远端状态已更新')
                })
              }
            >
              <RefreshCw size={14} className={busy ? 'spin' : ''} />
              <span>检查远端</span>
            </button>
            <button
              type="button"
              className="mgmt-compact-btn"
              onClick={() => open('pull')}
              disabled={busy || !git.can_pull}
            >
              <ArrowDownToLine size={14} />
              <span>拉取更新</span>
            </button>
            <button
              type="button"
              className="primary mgmt-compact-btn"
              onClick={() => open('publish')}
              disabled={busy || !git.can_push}
            >
              <ArrowUpFromLine size={14} />
              <span>提交并推送</span>
            </button>
          </div>
        )}
      </header>

      {/* Inner-Scrollable Content Body */}
      <div className="git-body">
        {!git ? (
          gitError ? (
            <div className="git-inner-pad">
              <Alert>{gitError}</Alert>
            </div>
          ) : (
            <Loading />
          )
        ) : (
          <div className="git-sections">
            {!mode && error && <Alert>{error}</Alert>}

            {/* Swiss Hairline Definition Table for Remote & Branch State */}
            <section className="swiss-section" aria-label="远端与分支信息">
              <div className="swiss-section-head">
                <h2>远端与分支状态</h2>
                <small>仅同步 library 与 targets 清单；本机 .local 状态不同步</small>
              </div>
              <dl className="swiss-kv-list">
                <div className="swiss-kv-row">
                  <dt>远端仓库 (origin)</dt>
                  <dd>
                    <code>{git.remote || '未配置 origin'}</code>
                  </dd>
                </div>
                <div className="swiss-kv-row">
                  <dt>当前分支与提交</dt>
                  <dd>
                    <code>{git.branch || '无分支'}</code>
                    <span className="kv-sep">·</span>
                    <code>{git.head || '尚无提交'}</code>
                    {git.upstream && (
                      <>
                        <span className="kv-sep">→</span>
                        <code className="muted-code">{git.upstream}</code>
                      </>
                    )}
                  </dd>
                </div>
                {git.message && (
                  <div className="swiss-kv-row">
                    <dt>最新状态说明</dt>
                    <dd>{git.message}</dd>
                  </div>
                )}
              </dl>
            </section>

            {/* Pending Resource Changes Hairline Table */}
            <section className="swiss-section" aria-label="资源变更清单">
              <div className="swiss-section-head">
                <h2>待提交资源变更 ({git.changes.length})</h2>
                {git.other_changes > 0 && (
                  <small className="git-other-note">
                    另有 {git.other_changes} 处非资源库文件变更，请在 Git 客户端单独处理
                  </small>
                )}
              </div>

              {git.changes.length > 0 ? (
                <table className="swiss-hairline-table">
                  <thead>
                    <tr>
                      <th scope="col" className="col-git-status">
                        状态
                      </th>
                      <th scope="col">文件路径</th>
                    </tr>
                  </thead>
                  <tbody>
                    {git.changes.map((item) => {
                      const info = gitStatusInfo(item.status)
                      const fileTag = gitChangeFileLabel(item.path)
                      return (
                        <tr key={item.path}>
                          <td className="col-git-status">
                            <span className="audit-action-cell">
                              <i className={`status-dot ${info.tone}`} aria-hidden="true" />
                              <span>{info.label}</span>
                            </span>
                          </td>
                          <td>
                            <div className="git-change-path-cell">
                              <code>{item.path}</code>
                              {fileTag && <span className="git-change-kind-badge">{fileTag}</span>}
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              ) : (
                <div className="git-clean-line" role="status">
                  <Check size={15} />
                  <span>工作区干净，资源库与分配清单没有待提交变更</span>
                </div>
              )}
            </section>
          </div>
        )}
      </div>

      {git && mode && (
        <Modal title={mode === 'pull' ? '拉取更新' : '提交并推送'} close={close} locked={busy}>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void run(async () => {
                let pullAutoSynced = 0
                try {
                  if (mode === 'publish') {
                    await hub('git_publish', { message })
                  } else {
                    const pullRes = await hub<{ auto_synced?: number; applied?: number } | null>(
                      'git_pull',
                    )
                    if (pullRes && typeof pullRes === 'object') {
                      pullAutoSynced = Number(pullRes.auto_synced ?? pullRes.applied ?? 0) || 0
                    }
                  }
                } catch (err) {
                  await refresh()
                  throw err
                }
                close()
                if (mode === 'publish') {
                  await refresh('资源已推送')
                  return
                }
                if (pullAutoSynced > 0) {
                  await refresh(`已拉取远端更新，并自动同步本机 ${pullAutoSynced} 条软连接`)
                  return
                }
                const latest = await refresh()
                if (latest?.current_device) {
                  const hasAdopt = latest.plan.some((r) => r.action === 'adopt')
                  const safeRows = latest.plan.filter(
                    (r) =>
                      r.action === 'create' || r.action === 'relink' || r.action === 'remove',
                  )
                  if (safeRows.length > 0 && !hasAdopt) {
                    const applyRes = await hub<ActionResult>('apply', {
                      revision: latest.revision,
                      keys: safeRows.map((r) => r.key),
                    })
                    if (applyRes.applied > 0) {
                      await refresh(`已拉取远端更新，并自动同步本机 ${applyRes.applied} 条软连接`)
                      return
                    }
                  }
                }
                await refresh('已快进更新，可在全局分配或项目管理中同步链接')
              })
            }}
          >
            <div className="modal-body">
              <p>
                {mode === 'pull'
                  ? '将快进更新当前分支。已链接的资源内容会立即更新，新增和移除链接可在全局分配或项目管理中同步。'
                  : `将提交 ${git.changes.length} 个资源文件变更，并推送本地待发布提交至 origin/${git.branch}。`}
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
    </div>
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
    Object.fromEntries(
      tools.map((tool) => [tool, effectivePath(projectDirs[tool], defaultProjects[tool])]),
    ),
  )

  const sharedGlobal = sharedDirectory(resolvedHomes, activeTool, data.platform)
  const sharedProject = sharedDirectory(resolvedProjects, activeTool, data.platform)
  const changed = (tool: Tool) =>
    resolvedHomes[tool] !== (data.homes[tool] ?? '') ||
    resolvedProjects[tool] !== (data.project_dirs?.[tool] ?? '')
  const changedCount = tools.filter(changed).length
  const configuredCount = tools.filter((t) => !!resolvedHomes[t] && !!resolvedProjects[t]).length

  const toolNote: Partial<Record<Tool, string>> = {
    openclaw:
      'OpenClaw 项目需要加载工作区外的软链时，可能要在客户端 skills.load.allowSymlinkTargets 中配置可信的资源库目录。',
    hermes: 'Hermes 的项目级技能发现依赖项目的信任状态。可信项目可通过 hermes skills trust 确认。',
    workbuddy:
      'WorkBuddy 项目目录按其代码开发配置设置，请在桌面客户端技能列表确认此版本支持外部目录软链接。',
  }

  return (
    <div className="settings-workbench">
      {/* 1-Row Compact Workbench Topbar */}
      <header className="mgmt-topbar">
        <div className="mgmt-topbar-left">
          <h1>本机设置</h1>
          <div className="mgmt-topbar-metrics">
            <span>{tools.length} 个工具</span>
            <i aria-hidden="true" />
            <span>
              已配置 <strong>{configuredCount}</strong>
            </span>
            {changedCount > 0 && (
              <>
                <i aria-hidden="true" />
                <span className="metric-active" role="status">
                  未保存修改 <strong>{changedCount}</strong>
                </span>
              </>
            )}
          </div>
        </div>

        <div className="mgmt-topbar-right">
          <button
            type="button"
            className="mgmt-compact-btn"
            disabled={busy}
            onClick={() => {
              setHomes(defaultHomes)
              setProjectDirs(defaultProjects)
            }}
          >
            恢复所有默认值
          </button>
          <button
            className="primary mgmt-compact-btn"
            disabled={busy}
            type="submit"
            form="tool-settings-form"
          >
            <Save size={14} />
            <span>保存配置</span>
          </button>
        </div>
      </header>

      {/* Two-Column Swiss Settings Body */}
      <div className="settings-body">
        <aside className="settings-rail" aria-label="工具配置列表">
          <div className="tool-settings-list" role="group" aria-label="选择配置工具">
            {tools.map((tool) => {
              const complete = !!resolvedHomes[tool] && !!resolvedProjects[tool]
              const isChanged = changed(tool)
              const dotClass = isChanged ? 'info' : complete ? 'ok' : 'neutral'
              return (
                <button
                  type="button"
                  key={tool}
                  aria-pressed={tool === activeTool}
                  disabled={busy}
                  onClick={() => setActiveTool(tool)}
                >
                  <span className="settings-tool-name">{toolNames[tool]}</span>
                  <small className={isChanged ? 'tool-path-changed' : ''}>
                    <i className={`status-dot ${dotClass}`} aria-hidden="true" />
                    {isChanged ? '未保存' : complete ? '已配置' : '待配置'}
                  </small>
                </button>
              )
            })}
          </div>
        </aside>

        <div className="settings-main">
          <div className="settings-sections">
            <form
              id="tool-settings-form"
              className="swiss-section"
              onSubmit={(e) => {
                e.preventDefault()
                void run(async () => {
                  await hub('settings', { ...homes, project_dirs: projectDirs })
                  await refresh('本机配置已保存，可在全局分配或项目管理中同步链接')
                })
              }}
            >
              <div className="swiss-section-head">
                <h2>{toolNames[activeTool]} · 目录配置</h2>
                <button
                  type="button"
                  disabled={busy}
                  className="link"
                  onClick={() => {
                    setHomes((current) => ({ ...current, [activeTool]: defaultHomes[activeTool] }))
                    setProjectDirs((current) => ({
                      ...current,
                      [activeTool]: defaultProjects[activeTool],
                    }))
                  }}
                >
                  恢复当前工具默认值
                </button>
              </div>

              <div className="swiss-form-rows">
                <div className="swiss-form-row">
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
                    <div className="swiss-resolved-line">
                      <small>全局 Skill 链接位置</small>
                      <code>{globalResourcePath(resolvedHomes[activeTool], 'skill', data.platform)}</code>
                    </div>
                  )}
                </div>

                <div className="swiss-form-row">
                  <label>
                    项目 Skill 相对目录
                    <input
                      disabled={busy}
                      value={projectDirs[activeTool]}
                      onChange={(e) =>
                        setProjectDirs((current) => ({ ...current, [activeTool]: e.target.value }))
                      }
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
                    <div className="swiss-resolved-line">
                      <small>Subagent TOML 链接位置</small>
                      <div className="swiss-code-pair">
                        {resolvedHomes.codex && (
                          <code>{globalResourcePath(resolvedHomes.codex, 'subagent', data.platform)}</code>
                        )}
                        <code>.codex/agents/（项目）</code>
                      </div>
                    </div>
                  )}
                </div>

                {(sharedGlobal.length > 0 || sharedProject.length > 0) && (
                  <div className="swiss-shared-notes">
                    {sharedGlobal.length > 0 && (
                      <div className="swiss-shared-line">
                        全局目录与 {sharedGlobal.map((tool) => toolNames[tool]).join('、')} 共用。
                      </div>
                    )}
                    {sharedProject.length > 0 && (
                      <div className="swiss-shared-line">
                        项目目录与 {sharedProject.map((tool) => toolNames[tool]).join('、')} 共用。
                      </div>
                    )}
                    <small>
                      共用目录内的同一 Skill 只创建一次链接，保留任一工具的分配时链接会继续使用。
                    </small>
                  </div>
                )}

                {toolNote[activeTool] && <p className="swiss-tool-note">{toolNote[activeTool]}</p>}
              </div>

              <Alert>{error}</Alert>
            </form>

            <section className="swiss-section" aria-label="本机存储">
              <div className="swiss-section-head">
                <h2>本机存储与工作区</h2>
                <small>
                  {data.current_device
                    ? '设备路径绑定通过 targets/devices.toml 跨设备同步'
                    : '仅保存在当前设备'}
                </small>
              </div>
              <dl className="swiss-kv-list">
                {data.current_device && (
                  <div className="swiss-kv-row">
                    <dt>多设备硬件标识</dt>
                    <dd className="swiss-device-dd">
                      <span className="swiss-device-primary">
                        当前设备: {data.current_device.name} · MAC{' '}
                        <code>{data.current_device.mac}</code> · {data.current_device.platform}
                      </span>
                      <small
                        className="swiss-device-note"
                        title={
                          (data.current_device.macs?.length || 0) > 1
                            ? `已关联本机物理网卡 MAC: ${data.current_device.macs.join('、')}`
                            : undefined
                        }
                      >
                        记录于 <code>targets/devices.toml</code>
                        {(data.current_device.macs?.length || 0) > 1
                          ? ` · 兼容本机 ${data.current_device.macs.length} 个网卡 MAC`
                          : ''}
                      </small>
                    </dd>
                  </div>
                )}
                <div className="swiss-kv-row">
                  <dt>仓库根目录</dt>
                  <dd className="swiss-workspace-dd">
                    <CopyPath text={data.root} directory={data.root} />
                    <WorkspaceChooser switching disabled={busy} />
                  </dd>
                </div>
                <div className="swiss-kv-row">
                  <dt>本机状态与缓存</dt>
                  <dd>
                    <code>.local/device.toml · .local/state.sqlite · .local/usage.sqlite</code>
                  </dd>
                </div>
                {data.platform === 'Windows' && (
                  <div className="swiss-kv-row">
                    <dt>系统权限要求</dt>
                    <dd>Windows 需要开启开发者模式或拥有创建符号链接的权限。</dd>
                  </div>
                )}
              </dl>
            </section>
          </div>
        </div>
      </div>
    </div>
  )
}
