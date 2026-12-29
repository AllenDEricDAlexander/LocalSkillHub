import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowUpRight,
  ChartNoAxesCombined,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderGit2,
  Globe2,
  Info,
  Layers,
  LoaderCircle,
  Package,
  RefreshCw,
  Tags,
} from 'lucide-react'
import { hub, errorText, providerLabels, time, toolNames, usageTools, type UsageReport } from './api'
import { categories, defaults, saveFilters, upstreamOptions, type Filters } from './catalog'
import {
  libraryStats,
  usageSummary,
  type Bucket,
  type Ranked,
  type UsagePeriod,
} from './usageStats'
import { useHub } from './state'
import { Alert, Empty, Modal, ResourceIcon, SearchBox, Select } from './ui'
import { UpstreamFilter } from './UpstreamFilter'

const periods: { value: UsagePeriod; label: string }[] = [
  { value: 'today', label: '今天' },
  { value: '24h', label: '近 24 小时' },
  { value: '7', label: '近 7 天' },
  { value: '30', label: '近 30 天' },
  { value: '', label: '全部时间' },
]

type BreakdownTab = 'category' | 'tag' | 'source' | 'project'

function Trend({ buckets, interval }: { buckets: Bucket[]; interval: string }) {
  const peak = Math.max(1, ...buckets.flatMap((bucket) => [bucket.calls, bucket.reads]))
  const magnitude = 10 ** Math.floor(Math.log10(Math.max(1, peak / 4)))
  const step = [1, 2, 5, 10].map((value) => value * magnitude).find((value) => value >= peak / 4)!
  const ceiling = Math.ceil(peak / step) * step
  const ticks = Array.from({ length: ceiling / step + 1 }, (_, index) => ceiling - index * step)
  const labelCount = Math.min(
    buckets.length,
    buckets.length <= 7 ? 7 : Math.max(6, Math.ceil(buckets.length / 6)),
  )
  const labels = new Set(
    Array.from({ length: labelCount }, (_, index) =>
      labelCount === 1 ? 0 : Math.round((index * (buckets.length - 1)) / (labelCount - 1)),
    ),
  )
  const [active, setActive] = useState(-1)
  const selected =
    buckets[active] ??
    [...buckets].reverse().find((bucket) => bucket.calls || bucket.reads) ??
    buckets[buckets.length - 1]
  return (
    <section className="usage-trend" aria-label="调用趋势">
      <div className="usage-section-head">
        <h2>
          调用趋势 <small>{interval}</small>
        </h2>
        <div className="usage-legend">
          <span>
            <i className="usage-call-key" /> 明确调用
          </span>
          <span>
            <i className="usage-read-key" /> 读取 SKILL.md
          </span>
        </div>
      </div>
      {buckets.some((bucket) => bucket.calls || bucket.reads) ? (
        <>
          <div className="usage-chart">
            <div className="usage-axis" aria-hidden="true">
              {ticks.map((tick) => (
                <span key={tick}>{tick.toLocaleString()}</span>
              ))}
            </div>
            <div className="usage-plot-scroll">
              <div
                className="usage-plot"
                data-dense={buckets.length > 7 || undefined}
                style={{ minWidth: buckets.length * 18 }}
              >
                <div className="usage-gridlines" aria-hidden="true">
                  {ticks.map((tick) => (
                    <span key={tick} />
                  ))}
                </div>
                {buckets.map((bucket, index) => {
                  const label =
                    bucket.hour ??
                    (bucket.date.length === 10 ? bucket.date.slice(5).replace('-', '/') : bucket.date)
                  const description = `${bucket.date}，明确调用 ${bucket.calls.toLocaleString()} 次，读取 SKILL.md ${bucket.reads.toLocaleString()} 次`
                  return (
                    <button
                      key={bucket.hour ? index : bucket.date}
                      type="button"
                      className={'usage-bucket' + (bucket === selected ? ' active' : '')}
                      aria-label={description}
                      aria-keyshortcuts="ArrowLeft ArrowRight Home End"
                      tabIndex={bucket === selected ? 0 : -1}
                      onPointerEnter={() => setActive(index)}
                      onFocus={() => setActive(index)}
                      onClick={() => setActive(index)}
                      onKeyDown={(event) => {
                        const column = event.currentTarget
                        const next =
                          event.key === 'ArrowRight'
                            ? column.nextElementSibling
                            : event.key === 'ArrowLeft'
                              ? column.previousElementSibling
                              : event.key === 'Home'
                                ? column.parentElement?.querySelector('.usage-bucket')
                                : event.key === 'End'
                                  ? column.parentElement?.lastElementChild
                                  : null
                        if (next instanceof HTMLButtonElement) {
                          event.preventDefault()
                          next.focus()
                        }
                      }}
                    >
                      <span className="usage-bars" aria-hidden="true">
                        <i
                          className="usage-call-key"
                          style={{ height: `${(bucket.calls / ceiling) * 100}%` }}
                        />
                        <i
                          className="usage-read-key"
                          style={{ height: `${(bucket.reads / ceiling) * 100}%` }}
                        />
                      </span>
                      <span className="usage-date" aria-hidden="true">
                        {labels.has(index) && label}
                      </span>
                    </button>
                  )
                })}
              </div>
            </div>
          </div>
          <div className="usage-chart-readout" aria-hidden="true">
            <time>{selected?.date}</time>
            <span>
              <i className="usage-call-key" /> 明确调用 <b>{selected?.calls.toLocaleString()}</b> 次
            </span>
            <span>
              <i className="usage-read-key" /> 读取 SKILL.md <b>{selected?.reads.toLocaleString()}</b> 次
            </span>
          </div>
        </>
      ) : (
        <div className="usage-empty-trend">
          <span>当前筛选范围暂无使用记录</span>
        </div>
      )}
    </section>
  )
}

function SkillDetail({
  row,
  hourly,
  targetName,
  close,
}: {
  row: Ranked
  hourly: boolean
  targetName: (id: string) => string
  close: () => void
}) {
  const records = [...row.rows].sort((a, b) => b.last_used.localeCompare(a.last_used))
  return (
    <Modal title={row.asset.name + ' · 调用明细'} close={close} wide>
      <div className="modal-body usage-detail">
        <p className="usage-detail-source">
          {row.asset.category || '未分类'} · {row.asset.upstream?.repo || '本地'} · {row.asset.slug}
        </p>
        <dl className="usage-detail-summary">
          <div>
            <dt>明确调用</dt>
            <dd>{row.calls.toLocaleString()}</dd>
          </div>
          <div>
            <dt>读取 SKILL.md</dt>
            <dd>{row.reads.toLocaleString()}</dd>
          </div>
          <div>
            <dt>最近使用</dt>
            <dd>{row.lastUsed ? time(row.lastUsed) : '—'}</dd>
          </div>
        </dl>
        <h3>当前筛选范围内的记录</h3>
        {records.length ? (
          <div className="table-panel usage-table-wrap">
            <table className="usage-table usage-records">
              <thead>
                <tr>
                  <th scope="col">{hourly ? '使用时间' : '日期 / 最近使用'}</th>
                  <th scope="col">工具 / 项目</th>
                  <th scope="col">明确调用</th>
                  <th scope="col">读取 SKILL.md</th>
                </tr>
              </thead>
              <tbody>
                {records.map((record, index) => (
                  <tr key={`${record.last_used}:${record.tool}:${record.target_id}:${index}`}>
                    <td>
                      {record.date}
                      <small>{new Date(record.last_used).toLocaleTimeString('zh-CN', { hour12: false })}</small>
                    </td>
                    <td>
                      {toolNames[record.tool]}
                      <small>{targetName(record.target_id)}</small>
                    </td>
                    <td className="usage-number">{record.calls.toLocaleString()}</td>
                    <td className="usage-number">{record.reads.toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p>当前筛选范围暂无该 Skill 的使用记录。</p>
        )}
      </div>
      <footer className="actions">
        <button type="button" onClick={close}>
          关闭
        </button>
      </footer>
    </Modal>
  )
}

export function Usage() {
  const { data, go } = useHub()
  const [report, setReport] = useState<UsageReport>()
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [breakdownTab, setBreakdownTab] = useState<BreakdownTab>('category')
  const [period, setPeriod] = useState<UsagePeriod>('30')
  const [now, setNow] = useState(() => new Date())
  const [category, setCategory] = useState('')
  const [tool, setTool] = useState('')
  const [target, setTarget] = useState('')
  const [upstream, setUpstream] = useState('')
  const [query, setQuery] = useState('')
  const [showUnused, setShowUnused] = useState(true)
  const [sort, setSort] = useState<'calls' | 'reads' | 'recent'>('calls')
  const [detail, setDetail] = useState('')
  const mounted = useRef(false)
  const pending = useRef(false)

  function openInLibrary(partial: Partial<Filters>) {
    saveFilters({ ...defaults, ...partial })
    go('library')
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
          // A failed snapshot read should still allow an incremental scan.
        }
      }
      if (!mounted.current) return
      const response = await hub<UsageReport>('usage', { refresh: true })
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
    if (period !== 'today' && period !== '24h') return
    const tick = () => setNow(new Date())
    const timer = window.setInterval(tick, 60_000)
    window.addEventListener('focus', tick)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', tick)
    }
  }, [period])

  const skills = useMemo(() => data.assets.filter((asset) => asset.kind === 'skill'), [data.assets])
  const skillCategories = useMemo(() => categories(skills), [skills])
  const upstreams = useMemo(() => upstreamOptions(skills), [skills])

  // Unfiltered usage across current period for inventory cross-stats
  const globalPeriodUsage = useMemo(
    () =>
      usageSummary(
        skills,
        report,
        { period, tool: '', target: '', upstream: '', category: '', query: '', showUnused: true, sort: 'calls' },
        now,
      ),
    [skills, report, period, now],
  )
  const inventory = useMemo(
    () => libraryStats(data.assets, data.targets, globalPeriodUsage.ranking),
    [data.assets, data.targets, globalPeriodUsage.ranking],
  )

  const { hourly, buckets, ranking, matching, used, totals, ordered } = usageSummary(
    skills,
    report,
    { period, tool, target, upstream, category, query, showUnused, sort },
    now,
  )
  const selected = ranking.get(detail)
  const targets = new Map<string, string>([
    ['global', '全局'],
    ['@workspace', '当前资源库'],
    ...data.targets
      .filter((item) => item.id !== 'global')
      .map((item): [string, string] => [item.id, item.name]),
  ])
  for (const row of report?.daily ?? [])
    if (!targets.has(row.target_id)) targets.set(row.target_id, row.target_id)
  const targetName = (id: string) => targets.get(id) ?? id
  const hasSnapshot = !!report && (!!report.updated_at || report.daily.length > 0)
  const periodLabel = periods.find((p) => p.value === period)?.label || '全部时间'
  const assignRate = inventory.overview.total
    ? Math.round((inventory.overview.assigned / inventory.overview.total) * 100)
    : 0
  const maxCategoryCount = Math.max(1, ...inventory.byCategory.map((c) => c.total))
  const maxTagCount = Math.max(1, ...inventory.byTag.map((t) => t.total))
  const maxUpstreamCount = Math.max(1, ...inventory.byUpstream.map((u) => u.total))
  const maxTargetCount = Math.max(1, ...inventory.byTarget.map((t) => t.total))

  return (
    <div className="usage-page">
      <header className="page-heading">
        <div>
          <h1>统计分析</h1>
          <p>全面盘点 Skill 与 Subagent 的用途分类、标签构成、项目覆盖率及本机调用情况。</p>
        </div>
        <button type="button" className="primary" disabled={busy} onClick={() => void load(false)}>
          {busy ? <LoaderCircle className="spin" /> : <RefreshCw />} {busy ? '正在扫描日志' : '刷新统计'}
        </button>
      </header>

      {/* Top 4 KPI Cards */}
      <section className="stats-kpi-grid" aria-label="核心盘点指标">
        <div className="stats-kpi-card">
          <div className="stats-kpi-head">
            <span>资源总规模</span>
            <Layers size={15} />
          </div>
          <div className="stats-kpi-value">
            <strong>{inventory.overview.total}</strong>
            <small>项资源</small>
          </div>
          <div className="stats-kpi-meta">
            <span>{inventory.overview.skills} Skill</span>
            <span>·</span>
            <span>{inventory.overview.subagents} Subagent</span>
            <span>·</span>
            <span>本地 {inventory.overview.local} / 上游 {inventory.overview.tracked}</span>
          </div>
        </div>

        <div className="stats-kpi-card">
          <div className="stats-kpi-head">
            <span>用途分类与标签</span>
            <Tags size={15} />
          </div>
          <div className="stats-kpi-value">
            <strong>{inventory.overview.categoriesCount}</strong>
            <small>个分类 · {inventory.byTag.length} 个标签</small>
          </div>
          <div className="stats-kpi-meta">
            {inventory.overview.uncategorized > 0 ? (
              <button
                type="button"
                className="link"
                onClick={() => openInLibrary({ category: '未分类' })}
              >
                {inventory.overview.uncategorized} 项未分类，前往整理 <ArrowUpRight size={13} />
              </button>
            ) : (
              <span>全部资源均已设置用途分类</span>
            )}
          </div>
        </div>

        <div className="stats-kpi-card">
          <div className="stats-kpi-head">
            <span>分配与项目覆盖</span>
            <Folder size={15} />
          </div>
          <div className="stats-kpi-value">
            <strong>{inventory.overview.assigned}</strong>
            <small>
              / {inventory.overview.total} ({assignRate}%)
            </small>
          </div>
          <span className="usage-coverage" aria-hidden="true">
            <i style={{ width: `${assignRate}%` }} />
          </span>
          <div className="stats-kpi-meta">
            <span>
              全局 {inventory.overview.globalAssigned} · {inventory.overview.projectCount} 个项目
            </span>
            {inventory.overview.unassigned > 0 && (
              <button
                type="button"
                className="link"
                onClick={() => openInLibrary({ scope: '-none' })}
              >
                未分配 {inventory.overview.unassigned}
              </button>
            )}
          </div>
        </div>

        <div className="stats-kpi-card">
          <div className="stats-kpi-head">
            <span>本机调用热度（{periodLabel}）</span>
            <ChartNoAxesCombined size={15} />
          </div>
          <div className="stats-kpi-value">
            <strong>{globalPeriodUsage.totals.calls.toLocaleString()}</strong>
            <small>次调用 · 读取 {globalPeriodUsage.totals.reads.toLocaleString()}</small>
          </div>
          <div className="stats-kpi-meta">
            <span>
              有记录 Skill {globalPeriodUsage.used} / {skills.length} 项
            </span>
          </div>
        </div>
      </section>

      {/* Multi-dimensional Inventory & Category Statistics Panel */}
      {data.assets.length > 0 && (
        <section className="stats-panel" aria-label="资源多维构成统计">
          <div className="stats-panel-header">
            <div className="segments" role="group" aria-label="统计维度">
              <button
                type="button"
                aria-pressed={breakdownTab === 'category'}
                onClick={() => setBreakdownTab('category')}
              >
                按用途分类 ({inventory.byCategory.length})
              </button>
              <button
                type="button"
                aria-pressed={breakdownTab === 'tag'}
                onClick={() => setBreakdownTab('tag')}
              >
                按场景标签 ({inventory.byTag.length})
              </button>
              <button
                type="button"
                aria-pressed={breakdownTab === 'source'}
                onClick={() => setBreakdownTab('source')}
              >
                按来源与上游 ({inventory.byUpstream.length + (inventory.overview.local ? 1 : 0)})
              </button>
              <button
                type="button"
                aria-pressed={breakdownTab === 'project'}
                onClick={() => setBreakdownTab('project')}
              >
                按项目与工具 ({inventory.byTarget.length})
              </button>
            </div>
            <small className="stats-panel-hint">
              点击分类可联动筛选下方调用排行，点击右侧箭头直达对应资源库列表
            </small>
          </div>

          {breakdownTab === 'category' && (
            <div className="stats-breakdown-list">
              <div className="stats-breakdown-head category-grid">
                <span>用途分类</span>
                <span>数量与占比</span>
                <span>分配覆盖</span>
                <span>{periodLabel}调用 / 读取</span>
                <span aria-hidden="true" />
              </div>
              {inventory.byCategory.map((item) => {
                const activeCat = category === item.category
                return (
                  <div
                    key={item.category}
                    className={'stats-breakdown-row category-grid' + (activeCat ? ' selected' : '')}
                  >
                    <div className="stats-cat-cell">
                      <button
                        type="button"
                        className="stats-cat-select"
                        aria-pressed={activeCat}
                        title={activeCat ? '点击取消分类筛选' : `点击筛选「${item.category}」的调用记录`}
                        onClick={() => setCategory(activeCat ? '' : item.category)}
                      >
                        <ResourceIcon
                          kind={item.skills > 0 ? 'skill' : 'subagent'}
                          category={item.category}
                        />
                        <span className="stats-cat-title">
                          <strong>{item.category}</strong>
                          <small>
                            {item.skills > 0 && `${item.skills} Skill`}
                            {item.skills > 0 && item.subagents > 0 && ' · '}
                            {item.subagents > 0 && `${item.subagents} Subagent`}
                            {item.topTags.length > 0 && ` · ${item.topTags.join('、')}`}
                          </small>
                        </span>
                      </button>
                    </div>
                    <div className="stats-bar-cell">
                      <div className="stats-bar-track" aria-hidden="true">
                        <i style={{ width: `${(item.total / maxCategoryCount) * 100}%` }} />
                      </div>
                      <span className="stats-bar-label">
                        <b>{item.total}</b> <small>({item.share}%)</small>
                      </span>
                    </div>
                    <div className="stats-num-cell">
                      <b>{item.assigned}</b> <small>/ {item.total}</small>
                    </div>
                    <div className="stats-num-cell">
                      <b>{item.calls}</b> <small>调用 · {item.reads} 读取</small>
                    </div>
                    <div className="stats-action-cell">
                      <button
                        type="button"
                        className="icon-btn small"
                        title={`在资源库查看「${item.category}」`}
                        aria-label={`在资源库查看 ${item.category}`}
                        onClick={() => openInLibrary({ category: item.category })}
                      >
                        <ArrowUpRight />
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}

          {breakdownTab === 'tag' && (
            <div className="stats-breakdown-list">
              {inventory.byTag.length ? (
                <>
                  <div className="stats-breakdown-head category-grid">
                    <span>场景标签</span>
                    <span>资源数量</span>
                    <span>已分配</span>
                    <span>{periodLabel}调用 / 读取</span>
                    <span aria-hidden="true" />
                  </div>
                  {inventory.byTag.map((item) => (
                    <div key={item.tag} className="stats-breakdown-row category-grid">
                      <div className="stats-cat-cell">
                        <span className="stats-tag-badge">{item.tag}</span>
                        <small className="stats-subtext">{item.categories.join('、')}</small>
                      </div>
                      <div className="stats-bar-cell">
                        <div className="stats-bar-track" aria-hidden="true">
                          <i style={{ width: `${(item.total / maxTagCount) * 100}%` }} />
                        </div>
                        <span className="stats-bar-label">
                          <b>{item.total}</b>
                        </span>
                      </div>
                      <div className="stats-num-cell">
                        <b>{item.assigned}</b> <small>/ {item.total}</small>
                      </div>
                      <div className="stats-num-cell">
                        <b>{item.calls}</b> <small>调用 · {item.reads} 读取</small>
                      </div>
                      <div className="stats-action-cell">
                        <button
                          type="button"
                          className="icon-btn small"
                          title={`在资源库筛选标签「${item.tag}」`}
                          aria-label={`在资源库筛选标签 ${item.tag}`}
                          onClick={() => openInLibrary({ tag: item.tag })}
                        >
                          <ArrowUpRight />
                        </button>
                      </div>
                    </div>
                  ))}
                </>
              ) : (
                <div className="stats-empty-note">当前资源尚未添加场景标签，可在资源库编辑标签补充分类。</div>
              )}
            </div>
          )}

          {breakdownTab === 'source' && (
            <div className="stats-source-section">
              <div className="stats-source-cards">
                {inventory.bySource.map((src) => (
                  <button
                    key={src.key}
                    type="button"
                    className="stats-source-card"
                    onClick={() => openInLibrary({ origin: src.key })}
                  >
                    {src.key === '本地' ? <Package size={17} /> : <FolderGit2 size={17} />}
                    <div>
                      <strong>
                        {src.label} · {src.total} 项
                      </strong>
                      <small>
                        {src.skills} Skill{src.subagents > 0 ? ` · ${src.subagents} Subagent` : ''} · 已分配{' '}
                        {src.assigned}
                      </small>
                    </div>
                    <ArrowUpRight size={15} className="stats-card-arrow" />
                  </button>
                ))}
              </div>
              {inventory.byUpstream.length > 0 && (
                <div className="stats-breakdown-list">
                  <div className="stats-breakdown-head category-grid">
                    <span>上游仓库 / 包</span>
                    <span>资源数量</span>
                    <span>已分配</span>
                    <span>{periodLabel}调用 / 读取</span>
                    <span aria-hidden="true" />
                  </div>
                  {inventory.byUpstream.map((u) => (
                    <div key={u.key} className="stats-breakdown-row category-grid">
                      <div className="stats-cat-cell">
                        <strong>{u.repo}</strong>
                        <small className="stats-subtext">
                          {providerLabels[u.provider]}
                          {u.skills > 0 ? ` · ${u.skills} Skill` : ''}
                          {u.subagents > 0 ? ` · ${u.subagents} Subagent` : ''}
                        </small>
                      </div>
                      <div className="stats-bar-cell">
                        <div className="stats-bar-track" aria-hidden="true">
                          <i style={{ width: `${(u.total / maxUpstreamCount) * 100}%` }} />
                        </div>
                        <span className="stats-bar-label">
                          <b>{u.total}</b>
                        </span>
                      </div>
                      <div className="stats-num-cell">
                        <b>{u.assigned}</b> <small>/ {u.total}</small>
                      </div>
                      <div className="stats-num-cell">
                        <b>{u.calls}</b> <small>调用 · {u.reads} 读取</small>
                      </div>
                      <div className="stats-action-cell">
                        <button
                          type="button"
                          className="icon-btn small"
                          title={`在资源库查看 ${u.repo}`}
                          aria-label={`在资源库查看 ${u.repo}`}
                          onClick={() => openInLibrary({ upstream: u.key })}
                        >
                          <ArrowUpRight />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {breakdownTab === 'project' && (
            <div className="stats-project-section">
              {inventory.byTool.length > 0 && (
                <div className="stats-tool-pills">
                  <span className="stats-tool-label">已分配工具分布：</span>
                  {inventory.byTool.map((item) => (
                    <button
                      key={item.tool}
                      type="button"
                      className="category-pill"
                      onClick={() => openInLibrary({ tool: item.tool })}
                    >
                      {item.name}
                      <span>
                        共 {item.uniqueTotal}（全局 {item.globalCount} / 项目 {item.projectCount}）
                      </span>
                    </button>
                  ))}
                </div>
              )}
              <div className="stats-breakdown-list">
                <div className="stats-breakdown-head category-grid">
                  <span>作用域 / 项目</span>
                  <span>启用资源数</span>
                  <span>分配工具</span>
                  <span>主要用途分类构成</span>
                  <span aria-hidden="true" />
                </div>
                {inventory.byTarget.map((t) => (
                  <div key={t.id} className="stats-breakdown-row category-grid">
                    <div className="stats-cat-cell">
                      <span className="stats-target-name">
                        {t.isGlobal ? <Globe2 size={15} /> : <Folder size={15} />}
                        <strong>{t.name}</strong>
                        {!t.bound && <span className="chip unbound">待绑定</span>}
                      </span>
                    </div>
                    <div className="stats-bar-cell">
                      <div className="stats-bar-track" aria-hidden="true">
                        <i style={{ width: `${(t.total / maxTargetCount) * 100}%` }} />
                      </div>
                      <span className="stats-bar-label">
                        <b>{t.total}</b>
                      </span>
                    </div>
                    <div className="stats-num-cell">
                      {t.toolsUsed.map((k) => toolNames[k]).join('、') || <small>未分配</small>}
                    </div>
                    <div className="stats-num-cell">
                      <small>
                        {t.topCategories.map((c) => `${c.category} ${c.count}`).join(' · ') || '—'}
                      </small>
                    </div>
                    <div className="stats-action-cell">
                      <button
                        type="button"
                        className="icon-btn small"
                        title={`前往${t.isGlobal ? '全局分配' : t.name}`}
                        aria-label={`前往 ${t.name}`}
                        onClick={() => (t.isGlobal ? go('global') : go('projects', t.id))}
                      >
                        <ArrowUpRight />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>
      )}

      {/* Usage Log Section */}
      <div className="usage-section-divider">
        <h2>本机 Skill 调用日志分析</h2>
      </div>
      <div className="toolbar usage-filters" role="group" aria-label="统计筛选">
        <div className="segments" role="group" aria-label="统计时间范围">
          {periods.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              aria-pressed={period === value}
              onClick={() => {
                setNow(new Date())
                setPeriod(value)
              }}
            >
              {label}
            </button>
          ))}
        </div>
        <Select label="按用途分类筛选" value={category} onChange={setCategory}>
          <option value="">全部用途分类</option>
          {skillCategories.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </Select>
        <Select label="按工具筛选" value={tool} onChange={setTool}>
          <option value="">Codex 和 Claude Code</option>
          {usageTools.map((key) => (
            <option key={key} value={key}>
              {toolNames[key]}
            </option>
          ))}
        </Select>
        <Select label="按项目筛选" value={target} onChange={setTarget}>
          <option value="">全部项目 / 全局</option>
          {[...targets].map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </Select>
        <UpstreamFilter value={upstream} options={upstreams} onChange={setUpstream} />
        <SearchBox placeholder="搜索 Skill、分类或标签" value={query} set={setQuery} />
      </div>
      <Alert>{error && `刷新统计失败。${hasSnapshot ? '下方仍为最近一次统计结果。' : ''}\n${error}`}</Alert>
      <div className="usage-scan-bar">
        <div className="usage-scan-status" role="status">
          <span>{report?.updated_at ? `最近扫描 ${time(report.updated_at)}` : '尚无扫描结果'}</span>
          {report?.updated_at && (
            <span>
              日志 {report.files.toLocaleString()} 份 · 跳过 {report.skipped.toLocaleString()} 项 · 未匹配{' '}
              {report.unmatched.toLocaleString()} 项
            </span>
          )}
          {busy && <span>增量扫描中…</span>}
        </div>
        <details className="usage-explanation" open={!hasSnapshot && !busy}>
          <summary>
            <Info size={14} /> 统计口径与隐私 <ChevronDown size={12} className="usage-disclosure" />
          </summary>
          <p>
            上方分类与盘点数据实时取自当前仓库资源与分配清单；下方调用趋势仅统计本机 Codex 和 Claude Code
            会话日志。同一轮里的同一个 Skill 只计一次，优先统计明确调用，仅有文件读取证据时计入「读取
            SKILL.md」。
          </p>
          <p>统计索引保存在本机 .local/usage.sqlite，不保存对话正文或命令，不随 Git 同步。</p>
        </details>
      </div>
      {report?.warnings.length ? (
        <details className="issues usage-warnings">
          <summary>扫描提示（{report.warnings.length}）</summary>
          <ul>
            {report.warnings.map((warning, index) => (
              <li key={index}>{warning}</li>
            ))}
          </ul>
        </details>
      ) : null}
      {hasSnapshot || (report && !busy && !error) ? (
        <>
          <div className="usage-overview">
            <dl className="usage-metrics" aria-label="使用概况">
              <div>
                <dt>
                  <i className="usage-call-key" />
                  明确调用
                </dt>
                <dd>
                  {totals.calls.toLocaleString()}
                  <small>次</small>
                </dd>
                <dd className="usage-metric-note">明确选择或通过 Skill 工具调用</dd>
              </div>
              <div>
                <dt>
                  <i className="usage-read-key" />
                  读取 SKILL.md
                </dt>
                <dd>
                  {totals.reads.toLocaleString()}
                  <small>次</small>
                </dd>
                <dd className="usage-metric-note">仅有文件读取时的使用线索</dd>
              </div>
              <div>
                <dt>有使用记录的 Skill</dt>
                <dd>
                  {used.toLocaleString()}
                  <small> / {matching.length.toLocaleString()}</small>
                </dd>
                <dd className="usage-metric-note">
                  <span className="usage-coverage" aria-hidden="true">
                    <i style={{ width: `${matching.length ? (used / matching.length) * 100 : 0}%` }} />
                  </span>
                  当前筛选范围内
                </dd>
              </div>
            </dl>
            <Trend
              key={period + ':' + category}
              buckets={buckets}
              interval={hourly ? '按小时统计' : period ? '按日统计' : '按月统计'}
            />
          </div>
          <section className="usage-ranking" aria-label="使用排行">
            <div className="usage-section-head">
              <h2>
                Skill 使用排行 {category && <span className="chip blue">{category}</span>}{' '}
                <small>{ordered.length} 项</small>
              </h2>
              <div className="usage-ranking-options">
                {category && (
                  <button type="button" className="link" onClick={() => setCategory('')}>
                    清除分类筛选
                  </button>
                )}
                <label>
                  <input
                    type="checkbox"
                    checked={showUnused}
                    onChange={(e) => setShowUnused(e.target.checked)}
                  />
                  显示无记录 Skill
                </label>
                <Select value={sort} label="排行排序" onChange={(value) => setSort(value as typeof sort)}>
                  <option value="calls">按明确调用排序</option>
                  <option value="reads">按读取次数排序</option>
                  <option value="recent">按最近使用排序</option>
                </Select>
              </div>
            </div>
            {ordered.length ? (
              <div className="usage-table-wrap">
                <table className="usage-table">
                  <thead>
                    <tr>
                      <th scope="col" className="usage-rank">
                        排名
                      </th>
                      <th scope="col">Skill</th>
                      <th scope="col">用途分类</th>
                      <th scope="col" aria-sort={sort === 'calls' ? 'descending' : undefined}>
                        明确调用
                      </th>
                      <th scope="col" aria-sort={sort === 'reads' ? 'descending' : undefined}>
                        读取 SKILL.md
                      </th>
                      <th scope="col" aria-sort={sort === 'recent' ? 'descending' : undefined}>
                        最近使用
                      </th>
                      <th scope="col">
                        <span className="usage-sr-only">详情</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {ordered.map((row, index) => (
                      <tr key={row.asset.id} className={row.calls || row.reads ? '' : 'usage-unused'}>
                        <td className="usage-rank">{row.calls || row.reads ? index + 1 : '—'}</td>
                        <td>
                          <button
                            type="button"
                            className="usage-name"
                            onClick={() => setDetail(row.asset.id)}
                          >
                            <ResourceIcon kind="skill" category={row.asset.category} />
                            <span>
                              <strong title={row.asset.name}>{row.asset.name}</strong>
                              <small title={`${row.asset.upstream?.repo || '本地'} · ${row.asset.slug}`}>
                                {row.asset.upstream?.repo || '本地'} · {row.asset.slug}
                              </small>
                            </span>
                          </button>
                        </td>
                        <td>
                          <button
                            type="button"
                            className="resource-cat-badge clickable"
                            onClick={() =>
                              setCategory(category === row.asset.category ? '' : row.asset.category)
                            }
                          >
                            {row.asset.category || '未分类'}
                          </button>
                        </td>
                        <td className="usage-number">{row.calls.toLocaleString()}</td>
                        <td className="usage-number">{row.reads.toLocaleString()}</td>
                        <td className="usage-last-cell">{row.lastUsed ? time(row.lastUsed) : '—'}</td>
                        <td>
                          <button
                            type="button"
                            aria-label={`查看 ${row.asset.name} 调用明细`}
                            className="icon-btn small"
                            onClick={() => setDetail(row.asset.id)}
                          >
                            <ChevronRight />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <Empty
                icon={<ChartNoAxesCombined />}
                title={matching.length ? '当前筛选范围暂无使用记录' : '没有符合条件的 Skill'}
                description={
                  matching.length
                    ? '可以勾选显示无记录 Skill，或调整时间与分类范围。'
                    : '调整分类、上游或名称筛选后查看统计。'
                }
              />
            )}
          </section>
          {selected && (
            <SkillDetail row={selected} hourly={hourly} close={() => setDetail('')} targetName={targetName} />
          )}
        </>
      ) : busy ? (
        <div className="loading" role="status">
          <LoaderCircle className="spin" size={21} /> 正在扫描本地记录
        </div>
      ) : (
        <Empty
          icon={<ChartNoAxesCombined />}
          title="暂无调用日志记录"
          description="点击右上角刷新统计以重新扫描本机 Codex 与 Claude Code 日志。"
        />
      )}
    </div>
  )
}
