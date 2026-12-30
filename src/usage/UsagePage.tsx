import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown,
  ArrowUpRight,
  ChartNoAxesCombined,
  ChevronDown,
  ChevronUp,
  Info,
  Link2,
  LoaderCircle,
  RefreshCw,
  X,
} from 'lucide-react'
import {
  hiddenToolsSet,
  hub,
  errorText,
  kindNames,
  orderedTools,
  providerLabels,
  time,
  toolNames,
  visibleTools,
  type Asset,
  type Kind,
  type Project,
  type Tool,
  type UsageReport,
} from '../platform/api'
import { assignments, defaults, saveFilters, scopeDetails, sourceLabel, type Filters } from '../library/catalog'
import {
  libraryStats,
  usageSummary,
  type Bucket,
  type Ranked,
  type UsagePeriod,
} from './usageStats'
import { storageGet, storageSet, useHub } from '../app/state'
import { Alert, Empty, Modal, PaginationBar, ResourceIcon, SearchBox, Select } from '../components/ui'
import { intlLocale, translateBackendText, useLocale, useT } from '../i18n'

const periods: { value: UsagePeriod; label: string }[] = [
  { value: 'today', label: '今天' },
  { value: '24h', label: '24 小时' },
  { value: '7', label: '近 7 天' },
  { value: '30', label: '近 30 天' },
  { value: '', label: '全部' },
]

const kindTabs: { value: Kind | 'all'; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'skill', label: 'Skill' },
  { value: 'subagent', label: 'Subagent' },
]

type Dimension = 'category' | 'project' | 'tool' | 'source' | 'tag'

const dimensionTabs: { value: Dimension; label: string }[] = [
  { value: 'category', label: '分类' },
  { value: 'project', label: '项目' },
  { value: 'tool', label: '工具' },
  { value: 'source', label: '来源' },
  { value: 'tag', label: '标签' },
]

type TranslateFn = (source: string, vars?: Record<string, string | number>) => string

function formatScopeSummary(refs: Project[], t: TranslateFn) {
  if (!refs.length) return ''
  const hasGlobal = refs.some((r) => r.id === 'global')
  const projects = refs.filter((r) => r.id !== 'global')
  if (hasGlobal && projects.length === 0) return t('全局')
  if (hasGlobal && projects.length === 1) return t('全局 + {name}', { name: projects[0].name })
  if (hasGlobal) return t('全局 + {count} 个项目', { count: projects.length })
  if (projects.length === 1) return projects[0].name
  return t('{name} 等 {count} 个项目', { name: projects[0].name, count: projects.length })
}

function compactTime(iso: string, now: Date, t: TranslateFn) {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  const pad = (n: number) => String(n).padStart(2, '0')
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  const sameYear = d.getFullYear() === now.getFullYear()
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const startTarget = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const diffDays = Math.round((startToday - startTarget) / 86_400_000)
  if (diffDays === 0) return t('今天 {time}', { time: clock })
  if (diffDays === 1) return t('昨天 {time}', { time: clock })
  if (sameYear) return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${clock}`
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function formatResourceMeta(asset: Asset, t: TranslateFn) {
  const cat = asset.category || t('未分类')
  const src = asset.upstream ? asset.upstream.repo : t(sourceLabel(asset))
  return asset.kind === 'subagent' ? `${kindNames[asset.kind]} · ${cat} · ${src}` : `${cat} · ${src}`
}

function TrendStrip({
  buckets,
  interval,
  expanded,
  onToggle,
}: {
  buckets: Bucket[]
  interval: string
  expanded: boolean
  onToggle: () => void
}) {
  const t = useT()
  const hasEvents = buckets.some((bucket) => bucket.calls > 0 || bucket.reads > 0)
  const [active, setActive] = useState(-1)

  if (!hasEvents) {
    return (
      <div className="usage-trend-quiet" role="status">
        <span className="usage-trend-label">{t('调用趋势')}</span>
        <span className="usage-trend-empty-text">{t('当前时间段暂无调用记录')}</span>
      </div>
    )
  }

  const peak = Math.max(1, ...buckets.flatMap((bucket) => [bucket.calls, bucket.reads]))
  const magnitude = 10 ** Math.floor(Math.log10(Math.max(1, peak / 3)))
  const step = [1, 2, 5, 10].map((value) => value * magnitude).find((value) => value >= peak / 3)!
  const ceiling = Math.ceil(peak / step) * step

  const labelCount = Math.min(
    buckets.length,
    buckets.length <= 7 ? 7 : Math.max(6, Math.ceil(buckets.length / 5)),
  )
  const labels = new Set(
    Array.from({ length: labelCount }, (_, index) =>
      labelCount === 1 ? 0 : Math.round((index * (buckets.length - 1)) / (labelCount - 1)),
    ),
  )

  const selected =
    buckets[active] ??
    [...buckets].reverse().find((bucket) => bucket.calls || bucket.reads) ??
    buckets[buckets.length - 1]

  return (
    <div className={'usage-trend-strip' + (expanded ? '' : ' is-collapsed')} aria-label={t('调用趋势')}>
      <div className="usage-trend-head">
        <div className="usage-trend-title">
          <span>{t('调用趋势')}</span>
          <small>{interval}</small>
        </div>
        <div className="usage-trend-right">
          {selected && (
            <div className="usage-trend-readout" aria-hidden="true">
              <time>{selected.date}</time>
              <span>
                <i className="key-call" />
                {t('明确调用')} <b>{selected.calls.toLocaleString()}</b>
              </span>
              <span>
                <i className="key-read" />
                {t('SKILL.md 读取')} <b>{selected.reads.toLocaleString()}</b>
              </span>
            </div>
          )}
          <button
            type="button"
            className="usage-trend-toggle"
            aria-expanded={expanded}
            aria-label={expanded ? t('收起趋势图') : t('展开趋势图')}
            onClick={onToggle}
          >
            {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            <span>{expanded ? t('收起') : t('展开')}</span>
          </button>
        </div>
      </div>

      {expanded && (
        <div className="usage-plot-scroll">
          <div
            className="usage-plot"
            data-dense={buckets.length > 10 || undefined}
            style={{ minWidth: Math.max(240, buckets.length * 14) }}
          >
            <div className="usage-plot-baseline" aria-hidden="true" />
            {buckets.map((bucket, index) => {
              const label =
                bucket.hour ??
                (bucket.date.length === 10 ? bucket.date.slice(5).replace('-', '/') : bucket.date)
              const description = t('{date}，明确调用 {calls} 次，SKILL.md 读取 {reads} 次', {
                date: bucket.date,
                calls: bucket.calls.toLocaleString(),
                reads: bucket.reads.toLocaleString(),
              })
              const callPct = bucket.calls > 0 ? Math.max(5, (bucket.calls / ceiling) * 100) : 0
              const readPct = bucket.reads > 0 ? Math.max(5, (bucket.reads / ceiling) * 100) : 0
              return (
                <button
                  key={bucket.hour ? index : bucket.date}
                  type="button"
                  className={'usage-bucket' + (bucket === selected ? ' active' : '')}
                  aria-label={description}
                  tabIndex={bucket === selected ? 0 : -1}
                  onPointerEnter={() => setActive(index)}
                  onFocus={() => setActive(index)}
                  onClick={() => setActive(index)}
                >
                  <span className="usage-bars" aria-hidden="true">
                    <i className="bar-call" style={{ height: `${callPct}%` }} />
                    <i className="bar-read" style={{ height: `${readPct}%` }} />
                  </span>
                  <span className="usage-date" aria-hidden="true">
                    {labels.has(index) ? label : ''}
                  </span>
                </button>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

function SkillDetail({
  row,
  refs,
  hourly,
  targetName,
  onLocateInLibrary,
  close,
}: {
  row: Ranked
  refs: Project[]
  hourly: boolean
  targetName: (id: string) => string
  onLocateInLibrary: () => void
  close: () => void
}) {
  const locale = useLocale()
  const t = useT()
  const records = useMemo(
    () => [...row.rows].sort((a, b) => b.last_used.localeCompare(a.last_used)),
    [row.rows],
  )

  const breakdown = useMemo(() => {
    const map = new Map<
      string,
      { key: string; toolLabel: string; targetLabel: string; calls: number; reads: number; lastUsed: string }
    >()
    for (const r of row.rows) {
      const key = `${r.tool}::${r.target_id}`
      const cur = map.get(key) ?? {
        key,
        toolLabel: toolNames[r.tool] || r.tool,
        targetLabel: targetName(r.target_id),
        calls: 0,
        reads: 0,
        lastUsed: r.last_used,
      }
      cur.calls += r.calls
      cur.reads += r.reads
      if (r.last_used > cur.lastUsed) cur.lastUsed = r.last_used
      map.set(key, cur)
    }
    return [...map.values()].sort((a, b) => b.calls - a.calls || b.reads - a.reads || b.lastUsed.localeCompare(a.lastUsed))
  }, [row.rows, targetName])

  const scopes = scopeDetails(row.asset, refs).map((s) => t(s))

  return (
    <Modal title={t('{name} · 资源与调用明细', { name: row.asset.name })} close={close} wide>
      <div className="modal-body usage-detail">
        <div className="usage-detail-meta">
          <span>
            {kindNames[row.asset.kind]} · {row.asset.category || t('未分类')} ·{' '}
            {row.asset.upstream ? `${providerLabels[row.asset.upstream.provider]} (${row.asset.upstream.repo})` : t('本地维护')} ·{' '}
            <code>{row.asset.slug}</code>
          </span>
          <small>{t('当前分配：')}{scopes.join(locale === 'zh' ? '；' : '; ')}</small>
        </div>

        <dl className="usage-detail-kpis">
          <div>
            <dt>{t('明确调用')}</dt>
            <dd>{row.calls.toLocaleString()}</dd>
          </div>
          <div>
            <dt>{t('SKILL.md 读取')}</dt>
            <dd>{row.reads.toLocaleString()}</dd>
          </div>
          <div>
            <dt>{t('最近使用')}</dt>
            <dd>{row.lastUsed ? time(row.lastUsed) : t('暂无记录')}</dd>
          </div>
        </dl>

        {breakdown.length > 0 && (
          <section className="usage-detail-section">
            <h3>{t('按项目与工具汇总')}</h3>
            <div className="usage-detail-table-wrap">
              <table className="usage-table compact">
                <thead>
                  <tr>
                    <th scope="col">{t('项目 / 作用域')}</th>
                    <th scope="col">{t('工具')}</th>
                    <th scope="col" className="num-col">
                      {t('明确调用')}
                    </th>
                    <th scope="col" className="num-col">
                      {t('SKILL.md 读取')}
                    </th>
                    <th scope="col" className="time-col">
                      {t('最近活跃')}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {breakdown.map((item) => (
                    <tr key={item.key}>
                      <td>{item.targetLabel}</td>
                      <td>{item.toolLabel}</td>
                      <td className="num-col">{item.calls.toLocaleString()}</td>
                      <td className="num-col">{item.reads.toLocaleString()}</td>
                      <td className="time-col">{time(item.lastUsed)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {records.length > 0 ? (
          <section className="usage-detail-section">
            <h3>{hourly ? t('时段调用记录') : t('按日调用明细')}</h3>
            <div className="usage-detail-table-wrap">
              <table className="usage-table compact">
                <thead>
                  <tr>
                    <th scope="col">{hourly ? t('记录时间') : t('日期 / 最后触发')}</th>
                    <th scope="col">{t('工具 · 项目')}</th>
                    <th scope="col" className="num-col">
                      {t('明确调用')}
                    </th>
                    <th scope="col" className="num-col">
                      {t('SKILL.md 读取')}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {records.map((record, index) => (
                    <tr key={`${record.last_used}:${record.tool}:${record.target_id}:${index}`}>
                      <td>
                        {record.date}{' '}
                        <span className="muted-inline">
                          {new Date(record.last_used).toLocaleTimeString(intlLocale(locale), {
                            hour: '2-digit',
                            minute: '2-digit',
                            second: '2-digit',
                            hour12: false,
                          })}
                        </span>
                      </td>
                      <td>
                        {toolNames[record.tool]} · <span className="muted-inline">{targetName(record.target_id)}</span>
                      </td>
                      <td className="num-col">{record.calls.toLocaleString()}</td>
                      <td className="num-col">{record.reads.toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        ) : (
          <p className="usage-detail-empty">{t('当前时间段与筛选条件下暂无调用或读取记录。')}</p>
        )}
      </div>
      <footer className="actions">
        <button type="button" onClick={onLocateInLibrary}>
          {t('在资源库查看')}
          <ArrowUpRight size={14} />
        </button>
        <button type="button" className="primary" onClick={close}>
          {t('关闭')}
        </button>
      </footer>
    </Modal>
  )
}

export function Usage() {
  const { data, go } = useHub()
  const locale = useLocale()
  const t = useT()
  const [report, setReport] = useState<UsageReport>()
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [dimension, setDimension] = useState<Dimension>('category')
  const [period, setPeriod] = useState<UsagePeriod>('30')
  const [tool, setTool] = useState('')
  const [kind, setKind] = useState<Kind | 'all'>('all')
  const [now, setNow] = useState(() => new Date())

  // Left-column drilldown slice states (mutually exclusive single active slice for crisp drilldown)
  const [category, setCategory] = useState('')
  const [scope, setScope] = useState('')
  const [assignedTool, setAssignedTool] = useState<Tool | ''>('')
  const [origin, setOrigin] = useState('')
  const [upstream, setUpstream] = useState('')
  const [tag, setTag] = useState('')

  // Right-column table controls
  const [query, setQuery] = useState('')
  const [showUnused, setShowUnused] = useState(false)
  const [showChart, setShowChart] = useState(() => storageGet('lsh-usage-chart') !== '0')
  const [showInfo, setShowInfo] = useState(false)
  const [sort, setSort] = useState<'calls' | 'reads' | 'recent'>('calls')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState<number>(() => {
    const saved = Number(storageGet('lsh-usage-size') || 0)
    return [10, 15, 20, 50].includes(saved) ? saved : 15
  })
  const [detailId, setDetailId] = useState('')

  const mounted = useRef(false)
  const pending = useRef(false)
  const lastRefreshedAt = useRef(0)

  function openInLibrary(partial: Partial<Filters>) {
    saveFilters({ ...defaults, kind, ...partial })
    go('library')
  }

  function clearDimensionSlice() {
    setCategory('')
    setScope('')
    setAssignedTool('')
    setOrigin('')
    setUpstream('')
    setTag('')
    setPage(1)
  }

  async function load(initial: boolean) {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setError('')
    try {
      if (initial) {
        try {
          const snapshot = await hub<UsageReport>('usage', { refresh: false })
          if (mounted.current) {
            setNow(new Date())
            setReport(snapshot)
          }
        } catch {
          // Proceed with fresh scan when cached snapshot is unavailable
        }
      }
      if (!mounted.current) return
      const response = await hub<UsageReport>('usage', { refresh: true })
      lastRefreshedAt.current = Date.now()
      if (mounted.current) {
        setNow(new Date())
        setReport(response)
      }
    } catch (err) {
      if (mounted.current) setError(errorText(err))
    } finally {
      pending.current = false
      if (mounted.current) setBusy(false)
    }
  }

  useEffect(() => {
    mounted.current = true
    void load(true)
    return () => {
      mounted.current = false
    }
  }, [])

  useEffect(() => {
    function onWindowFocus() {
      setNow(new Date())
      if (
        !pending.current &&
        !document.querySelector('dialog[open]') &&
        Date.now() - lastRefreshedAt.current >= 3000
      ) {
        void load(false)
      }
    }
    window.addEventListener('focus', onWindowFocus)
    return () => window.removeEventListener('focus', onWindowFocus)
  }, [])

  useEffect(() => {
    if (period !== 'today' && period !== '24h') return
    const tick = () => setNow(new Date())
    const timer = window.setInterval(tick, 60_000)
    return () => {
      window.clearInterval(timer)
    }
  }, [period])

  const scopedAssets = useMemo(
    () => (kind === 'all' ? data.assets : data.assets.filter((asset) => asset.kind === kind)),
    [data.assets, kind],
  )

  const assignedMap = useMemo(() => assignments(data.assets, data.targets), [data.assets, data.targets])

  const periodBaseline = useMemo(
    () =>
      usageSummary(
        scopedAssets,
        report,
        { period, tool, target: '', upstream: '', query: '', showUnused: true, sort: 'calls' },
        now,
      ),
    [scopedAssets, report, period, tool, now],
  )

  const stats = useMemo(
    () => libraryStats(scopedAssets, data.targets, periodBaseline.ranking),
    [scopedAssets, data.targets, periodBaseline.ranking],
  )

  const { hourly, buckets, ranking, matching, used, totals, ordered } = useMemo(
    () =>
      usageSummary(
        scopedAssets,
        report,
        {
          period,
          tool,
          target: '',
          upstream,
          origin,
          category,
          tag,
          scope,
          assignedTool,
          kind,
          targets: data.targets,
          query,
          showUnused,
          sort,
        },
        now,
      ),
    [
      scopedAssets,
      report,
      period,
      tool,
      upstream,
      origin,
      category,
      tag,
      scope,
      assignedTool,
      kind,
      data.targets,
      query,
      showUnused,
      sort,
      now,
    ],
  )

  const unusedCount = Math.max(0, matching.length - used)
  const matchingAssigned = useMemo(
    () => matching.filter((a) => (assignedMap.get(a.id)?.length || 0) > 0).length,
    [matching, assignedMap],
  )
  const totalPages = Math.max(1, Math.ceil(ordered.length / pageSize))
  const safePage = Math.min(Math.max(1, page), totalPages)
  const pageStart = (safePage - 1) * pageSize
  const pagedRows = ordered.slice(pageStart, pageStart + pageSize)
  const maxRowCalls = useMemo(() => Math.max(1, ...ordered.map((r) => r.calls)), [ordered])

  const selectedRow = detailId ? ranking.get(detailId) : undefined

  const targetNameMap = useMemo(() => {
    const map = new Map<string, string>([
      ['global', t('全局')],
      ['@workspace', t('当前资源库')],
      ...data.targets
        .filter((item) => item.id !== 'global')
        .map((item): [string, string] => [item.id, item.name]),
    ])
    for (const row of report?.daily ?? []) {
      if (!map.has(row.target_id)) map.set(row.target_id, row.target_id)
    }
    return map
  }, [data.targets, report?.daily, locale])

  const targetName = (id: string) => targetNameMap.get(id) ?? id
  const hasSnapshot = !!report && (!!report.updated_at || report.daily.length > 0)

  const activeSlice = useMemo(() => {
    if (category) {
      return { label: t('分类: {name}', { name: category }), filter: { category } as Partial<Filters> }
    }
    if (scope) {
      const name =
        scope === '-none'
          ? t('未分配')
          : scope === 'global'
            ? t('全局分配')
            : data.targets.find((item) => item.id === scope)?.name || scope
      return { label: t('项目: {name}', { name }), filter: { scope } as Partial<Filters> }
    }
    if (assignedTool) {
      return {
        label: t('工具: {name}', { name: toolNames[assignedTool] }),
        filter: { tool: assignedTool } as Partial<Filters>,
      }
    }
    if (origin === '本地') {
      return { label: t('来源: 本地维护'), filter: { origin: '本地' } as Partial<Filters> }
    }
    if (upstream) {
      const repo = stats.byUpstream.find((u) => u.key === upstream)?.repo || upstream
      return { label: t('来源: {name}', { name: repo }), filter: { upstream } as Partial<Filters> }
    }
    if (tag) return { label: t('标签: {name}', { name: tag }), filter: { tag } as Partial<Filters> }
    return null
  }, [category, scope, assignedTool, origin, upstream, tag, data.targets, stats.byUpstream, locale])

  const localSource = stats.bySource.find((s) => s.key === '本地')
  const maxCat = Math.max(1, ...stats.byCategory.map((c) => c.total))
  const maxProj = Math.max(1, stats.overview.unassigned, ...stats.byTarget.map((t) => t.total))
  const maxTool = Math.max(1, ...stats.byTool.map((t) => t.uniqueTotal))
  const maxSrc = Math.max(1, localSource?.total || 0, ...stats.byUpstream.map((u) => u.total))
  const maxTag = Math.max(1, ...stats.byTag.map((t) => t.total))

  const dimensionHeading =
    dimension === 'category'
      ? t('按用途分类 ({count})', { count: stats.byCategory.length })
      : dimension === 'project'
        ? t('按分配项目 ({count})', { count: stats.byTarget.length })
        : dimension === 'tool'
          ? t('按分配工具 ({count})', { count: stats.byTool.length })
          : dimension === 'source'
            ? t('按来源分布 ({count})', { count: stats.byUpstream.length + (localSource ? 1 : 0) })
            : t('按标签统计 ({count})', { count: stats.byTag.length })

  function toggleSort(next: 'calls' | 'reads' | 'recent') {
    setSort(next)
    setPage(1)
  }

  return (
    <div className="usage-workbench">
      {/* 1-Row Compact Workbench Topbar (48px) */}
      <header className="usage-topbar">
        <div className="usage-topbar-left">
          <h1>{t('统计分析')}</h1>
          <div className="usage-topbar-metrics" aria-label={t('核心指标汇总')}>
            <span>
              {t('总资源')} <strong>{matching.length.toLocaleString()}</strong>
            </span>
            <i aria-hidden="true" />
            <span>
              {t('已分配')} <strong>{matchingAssigned.toLocaleString()}</strong>
            </span>
            <i aria-hidden="true" />
            <span>
              {t('调用')} <strong>{totals.calls.toLocaleString()}</strong>
            </span>
            <i aria-hidden="true" />
            <span>
              {t('读取')} <strong>{totals.reads.toLocaleString()}</strong>
            </span>
          </div>
        </div>

        <div className="usage-topbar-controls" role="group" aria-label={t('全局分析筛选')}>
          <div className="segments compact-seg" role="group" aria-label={t('时间周期')}>
            {periods.map((item) => (
              <button
                key={item.value}
                type="button"
                aria-pressed={period === item.value}
                onClick={() => {
                  setNow(new Date())
                  setPeriod(item.value)
                  setPage(1)
                }}
              >
                {t(item.label)}
              </button>
            ))}
          </div>

          <Select
            label={t('按工具筛选')}
            value={tool}
            onChange={(next) => {
              setTool(next)
              setPage(1)
            }}
          >
            <option value="">{t('全部工具')}</option>
            {(() => {
              const vis = visibleTools(data.order)
              const hid = hiddenToolsSet(data.order)
              const usedHidden = orderedTools(data.order).filter(
                (k) =>
                  hid.has(k) &&
                  (k === tool || (report?.daily ?? []).some((row) => row.tool === k)),
              )
              return [...vis, ...usedHidden].map((key) => (
                <option key={key} value={key}>
                  {toolNames[key]}
                  {hid.has(key) ? ` (${t('已隐藏')})` : ''}
                </option>
              ))
            })()}
          </Select>

          <div className="segments compact-seg" role="group" aria-label={t('资源类型')}>
            {kindTabs.map((item) => (
              <button
                key={item.value}
                type="button"
                aria-pressed={kind === item.value}
                onClick={() => {
                  setKind(item.value)
                  setPage(1)
                }}
              >
                {t(item.label)}
              </button>
            ))}
          </div>

          <button
            type="button"
            className="hooks-usage-link"
            title={t('管理多工具 Hook 绑定、暂停接收或关闭日志回溯')}
            onClick={() => go('hooks')}
          >
            <Link2 size={13} />
            <span>{t('Hook 绑定')}</span>
            {report?.hook_enabled === false ? (
              <small>{t('已暂停')}</small>
            ) : (report?.bound_tools?.length || 0) > 0 ? (
              <span className="hooks-count-pill">{report?.bound_tools?.length}</span>
            ) : null}
          </button>

          <button
            type="button"
            className="icon-btn usage-icon-action"
            aria-label={t('统计口径说明')}
            title={
              report?.updated_at
                ? t('最近扫描于 {time} · 点击查看统计口径', { time: time(report.updated_at) })
                : t('查看统计口径与隐私说明')
            }
            onClick={() => setShowInfo(true)}
          >
            <Info size={15} />
          </button>

          <button
            type="button"
            className="usage-refresh-btn"
            disabled={busy}
            onClick={() => void load(false)}
          >
            {busy ? <LoaderCircle size={14} className="spin" /> : <RefreshCw size={14} />}
            <span>{busy ? t('扫描中') : t('刷新')}</span>
          </button>
        </div>
      </header>

      {/* Two-Column Swiss Workbench Body */}
      <div className="usage-body">
        {/* Left Column: 资源分类与分布统计 (310px) */}
        <aside className="usage-left" aria-label={t('资源分类与分布统计')}>
          <div className="usage-left-head">
            <div className="segments usage-dim-tabs" role="tablist" aria-label={t('统计维度切换')}>
              {dimensionTabs.map((tab) => (
                <button
                  key={tab.value}
                  type="button"
                  role="tab"
                  aria-selected={dimension === tab.value}
                  aria-pressed={dimension === tab.value}
                  aria-label={
                    tab.value === 'category'
                      ? t('按用途分类 ({count})', { count: stats.byCategory.length })
                      : t(tab.label)
                  }
                  onClick={() => setDimension(tab.value)}
                >
                  {t(tab.label)}
                </button>
              ))}
            </div>
            <div className="usage-left-subhead">
              <span>{dimensionHeading}</span>
              {activeSlice ? (
                <button type="button" className="link usage-reset-dim" onClick={clearDimensionSlice}>
                  {t('清除筛选')}
                </button>
              ) : (
                <small>
                  {dimension === 'project' || dimension === 'tool' ? t('资源数') : t('已分配/总数')}
                </small>
              )}
            </div>
          </div>

          <div className="usage-dim-list" role="region" aria-label={dimensionHeading}>
            {dimension === 'category' &&
              (stats.byCategory.length > 0 ? (
                stats.byCategory.map((item) => {
                  const active = category === item.category
                  return (
                    <button
                      key={item.category}
                      type="button"
                      className="usage-dim-row"
                      aria-pressed={active}
                      onClick={() => {
                        clearDimensionSlice()
                        if (!active) setCategory(item.category)
                      }}
                    >
                      <div className="usage-dim-row-top">
                        <span className="usage-dim-name" title={item.category}>
                          {item.category}
                        </span>
                        <span className="usage-dim-metrics">
                          {item.calls > 0 && (
                            <em className="dim-calls">
                              {t('{count} 调用', { count: item.calls.toLocaleString() })}
                            </em>
                          )}
                          <b title={t('已分配 {assigned} / 共 {total} 项', { assigned: item.assigned, total: item.total })}>
                            {item.assigned}/{item.total}
                          </b>
                        </span>
                      </div>
                      <div className="usage-dim-bar" aria-hidden="true">
                        <i style={{ width: `${Math.max(3, (item.total / maxCat) * 100)}%` }} />
                      </div>
                    </button>
                  )
                })
              ) : (
                <p className="usage-dim-empty">{t('暂无分类数据')}</p>
              ))}

            {dimension === 'project' && (
              <>
                {stats.byTarget.map((item) => {
                  const active = scope === item.id
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className="usage-dim-row"
                      aria-pressed={active}
                      onClick={() => {
                        clearDimensionSlice()
                        if (!active) setScope(item.id)
                      }}
                    >
                      <div className="usage-dim-row-top">
                        <span className="usage-dim-name" title={item.name}>
                          {item.name}
                          {!item.bound && <small className="dim-flag">{t('待绑定')}</small>}
                        </span>
                        <span className="usage-dim-metrics">
                          {item.calls > 0 && (
                            <em className="dim-calls">
                              {t('{count} 调用', { count: item.calls.toLocaleString() })}
                            </em>
                          )}
                          <b>{t('{count} 项', { count: item.total })}</b>
                        </span>
                      </div>
                      <div className="usage-dim-bar" aria-hidden="true">
                        <i
                          style={{
                            width: `${item.total > 0 ? Math.max(3, (item.total / maxProj) * 100) : 0}%`,
                          }}
                        />
                      </div>
                    </button>
                  )
                })}
                {stats.overview.unassigned > 0 && (
                  <button
                    type="button"
                    className="usage-dim-row"
                    aria-pressed={scope === '-none'}
                    onClick={() => {
                      clearDimensionSlice()
                      if (scope !== '-none') setScope('-none')
                    }}
                  >
                    <div className="usage-dim-row-top">
                      <span className="usage-dim-name">{t('未分配库存')}</span>
                      <span className="usage-dim-metrics">
                        {stats.overview.unassignedCalls > 0 && (
                          <em className="dim-calls">
                            {t('{count} 调用', { count: stats.overview.unassignedCalls.toLocaleString() })}
                          </em>
                        )}
                        <b>{t('{count} 项', { count: stats.overview.unassigned })}</b>
                      </span>
                    </div>
                    <div className="usage-dim-bar muted" aria-hidden="true">
                      <i
                        style={{
                          width: `${Math.max(3, (stats.overview.unassigned / maxProj) * 100)}%`,
                        }}
                      />
                    </div>
                  </button>
                )}
              </>
            )}

            {dimension === 'tool' &&
              (stats.byTool.length > 0 ? (
                stats.byTool.map((item) => {
                  const active = assignedTool === item.tool
                  return (
                    <button
                      key={item.tool}
                      type="button"
                      className="usage-dim-row"
                      aria-pressed={active}
                      onClick={() => {
                        clearDimensionSlice()
                        if (!active) setAssignedTool(item.tool)
                      }}
                    >
                      <div className="usage-dim-row-top">
                        <span className="usage-dim-name" title={item.name}>
                          {item.name}
                        </span>
                        <span className="usage-dim-metrics">
                          {item.calls > 0 && (
                            <em className="dim-calls">
                              {t('{count} 调用', { count: item.calls.toLocaleString() })}
                            </em>
                          )}
                          <b title={t('全局 {global} 项 · 项目 {project} 项', { global: item.globalCount, project: item.projectCount })}>
                            {t('{count} 项', { count: item.uniqueTotal })}
                          </b>
                        </span>
                      </div>
                      <div className="usage-dim-bar" aria-hidden="true">
                        <i style={{ width: `${Math.max(3, (item.uniqueTotal / maxTool) * 100)}%` }} />
                      </div>
                    </button>
                  )
                })
              ) : (
                <p className="usage-dim-empty">{t('暂无已分配的工具')}</p>
              ))}

            {dimension === 'source' && (
              <>
                {localSource && (
                  <button
                    type="button"
                    className="usage-dim-row"
                    aria-pressed={origin === '本地'}
                    onClick={() => {
                      clearDimensionSlice()
                      if (origin !== '本地') setOrigin('本地')
                    }}
                  >
                    <div className="usage-dim-row-top">
                      <span className="usage-dim-name">{t('本地维护')}</span>
                      <span className="usage-dim-metrics">
                        {localSource.calls > 0 && (
                          <em className="dim-calls">
                            {t('{count} 调用', { count: localSource.calls.toLocaleString() })}
                          </em>
                        )}
                        <b title={t('已分配 {assigned} / 共 {total} 项', { assigned: localSource.assigned, total: localSource.total })}>
                          {localSource.assigned}/{localSource.total}
                        </b>
                      </span>
                    </div>
                    <div className="usage-dim-bar" aria-hidden="true">
                      <i style={{ width: `${Math.max(3, (localSource.total / maxSrc) * 100)}%` }} />
                    </div>
                  </button>
                )}
                {stats.byUpstream.map((u) => {
                  const active = upstream === u.key
                  const displayName = u.provider === 'skillhub' ? `SkillHub · ${u.repo}` : u.repo
                  return (
                    <button
                      key={u.key}
                      type="button"
                      className="usage-dim-row"
                      aria-pressed={active}
                      onClick={() => {
                        clearDimensionSlice()
                        if (!active) setUpstream(u.key)
                      }}
                    >
                      <div className="usage-dim-row-top">
                        <span className="usage-dim-name" title={displayName}>
                          {displayName}
                        </span>
                        <span className="usage-dim-metrics">
                          {u.calls > 0 && (
                            <em className="dim-calls">
                              {t('{count} 调用', { count: u.calls.toLocaleString() })}
                            </em>
                          )}
                          <b title={t('已分配 {assigned} / 共 {total} 项', { assigned: u.assigned, total: u.total })}>
                            {u.assigned}/{u.total}
                          </b>
                        </span>
                      </div>
                      <div className="usage-dim-bar" aria-hidden="true">
                        <i style={{ width: `${Math.max(3, (u.total / maxSrc) * 100)}%` }} />
                      </div>
                    </button>
                  )
                })}
                {!localSource && stats.byUpstream.length === 0 && (
                  <p className="usage-dim-empty">{t('暂无来源数据')}</p>
                )}
              </>
            )}

            {dimension === 'tag' &&
              (stats.byTag.length > 0 ? (
                stats.byTag.map((item) => {
                  const active = tag === item.tag
                  return (
                    <button
                      key={item.tag}
                      type="button"
                      className="usage-dim-row"
                      aria-pressed={active}
                      onClick={() => {
                        clearDimensionSlice()
                        if (!active) setTag(item.tag)
                      }}
                    >
                      <div className="usage-dim-row-top">
                        <span className="usage-dim-name" title={item.tag}>
                          {item.tag}
                        </span>
                        <span className="usage-dim-metrics">
                          {item.calls > 0 && (
                            <em className="dim-calls">
                              {t('{count} 调用', { count: item.calls.toLocaleString() })}
                            </em>
                          )}
                          <b title={t('已分配 {assigned} / 共 {total} 项', { assigned: item.assigned, total: item.total })}>
                            {item.assigned}/{item.total}
                          </b>
                        </span>
                      </div>
                      <div className="usage-dim-bar" aria-hidden="true">
                        <i style={{ width: `${Math.max(3, (item.total / maxTag) * 100)}%` }} />
                      </div>
                    </button>
                  )
                })
              ) : (
                <p className="usage-dim-empty">{t('暂无资源标签')}</p>
              ))}
          </div>
        </aside>

        {/* Right Column: 调用趋势与资源排行明细 */}
        <section className="usage-right" aria-label={t('调用趋势与资源排行明细')}>
          {error && (
            <div className="usage-alert-bar">
              <Alert>{t('刷新统计失败：{error}', { error: translateBackendText(error, locale) })}</Alert>
            </div>
          )}

          {/* Compact Collapsible Trend Strip */}
          {(hasSnapshot || (report && !busy && !error)) && (
            <TrendStrip
              key={`${period}:${tool}:${kind}:${category}:${scope}:${assignedTool}:${origin}:${upstream}:${tag}`}
              buckets={buckets}
              interval={hourly ? t('按小时') : period ? t('按日') : t('按月')}
              expanded={showChart}
              onToggle={() => {
                const next = !showChart
                setShowChart(next)
                storageSet('lsh-usage-chart', next ? '1' : '0')
              }}
            />
          )}

          {/* 1-Row Table Filter Toolbar */}
          <div className="usage-table-toolbar">
            <SearchBox
              placeholder={t('搜索资源名称、来源、分类…')}
              value={query}
              set={(next) => {
                setQuery(next)
                setPage(1)
              }}
            />

            {activeSlice && (
              <div className="usage-active-filter">
                <button
                  type="button"
                  className="usage-filter-tag"
                  title={t('点击清除此维度筛选')}
                  onClick={clearDimensionSlice}
                >
                  <span>{activeSlice.label}</span>
                  <X size={13} />
                </button>
                <button
                  type="button"
                  className="icon-btn small usage-jump-btn"
                  title={t('在资源库中查看该筛选范围')}
                  aria-label={t('在资源库中查看该筛选范围')}
                  onClick={() => openInLibrary(activeSlice.filter)}
                >
                  <ArrowUpRight size={14} />
                </button>
              </div>
            )}

            <label className="usage-unused-toggle">
              <input
                type="checkbox"
                checked={showUnused}
                onChange={(e) => {
                  setShowUnused(e.target.checked)
                  setPage(1)
                }}
              />
              <span>{t('显示无记录资源')}</span>
              <small>
                {showUnused
                  ? t('含无记录库存 ({count})', { count: unusedCount })
                  : t('仅显示有调用记录')}
              </small>
            </label>
          </div>

          {/* Inner-Scrolling Data Table */}
          <div className="usage-table-viewport">
            {busy && !hasSnapshot ? (
              <div className="loading" role="status">
                <LoaderCircle className="spin" size={20} /> {t('正在扫描本机调用记录…')}
              </div>
            ) : pagedRows.length > 0 ? (
              <table className="usage-table">
                <thead>
                  <tr>
                    <th scope="col" className="col-resource">
                      {t('资源')}
                    </th>
                    <th scope="col" className="col-scope">
                      {t('分配范围')}
                    </th>
                    <th
                      scope="col"
                      className="num-col sortable"
                      aria-sort={sort === 'calls' ? 'descending' : 'none'}
                    >
                      <button type="button" onClick={() => toggleSort('calls')}>
                        {t('明确调用')}
                        {sort === 'calls' && <ArrowDown size={12} />}
                      </button>
                    </th>
                    <th
                      scope="col"
                      className="num-col sortable"
                      aria-sort={sort === 'reads' ? 'descending' : 'none'}
                    >
                      <button type="button" onClick={() => toggleSort('reads')}>
                        {t('SKILL.md 读取')}
                        {sort === 'reads' && <ArrowDown size={12} />}
                      </button>
                    </th>
                    <th
                      scope="col"
                      className="time-col sortable"
                      aria-sort={sort === 'recent' ? 'descending' : 'none'}
                    >
                      <button type="button" onClick={() => toggleSort('recent')}>
                        {t('最近使用')}
                        {sort === 'recent' && <ArrowDown size={12} />}
                      </button>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {pagedRows.map((row) => {
                    const refs = assignedMap.get(row.asset.id) || []
                    const scopeSummary = formatScopeSummary(refs, t)
                    const scopeTooltip = scopeDetails(row.asset, refs).map((s) => t(s)).join(' · ')
                    const activeRow = row.calls > 0 || row.reads > 0
                    const callBarPct = row.calls > 0 ? Math.max(6, (row.calls / maxRowCalls) * 100) : 0
                    return (
                      <tr
                        key={row.asset.id}
                        className={activeRow ? 'usage-row' : 'usage-row is-unused'}
                        onClick={() => setDetailId(row.asset.id)}
                      >
                        <td className="col-resource">
                          <button
                            type="button"
                            className="usage-resource-btn"
                            onClick={(e) => {
                              e.stopPropagation()
                              setDetailId(row.asset.id)
                            }}
                          >
                            <ResourceIcon kind={row.asset.kind} category={row.asset.category} />
                            <span className="usage-resource-text">
                              <span className="usage-resource-name" title={row.asset.name}>
                                {row.asset.name}
                              </span>
                              <small title={formatResourceMeta(row.asset, t)}>
                                {formatResourceMeta(row.asset, t)}
                              </small>
                            </span>
                          </button>
                        </td>
                        <td className="col-scope" title={scopeTooltip}>
                          {scopeSummary ? (
                            <span>{scopeSummary}</span>
                          ) : (
                            <span className="is-unassigned">{t('未分配')}</span>
                          )}
                        </td>
                        <td className="num-col">
                          <div className="usage-call-cell">
                            <span className="usage-inline-bar" aria-hidden="true">
                              {callBarPct > 0 && <i style={{ width: `${callBarPct}%` }} />}
                            </span>
                            <span className="usage-num">{row.calls.toLocaleString()}</span>
                          </div>
                        </td>
                        <td className="num-col">
                          <span className="usage-num">{row.reads.toLocaleString()}</span>
                        </td>
                        <td
                          className="time-col"
                          title={row.lastUsed ? time(row.lastUsed) : undefined}
                        >
                          {compactTime(row.lastUsed, now, t)}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            ) : !showUnused && matching.length > 0 ? (
              <Empty
                icon={<ChartNoAxesCombined />}
                title={t('当前时间范围暂无调用记录（筛选范围内共有 {count} 项库存资源）', {
                  count: matching.length,
                })}
                description={t('默认仅展示有调用或读取记录的资源；可按需展开当前筛选范围下的全部库存。')}
              >
                <button
                  type="button"
                  onClick={() => {
                    setShowUnused(true)
                    setPage(1)
                  }}
                >
                  {t('查看这 {count} 项库存资源', { count: matching.length })}
                </button>
              </Empty>
            ) : (
              <Empty
                icon={<ChartNoAxesCombined />}
                title={t('没有匹配的库存资源')}
                description={t('请调整搜索词、资源类型或清除左侧维度筛选。')}
              >
                {(activeSlice || query.trim() || kind !== 'all') && (
                  <button
                    type="button"
                    onClick={() => {
                      clearDimensionSlice()
                      setQuery('')
                      setKind('all')
                      setPage(1)
                    }}
                  >
                    {t('重置筛选条件')}
                  </button>
                )}
              </Empty>
            )}
          </div>

          {/* Pinned Bottom PaginationBar */}
          {ordered.length > 0 && (
            <PaginationBar
              total={ordered.length}
              page={safePage}
              pageSize={pageSize}
              pageSizes={[10, 15, 20, 50]}
              unit={t('项')}
              disabled={busy && !hasSnapshot}
              onPageChange={setPage}
              onPageSizeChange={(nextSize) => {
                setPageSize(nextSize)
                setPage(1)
                storageSet('lsh-usage-size', String(nextSize))
              }}
            />
          )}
        </section>
      </div>

      {selectedRow && (
        <SkillDetail
          row={selectedRow}
          refs={assignedMap.get(selectedRow.asset.id) || []}
          hourly={hourly}
          targetName={targetName}
          onLocateInLibrary={() => {
            const name = selectedRow.asset.name
            setDetailId('')
            openInLibrary({ kind: selectedRow.asset.kind, query: name })
          }}
          close={() => setDetailId('')}
        />
      )}

      {showInfo && (
        <Modal title={t('统计口径与隐私说明')} close={() => setShowInfo(false)}>
          <div className="modal-body">
            <p>
              <strong>{t('资源与多维分布：')}</strong>
              {t('左侧分类、分配项目、工具、来源与标签实时汇总自资源库清单，覆盖全部 Skill 与 Subagent。')}
            </p>
            <p>
              <strong>{t('Hook 实时采集：')}</strong>
              {t('在「Hook 绑定」中按需为各工具绑定轻量回调后，工具调用与 SKILL.md 读取会写入本机')}{' '}
              <code>.local/usage-hooks.jsonl</code>
              {t('（默认不自动改写任何工具配置，可随时暂停或全部解绑）。')}
            </p>
            <p>
              <strong>{t('历史日志回溯：')}</strong>
              {t('开启后同时解析本机 Codex 与 Claude Code JSONL 会话记录，与 Hook 事件按「工具 + 会话 + 轮次 + 资源」去重合并，明确调用优先于读取。')}
            </p>
            <p>
              <strong>{t('离线与关闭应用期间：')}</strong>
              {t('无需后台常驻守护进程。即使彻底退出桌面应用，各工具绑定的 Hook 仍会以毫秒级无窗口 CLI 将调用事件原子追加写入')}{' '}
              <code>.local/usage-hooks.jsonl</code>
              {t('（Codex 与 Claude 日志亦自动落盘），下次打开应用或切回窗口时自动增量汇总。')}
            </p>
            {report?.updated_at && (
              <small>
                {t('最近扫描：{time} · 数据源 {files} 份 · Hook 事件 {hooks} 条 · 跳过 {skipped} 项 · 库外未匹配 {unmatched} 项', {
                  time: time(report.updated_at),
                  files: report.files,
                  hooks: report.hook_events ?? 0,
                  skipped: report.skipped,
                  unmatched: report.unmatched,
                })}
              </small>
            )}
            <small>{t('统计索引仅保存在本机 .local/usage.sqlite，不记录对话正文，不随 Git 同步。')}</small>
          </div>
          <footer className="actions">
            <button type="button" className="primary" onClick={() => setShowInfo(false)}>
              {t('知道了')}
            </button>
          </footer>
        </Modal>
      )}
    </div>
  )
}
