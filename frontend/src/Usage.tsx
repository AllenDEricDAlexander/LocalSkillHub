import { useEffect, useMemo, useRef, useState } from 'react'
import { ChartNoAxesCombined, ChevronRight, LoaderCircle, RefreshCw } from 'lucide-react'
import { hub, errorText, time, toolNames, usageTools, type UsageDailyRow, type UsageReport } from './api'
import { upstreamOptions } from './catalog'
import { usageSummary, trendBuckets, type Ranked } from './usageStats'
import { useHub } from './state'
import { Alert, Empty, Modal, ResourceIcon, SearchBox, Select } from './ui'
import { UpstreamFilter } from './UpstreamFilter'

const periods = [
  { value: '7', label: '近 7 天' },
  { value: '30', label: '近 30 天' },
  { value: '', label: '全部时间' },
]
function Trend({ rows, days }: { rows: UsageDailyRow[]; days: string[] }) {
  const buckets = trendBuckets(rows, days)
  const peak = Math.max(1, ...buckets.flatMap((bucket) => [bucket.calls, bucket.reads]))
  return (
    <section className="table-panel usage-trend" aria-label="调用趋势">
      <div className="usage-section-head">
        <h2>
          调用趋势 <small>{days.length ? '按日' : '按月'}</small>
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
      {rows.length ? (
        <div className="usage-chart">
          <div className="usage-axis" aria-hidden="true">
            <span>{peak}</span>
            <span>0</span>
          </div>
          <div className="usage-plot-scroll">
            <div className="usage-plot" style={{ minWidth: Math.max(0, buckets.length * 17) }}>
              {buckets.map((bucket, index) => {
                const description = `${bucket.date}，明确调用 ${bucket.calls} 次，读取 SKILL.md ${bucket.reads} 次`
                const showLabel =
                  buckets.length <= 7 ||
                  index === 0 ||
                  index === buckets.length - 1 ||
                  index % Math.ceil(buckets.length / 6) === 0
                return (
                  <div className="usage-bucket" key={bucket.date} title={description}>
                    <div className="usage-bars" role="img" aria-label={description}>
                      <i className="usage-call-key" style={{ height: `${(bucket.calls / peak) * 100}%` }} />
                      <i className="usage-read-key" style={{ height: `${(bucket.reads / peak) * 100}%` }} />
                    </div>
                    <span className="usage-date" aria-hidden="true">
                      {showLabel && (days.length ? bucket.date.slice(5).replace('-', '/') : bucket.date)}
                    </span>
                  </div>
                )
              })}
            </div>
          </div>
        </div>
      ) : (
        <div className="usage-empty-trend">当前筛选范围暂无使用记录</div>
      )}
    </section>
  )
}

function SkillDetail({
  row,
  targetName,
  close,
}: {
  row: Ranked
  targetName: (id: string) => string
  close: () => void
}) {
  const records = [...row.rows].sort((a, b) => b.last_used.localeCompare(a.last_used))
  return (
    <Modal title={row.asset.name + ' · 调用明细'} close={close} wide>
      <div className="modal-body usage-detail">
        <p className="usage-detail-source">
          {row.asset.upstream?.repo || '本地'} · {row.asset.slug}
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
                  <th scope="col">日期 / 最近使用</th>
                  <th scope="col">工具 / 项目</th>
                  <th scope="col">明确调用</th>
                  <th scope="col">读取 SKILL.md</th>
                </tr>
              </thead>
              <tbody>
                {records.map((record) => (
                  <tr key={`${record.date}:${record.tool}:${record.target_id}`}>
                    <td>
                      {record.date}
                      <small>{time(record.last_used)}</small>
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
  const { data } = useHub()
  const [report, setReport] = useState<UsageReport>()
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [period, setPeriod] = useState('30')
  const [tool, setTool] = useState('')
  const [target, setTarget] = useState('')
  const [upstream, setUpstream] = useState('')
  const [query, setQuery] = useState('')
  const [showUnused, setShowUnused] = useState(true)
  const [sort, setSort] = useState<'calls' | 'reads' | 'recent'>('calls')
  const [detail, setDetail] = useState('')
  const mounted = useRef(false)
  const pending = useRef(false)

  async function load(initial: boolean) {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setError('')
    try {
      if (initial) {
        try {
          const snapshot = await hub<UsageReport>('usage', { refresh: false })
          if (mounted.current) setReport(snapshot)
        } catch {
          // A failed snapshot read should still allow an incremental scan.
        }
      }
      if (!mounted.current) return
      const response = await hub<UsageReport>('usage', { refresh: true })
      if (mounted.current) setReport(response)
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

  const skills = useMemo(() => data.assets.filter((asset) => asset.kind === 'skill'), [data.assets])
  const upstreams = useMemo(() => upstreamOptions(skills), [skills])
  const { days, rows, ranking, matching, used, totals, ordered } = usageSummary(skills, report?.daily ?? [], {
    period,
    tool,
    target,
    upstream,
    query,
    showUnused,
    sort,
  })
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

  return (
    <div className="usage-page">
      <header className="page-heading">
        <div>
          <h1>调用统计</h1>
          <p>当前设备 Codex 与 Claude Code 的 Skill 使用频率与分布</p>
        </div>
        <button type="button" className="primary" disabled={busy} onClick={() => void load(false)}>
          {busy ? <LoaderCircle className="spin" /> : <RefreshCw />} {busy ? '正在扫描' : '刷新统计'}
        </button>
      </header>
      <div className="toolbar usage-filters">
        <div className="segments" role="group" aria-label="统计时间范围">
          {periods.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              aria-pressed={period === value}
              onClick={() => setPeriod(value)}
            >
              {label}
            </button>
          ))}
        </div>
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
        <SearchBox placeholder="搜索 Skill 名称" value={query} set={setQuery} />
      </div>
      <Alert>{error && `刷新统计失败。${hasSnapshot ? '下方仍为最近一次统计结果。' : ''}\n${error}`}</Alert>
      <div className="usage-scan-status" role="status">
        {report?.updated_at ? `最近扫描 ${time(report.updated_at)}` : '尚无扫描结果'}
        {report?.updated_at && (
          <span>
            　日志 {report.files.toLocaleString()} 份 · 跳过 {report.skipped.toLocaleString()} 项 · 未匹配{' '}
            {report.unmatched.toLocaleString()} 项
          </span>
        )}
        {busy && <span>　增量扫描中…</span>}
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
      <details className="usage-explanation" open={!hasSnapshot && !busy}>
        <summary>统计口径与隐私</summary>
        <p>
          同一轮里的同一个 Skill 只计一次。优先统计明确选择或 Skill 工具调用，只有文件读取证据时才计入「读取
          SKILL.md」。客户端未记录的使用无法还原。项目取自会话工作目录或技能路径，未匹配到已绑定项目时归入全局。
        </p>
        <p>
          仅读取本机 Codex 和 Claude Code 会话日志。未匹配项包括库外 Skill
          和无法区分的版本。统计索引保存在本机，不保存对话正文或命令，不随 Git 同步。
        </p>
      </details>
      {hasSnapshot || (report && !busy && !error) ? (
        <>
          <dl className="usage-metrics">
            <div>
              <dt>
                <i className="usage-call-key" />
                明确调用
              </dt>
              <dd>
                {totals.calls.toLocaleString()}
                <small>次</small>
              </dd>
              <p>明确选择或通过 Skill 工具调用</p>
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
              <p>从文件读取推断的使用线索</p>
            </div>
            <div>
              <dt>有使用记录的 Skill</dt>
              <dd>
                {used.toLocaleString()}
                <small> / {matching.length.toLocaleString()}</small>
              </dd>
              <p>当前筛选范围</p>
            </div>
          </dl>
          <Trend rows={rows} days={days} />
          <section className="table-panel usage-ranking" aria-label="使用排行">
            <div className="usage-section-head">
              <h2>
                Skill 使用排行 <small>{ordered.length} 项</small>
              </h2>
              <div className="usage-ranking-options">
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
                            <ResourceIcon kind="skill" />
                            <span>
                              <strong title={row.asset.name}>{row.asset.name}</strong>
                              <small title={`${row.asset.upstream?.repo || '本地'} · ${row.asset.slug}`}>
                                {row.asset.upstream?.repo || '本地'} · {row.asset.slug}
                              </small>
                            </span>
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
                    ? '可以勾选显示无记录 Skill，或调整时间与项目范围。'
                    : '调整上游或名称筛选后查看统计。'
                }
              />
            )}
          </section>
          {selected && <SkillDetail row={selected} close={() => setDetail('')} targetName={targetName} />}
        </>
      ) : busy ? (
        <div className="loading" role="status">
          <LoaderCircle className="spin" size={21} /> 正在扫描本地记录
        </div>
      ) : (
        <Empty
          icon={<ChartNoAxesCombined />}
          title="暂无统计结果"
          description="刷新统计以重新扫描本机日志。"
        />
      )}
    </div>
  )
}
