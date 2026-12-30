import { useEffect, useMemo, useRef, useState } from 'react'
import { Check, Copy, FileClock, RefreshCw } from 'lucide-react'
import { copyText, hub, actionLabels, errorText, time, linkedToolNames, linkTools, toolNames, tools, type Tool, type HistoryFacets, type HistoryPageResponse, type HistoryRow, type LinkRow, type Project } from '../platform/api'
import { globalResourcePath, projectAgentPath } from '../platform/toolPaths'
import { storageGet, storageSet, useHub } from '../app/state'
import { Alert, CopyPath, Empty, Loading, Modal, PaginationBar, SearchBox, Select, useTask } from '../components/ui'
import { t as translate, translateBackendText, useLocale, useT } from '../i18n'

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
      ? ` [${translate('共用目录')}: ${row.tools.map((t) => `${t} (${toolNames[t] || t})`).join(', ')}]`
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
    action: `${row.action} (${translate(actionText(row.action))})`,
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
    return translate('该操作执行失败，请结合 message、source 与 destination 排查目标路径是否存在非软连接冲突、权限限制或源目录缺失。')
  }
  if (row.action === 'create') {
    return translate('如需撤销此次创建链接：先确认 destination 当前是指向 source 的软连接，再仅移除软连接 destination（切勿删除 source 资源库原目录）。')
  }
  if (row.action === 'remove') {
    return translate('如需恢复此次移除的链接：确认 source 存在且 destination 未被占用后，重新创建从 destination 指向 source 的软连接。')
  }
  if (row.action === 'relink') {
    return hasBeforeSource
      ? translate('如需撤销此次重建链接：确认 before_source 存在后，将 destination 软连接重新切回指向 before_source。')
      : translate('如需撤销此次重建链接：请先核对变更前源路径，再调整 destination 软连接指向。')
  }
  if (row.action === 'adopt') {
    return hasBackup
      ? translate('如需撤销此次接管原件：确认 backup_path 备份完整后，移除 destination 软连接并将 backup_path 还原回 destination。')
      : translate('如需撤销此次接管原件：请先确认原件备份路径，移除 destination 软连接后再还原原件。')
  }
  return translate('请先核对磁盘上 source 与 destination 的当前实际状态，再执行对应反向软连接操作。')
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
    `# ${translate('LocalSkillHub 操作诊断记录 #{id}', { id: row.id })}`,
    `- ${translate('AI 分析与反向操作提示')}: ${hint}`,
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
  const locale = useLocale()
  const t = useT()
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
        ['global', t('全局')],
        ...data.targets.map((item): [string, string] => [
          item.id,
          item.id === 'global' ? t('全局') : item.name,
        ]),
      ]),
    [data.targets, locale],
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
            r.tool || undefined,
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

    if (r.asset_id.startsWith('subagent/') && r.tool) {
      const agentDir = projectAgentPath(r.tool)
      return {
        primary,
        directory: truncateMiddlePath(agentDir, 30),
        tooltip: `${primary} (${agentDir})`,
        effectiveDir: agentDir,
        toolLabel,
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
      `# ${t('LocalSkillHub 操作记录 AI 诊断上下文（当前页 {count} 条）', { count: rows.length })}`,
      `- workspace_root: \`${data.root}\``,
      `- platform: \`${data.platform}\``,
      `- ${t('导出范围: 当前页 {count} 条记录（第 {page} 页 / 当前共 {total} 条）', {
        count: rows.length,
        page: currentPage,
        total,
      })}`,
      `- ${t('AI 反向操作参考: `create` → 确认后仅移除 `destination` 软连接（勿删 `source`）；`remove` → 将 `destination` 重新软连接到 `source`；`relink` → 将 `destination` 软连接切回 `before_source`；`adopt` → 移除 `destination` 软连接并将 `backup_path` 还原回 `destination`。执行前请先核对当前磁盘状态。')}`,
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
          <h1>{t('操作记录')}</h1>
          <div className="mgmt-topbar-metrics" aria-label={t('记录统计')}>
            <span>
              {t('共')} <strong>{allTotal.toLocaleString()}</strong> {t('条')}
            </span>
            <i aria-hidden="true" />
            <span>
              {t('成功')} <strong>{successCount.toLocaleString()}</strong> {t('条')}
            </span>
            <i aria-hidden="true" />
            <span className={errorCount > 0 ? 'metric-err' : undefined}>
              {t('失败')} <strong>{errorCount.toLocaleString()}</strong> {t('条')}
            </span>
            {hasFilters && (
              <>
                <i aria-hidden="true" />
                <span className="metric-active">
                  {t('筛选')} <strong>{total.toLocaleString()}</strong> {t('条')}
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
            title={t('复制当前页记录的结构化路径与上下文，直接粘贴给 AI 分析或执行反向恢复')}
            onClick={() =>
              void handleCopyForAi(
                formatPageRowsForAI(pageItems),
                'page',
                t('已复制 {count} 条记录', { count: pageItems.length }),
              )
            }
          >
            {copiedToken === 'page' ? <Check size={14} /> : <Copy size={14} />}
            <span>
              {copiedToken === 'page'
                ? t('已复制 {count} 条记录', { count: pageItems.length })
                : t('复制当前页给 AI 分析')}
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
            <span>{t('刷新')}</span>
          </button>
        </div>
      </header>

      {/* 1-Row Multi-Dimensional Filter Bar */}
      <div className="history-filter-bar" role="group" aria-label={t('操作记录筛选')}>
        <SearchBox
          value={query}
          set={(v) => {
            setQuery(v)
            setPage(1)
          }}
          placeholder={t('搜索资源 ID、源/目标路径、说明…')}
        />

        <div className="segments compact-seg" role="group" aria-label={t('记录状态筛选')}>
          <button
            type="button"
            aria-pressed={status === ''}
            onClick={() => {
              setStatus('')
              setPage(1)
            }}
          >
            {t('全部')}{facets ? ` (${allTotal})` : ''}
          </button>
          <button
            type="button"
            aria-pressed={status === 'success'}
            onClick={() => {
              setStatus('success')
              setPage(1)
            }}
          >
            {t('成功')}{facets ? ` (${successCount})` : ''}
          </button>
          <button
            type="button"
            aria-pressed={status === 'error'}
            onClick={() => {
              setStatus('error')
              setPage(1)
            }}
          >
            {t('失败')}{facets ? ` (${errorCount})` : ''}
          </button>
        </div>

        <Select
          label={t('按目标筛选')}
          value={targetId}
          onChange={(v) => {
            setTargetId(v)
            setPage(1)
          }}
        >
          <option value="">{t('全部目标')}</option>
          {targetOptions.map(([id, cnt]) => (
            <option key={id} value={id}>
              {targetNames.get(id) || id} ({cnt})
            </option>
          ))}
        </Select>

        <Select
          label={t('按工具筛选')}
          value={tool}
          onChange={(v) => {
            setTool(v)
            setPage(1)
          }}
        >
          <option value="">{t('全部工具')}</option>
          {toolOptions.map((item) => (
            <option key={item.tool} value={item.tool}>
              {item.name} ({item.count})
            </option>
          ))}
        </Select>

        <Select
          label={t('按动作筛选')}
          value={action}
          onChange={(v) => {
            setAction(v)
            setPage(1)
          }}
        >
          <option value="">{t('全部动作')}</option>
          {actionOptions.map(([act, cnt]) => (
            <option key={act} value={act}>
              {t(actionText(act))} ({cnt})
            </option>
          ))}
        </Select>

        {hasFilters && (
          <button type="button" className="link history-reset-btn" onClick={resetFilters}>
            {t('重置')}
          </button>
        )}
      </div>

      {!selected && error && (
        <div className="mgmt-alert-strip">
          <Alert>{translateBackendText(error, locale)}</Alert>
        </div>
      )}

      {/* Inner-Scrolling AI Diagnostic Audit Table */}
      <div className="history-table-viewport">
        {!response && loading && !error ? (
          <Loading />
        ) : response && !response.items.length ? (
          <Empty
            icon={<FileClock />}
            title={hasFilters ? t('没有符合筛选条件的操作记录') : t('暂无操作记录')}
            description={
              hasFilters
                ? t('可调整状态、目标、工具或搜索关键词查看其他审计记录。')
                : t('在全局分配或项目管理中执行链接同步后，本机软连接创建、重建、接管与移除记录会显示在此处，可一键复制给 AI 分析或反向恢复。')
            }
          >
            {hasFilters && (
              <button type="button" onClick={resetFilters}>
                {t('重置筛选条件')}
              </button>
            )}
          </Empty>
        ) : (
          response && (
            <table className="history-table">
              <thead>
                <tr>
                  <th scope="col" className="col-time">
                    {t('时间')}
                  </th>
                  <th scope="col" className="col-action">
                    {t('动作与状态')}
                  </th>
                  <th scope="col" className="col-asset">
                    {t('资源 ID')}
                  </th>
                  <th scope="col" className="col-scope">
                    {t('作用域')}
                  </th>
                  <th scope="col" className="col-path">
                    {t('路径变更（源 → 目标软连接）')}
                  </th>
                  <th scope="col" className="col-op">
                    {t('复制')}
                  </th>
                </tr>
              </thead>
              <tbody>
                {response.items.map((r) => {
                  const assetName = assetById.get(r.asset_id)?.name
                  const scope = formatHistoryScope(r)
                  const rowSource = resolveRowSource(r)
                  const rowBackup = resolveRowBackup(r)
                  const displayMsg = translateBackendText(r.message, locale)
                  const dotTone = actionDotTone(r.action, r.status)
                  const destDisplay = r.destination
                    ? truncateMiddlePath(r.destination, 58)
                    : displayMsg || '—'
                  const rowToken = 'row:' + r.id
                  const rowCopied = copiedToken === rowToken

                  let subInfo = ''
                  if (r.status === 'error' && r.message) {
                    subInfo = t('错误: {message}', { message: displayMsg })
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
                    subInfo = t('变更源: {before} → {after}', {
                      before: truncateMiddlePath(shortRepoSource(r.before_source), 34),
                      after: truncateMiddlePath(shortRepoSource(rowSource || t('当前源')), 34),
                    })
                  } else if (rowBackup) {
                    subInfo = rowSource
                      ? t('源: {source} · 备份: {backup}', {
                          source: truncateMiddlePath(rowSource, 28),
                          backup: truncateMiddlePath(rowBackup, 24),
                        })
                      : t('原件备份: {backup}', { backup: truncateMiddlePath(rowBackup, 48) })
                  } else if (rowSource) {
                    subInfo = t('源: {source}', { source: truncateMiddlePath(rowSource, 52) })
                  } else if (r.message) {
                    subInfo = displayMsg
                  }

                  const pathTooltip = [
                    r.destination ? t('目标软连接: {path}', { path: r.destination }) : '',
                    rowSource ? t('源路径: {path}', { path: rowSource }) : '',
                    r.before_source ? t('变更前源路径: {path}', { path: r.before_source }) : '',
                    rowBackup ? t('备份路径: {path}', { path: rowBackup }) : '',
                    r.message && r.message !== rowBackup ? t('说明: {message}', { message: displayMsg }) : '',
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
                          <span>{t(actionText(r.action))}</span>
                          {r.status === 'error' && <em className="audit-err-tag">{t('失败')}</em>}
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
                            <span className="audit-note-text">{displayMsg || '—'}</span>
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
                          aria-label={t('复制记录 #{id} 给 AI 分析', { id: r.id })}
                          title={t('复制此条操作的完整路径与上下文给 AI 分析')}
                          onClick={(e) => {
                            e.stopPropagation()
                            void handleCopyForAi(formatSingleRowForAI(r), rowToken)
                          }}
                        >
                          {rowCopied ? <Check size={12} /> : <Copy size={12} />}
                          <span>{rowCopied ? t('已复制') : t('复制')}</span>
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
          unit={t('条')}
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
        <Modal title={t('操作诊断详情（供 AI 分析）')} close={() => setSelected(undefined)} wide>
          <div className="modal-body audit-detail-modal">
            <div className="audit-modal-toolbar">
              <div className="audit-modal-summary">
                <i
                  className={`status-dot ${actionDotTone(selected.action, selected.status)}`}
                  aria-hidden="true"
                />
                <strong>{t(actionText(selected.action))}</strong>
                <code className="muted-code">#{selected.id}</code>
                <span className="kv-sep">·</span>
                <span>{auditTime(selected.created_at, true)}</span>
                <span className="kv-sep">·</span>
                <span className={selected.status === 'error' ? 'audit-status-err' : undefined}>
                  {selected.status === 'success' ? t('执行成功') : t('执行失败')}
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
                    t('已复制事件 #{id} 完整 AI 诊断信息', { id: selected.id }),
                  )
                }
              >
                {copiedToken === 'modal' ? <Check size={14} /> : <Copy size={14} />}
                <span>
                  {copiedToken === 'modal'
                    ? t('已复制完整 AI 诊断信息')
                    : t('复制完整 AI 诊断信息')}
                </span>
              </button>
            </div>

            <dl className="audit-detail-grid">
              <div>
                <dt>{t('资源 ID')}</dt>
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
                <dt>{t('作用域与工具')}</dt>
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
                <small>{t('目标软连接路径')}</small>
                <CopyPath text={selected.destination} />
              </div>
            )}

            {selectedSource && (
              <div className="audit-detail-block">
                <small>{t('资源源路径')}</small>
                <CopyPath text={selectedSource} />
              </div>
            )}

            {selected.before_source && (
              <div className="audit-detail-block">
                <small>{t('变更前源路径')}</small>
                <CopyPath text={selected.before_source} />
              </div>
            )}

            {selectedBackup && (
              <div className="audit-detail-block">
                <small>{t('原件备份路径')}</small>
                <CopyPath text={selectedBackup} />
              </div>
            )}

            {selected.message && selected.message !== selectedBackup && (
              <div className="audit-detail-block">
                <small>{selected.status === 'error' ? t('错误诊断信息') : t('执行说明')}</small>
                {isAbsoluteFilePath(selected.message) ? (
                  <CopyPath text={selected.message} />
                ) : (
                  <div
                    className={
                      'audit-msg-box' + (selected.status === 'error' ? ' is-error' : '')
                    }
                  >
                    {translateBackendText(selected.message, locale)}
                  </div>
                )}
              </div>
            )}

            <div className="audit-detail-block">
              <div className="audit-ai-head">
                <small>{t('AI 诊断与反向恢复上下文预览（Markdown / JSON）')}</small>
              </div>
              <pre className="audit-ai-pre">
                <code>{selectedAiBlock}</code>
              </pre>
            </div>

            <Alert>{translateBackendText(error, locale)}</Alert>
          </div>
          <footer className="actions">
            <button type="button" onClick={() => setSelected(undefined)}>
              {t('关闭')}
            </button>
          </footer>
        </Modal>
      )}
    </div>
  )
}

