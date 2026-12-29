import {
  assignedIds,
  providerLabels,
  toolNames,
  tools,
  usageTools,
  type Asset,
  type Kind,
  type Project,
  type Provider,
  type Tool,
  type UsageDailyRow,
  type UsageReport,
} from '../platform/api'
import {
  assignments,
  categories,
  matchesOrigin,
  matchesScope,
  matchesTool,
  matchesUpstream,
  repoKey,
  sourceLabel,
} from '../library/catalog'

type Counts = { calls: number; reads: number }
export type Ranked = Counts & { asset: Asset; lastUsed: string; rows: UsageDailyRow[] }
export type Bucket = Counts & { date: string; hour?: string }
export type UsagePeriod = 'today' | '24h' | '7' | '30' | ''
const HOUR = 60 * 60 * 1000
const two = (value: number) => String(value).padStart(2, '0')
const trackedToolSet = new Set<string>(usageTools)

function localDate(date: Date) {
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`
}

function clock(date: Date) {
  return `${two(date.getHours())}:${two(date.getMinutes())}`
}

function hourlyBuckets(rows: UsageDailyRow[], start: number, end: number): Bucket[] {
  // Use elapsed hours so a local day can have 23 or 25 hours. The last bucket
  // includes the end instant without creating an extra bar for a 24h window.
  const length = Math.max(1, Math.ceil((end - start) / HOUR))
  const buckets = Array.from({ length }, (_, i) => {
    const from = new Date(start + i * HOUR)
    const to = new Date(Math.min(end, start + (i + 1) * HOUR))
    const day = localDate(from).slice(5).replace('-', '/')
    const next = localDate(to).slice(5).replace('-', '/')
    const range = day === next ? clock(to) : next + ' ' + clock(to)
    return { date: `${day} ${clock(from)} – ${range}`, hour: clock(from), calls: 0, reads: 0 }
  })
  for (const row of rows) {
    const i = Math.floor((Date.parse(row.last_used) - start) / HOUR)
    const bucket = buckets[Math.min(i, length - 1)]
    bucket.calls += row.calls
    bucket.reads += row.reads
  }
  return buckets
}

function datesIn(period: string, today: Date) {
  if (!period) return []
  const dates: string[] = []
  for (let offset = Number(period) - 1; offset >= 0; offset--) {
    const day = new Date(today)
    day.setDate(day.getDate() - offset)
    dates.push(localDate(day))
  }
  return dates
}

function tally(rows: Counts[]) {
  return rows.reduce((total, row) => ({ calls: total.calls + row.calls, reads: total.reads + row.reads }), {
    calls: 0,
    reads: 0,
  })
}

export function trendBuckets(rows: UsageDailyRow[], days: string[]): Bucket[] {
  const groups = new Map(days.map((date) => [date, { date, calls: 0, reads: 0 }]))
  if (!days.length && rows.length) {
    const months = rows.map((row) => row.date.slice(0, 7)).sort()
    const [year, month] = months[0].split('-').map(Number)
    const current = new Date(year, month - 1, 1)
    const [endYear, endMonth] = months[months.length - 1].split('-').map(Number)
    const end = new Date(endYear, endMonth - 1, 1)
    while (current <= end) {
      const date = localDate(current).slice(0, 7)
      groups.set(date, { date, calls: 0, reads: 0 })
      current.setMonth(current.getMonth() + 1)
    }
  }
  for (const row of rows) {
    const bucket = groups.get(days.length ? row.date : row.date.slice(0, 7))
    if (bucket) {
      bucket.calls += row.calls
      bucket.reads += row.reads
    }
  }
  return [...groups.values()]
}

export type UsageFilters = {
  period: UsagePeriod
  tool: string
  target: string
  upstream: string
  origin?: string
  category?: string
  tag?: string
  scope?: string
  assignedTool?: Tool | ''
  kind?: Kind | 'all'
  targets?: Project[]
  query: string
  showUnused: boolean
  sort: 'calls' | 'reads' | 'recent'
}

export function usageSummary(
  skills: Asset[],
  report: Pick<UsageReport, 'daily' | 'recent'> | undefined,
  {
    period,
    tool,
    target,
    upstream,
    origin = '',
    category = '',
    tag = '',
    scope = '',
    assignedTool = '',
    kind = 'all',
    targets = [],
    query,
    showUnused,
    sort,
  }: UsageFilters,
  today = new Date(),
) {
  const search = query.normalize('NFKC').trim().toLowerCase()
  const assignedMap = scope ? assignments(skills, targets) : undefined
  const matching = skills.filter(
    (asset) =>
      (!kind || kind === 'all' || asset.kind === kind) &&
      (!category || (asset.category || '未分类') === category) &&
      (!tag || asset.tags.includes(tag)) &&
      matchesOrigin(asset, origin) &&
      matchesUpstream(asset, upstream) &&
      (!scope || matchesScope(asset, assignedMap?.get(asset.id) || [], scope, targets)) &&
      (!assignedTool || matchesTool(asset, targets, assignedTool)) &&
      (!search ||
        `${asset.name} ${asset.slug} ${asset.category || '未分类'} ${sourceLabel(asset)} ${asset.upstream?.repo || ''} ${asset.tags.join(' ')}`
          .normalize('NFKC')
          .toLowerCase()
          .includes(search)),
  )
  const ranking = new Map<string, Ranked>(
    matching.map((asset) => [asset.id, { asset, calls: 0, reads: 0, lastUsed: '', rows: [] }]),
  )
  const hourly = period === 'today' || period === '24h'
  const end = today.getTime()
  const start = period === 'today' ? new Date(today).setHours(0, 0, 0, 0) : end - 24 * HOUR
  const days = hourly ? [] : datesIn(period, today)
  // A daily total can contain observations on both sides of the 24h cutoff.
  const records = hourly ? report?.recent : report?.daily
  const untrackedAssignedTool = !!assignedTool && !trackedToolSet.has(assignedTool)
  const rows = untrackedAssignedTool
    ? []
    : (records ?? []).filter((row) => {
        if (
          !ranking.has(row.asset_id) ||
          (tool && row.tool !== tool) ||
          (assignedTool && row.tool !== assignedTool) ||
          (target && row.target_id !== target)
        ) {
          return false
        }
        if (hourly) {
          const timestamp = Date.parse(row.last_used)
          return timestamp >= start && timestamp <= end
        }
        return !period || (row.date >= days[0] && row.date <= days[days.length - 1])
      })
  for (const row of rows) {
    const entry = ranking.get(row.asset_id)!
    entry.calls += row.calls
    entry.reads += row.reads
    entry.rows.push(row)
    if (!entry.lastUsed || row.last_used > entry.lastUsed) entry.lastUsed = row.last_used
  }
  const used = [...ranking.values()].filter((row) => row.calls || row.reads).length
  const totals = tally(rows)
  const ordered = [...ranking.values()]
    .filter((row) => showUnused || row.calls || row.reads)
    .sort((a, b) => {
      const recent = b.lastUsed.localeCompare(a.lastUsed)
      const calls = b.calls - a.calls
      const reads = b.reads - a.reads
      const name = a.asset.name.localeCompare(b.asset.name, 'en') || a.asset.id.localeCompare(b.asset.id)
      if (sort === 'recent') return recent || calls || reads || name
      return (sort === 'calls' ? calls || reads : reads || calls) || recent || name
    })
  const buckets = hourly ? hourlyBuckets(rows, start, end) : trendBuckets(rows, days)
  return { days, rows, ranking, matching, used, totals, ordered, hourly, buckets }
}

export type CategoryStat = {
  category: string
  total: number
  skills: number
  subagents: number
  assigned: number
  share: number
  calls: number
  reads: number
  activeSkills: number
  topTags: string[]
}

export type TagStat = {
  tag: string
  total: number
  assigned: number
  calls: number
  reads: number
  categories: string[]
}

export type SourceStat = {
  key: string
  label: string
  total: number
  skills: number
  subagents: number
  assigned: number
  calls: number
  reads: number
}

export type UpstreamStat = {
  key: string
  repo: string
  provider: Provider
  total: number
  skills: number
  subagents: number
  assigned: number
  calls: number
  reads: number
}

export type TargetStat = {
  id: string
  name: string
  isGlobal: boolean
  bound: boolean
  total: number
  skills: number
  subagents: number
  calls: number
  reads: number
  toolsUsed: Tool[]
  topCategories: { category: string; count: number }[]
}

export type ToolStat = {
  tool: Tool
  name: string
  globalCount: number
  projectCount: number
  uniqueTotal: number
  calls: number
  reads: number
}

export function libraryStats(
  assets: Asset[],
  targets: Project[],
  usageRanking?: Map<string, Ranked>,
) {
  const assignedMap = assignments(assets, targets)
  const assetById = new Map(assets.map((asset) => [asset.id, asset]))
  const total = assets.length
  let skills = 0
  let subagents = 0
  let assigned = 0
  let globalAssigned = 0
  let projectAssigned = 0
  let uncategorized = 0
  let local = 0
  let unassignedCalls = 0
  let unassignedReads = 0

  const catMap = new Map<
    string,
    {
      total: number
      skills: number
      subagents: number
      assigned: number
      calls: number
      reads: number
      activeSkills: number
      tags: Map<string, number>
    }
  >()
  const tagMap = new Map<
    string,
    { total: number; assigned: number; calls: number; reads: number; categories: Set<string> }
  >()
  const sourceMap = new Map<string, SourceStat>()
  const upstreamMap = new Map<string, UpstreamStat>()

  for (const asset of assets) {
    const isSkill = asset.kind === 'skill'
    if (isSkill) skills += 1
    else subagents += 1

    const refs = assignedMap.get(asset.id) || []
    const isAssigned = refs.length > 0
    if (isAssigned) assigned += 1
    if (refs.some((ref) => ref.id === 'global')) globalAssigned += 1
    if (refs.some((ref) => ref.id !== 'global')) projectAssigned += 1

    const cat = asset.category || '未分类'
    if (cat === '未分类') uncategorized += 1

    if (!asset.upstream) local += 1

    const usage = usageRanking?.get(asset.id)
    const calls = usage?.calls || 0
    const reads = usage?.reads || 0
    const active = calls > 0 || reads > 0
    if (!isAssigned) {
      unassignedCalls += calls
      unassignedReads += reads
    }

    const catEntry = catMap.get(cat) ?? {
      total: 0,
      skills: 0,
      subagents: 0,
      assigned: 0,
      calls: 0,
      reads: 0,
      activeSkills: 0,
      tags: new Map<string, number>(),
    }
    catEntry.total += 1
    if (isSkill) catEntry.skills += 1
    else catEntry.subagents += 1
    if (isAssigned) catEntry.assigned += 1
    catEntry.calls += calls
    catEntry.reads += reads
    if (active) catEntry.activeSkills += 1
    for (const tag of asset.tags) {
      catEntry.tags.set(tag, (catEntry.tags.get(tag) || 0) + 1)
      const tagEntry = tagMap.get(tag) ?? {
        total: 0,
        assigned: 0,
        calls: 0,
        reads: 0,
        categories: new Set<string>(),
      }
      tagEntry.total += 1
      if (isAssigned) tagEntry.assigned += 1
      tagEntry.calls += calls
      tagEntry.reads += reads
      tagEntry.categories.add(cat)
      tagMap.set(tag, tagEntry)
    }
    catMap.set(cat, catEntry)

    const srcLabel = sourceLabel(asset)
    const srcEntry = sourceMap.get(srcLabel) ?? {
      key: srcLabel,
      label: srcLabel === '本地' ? '本地维护' : srcLabel,
      total: 0,
      skills: 0,
      subagents: 0,
      assigned: 0,
      calls: 0,
      reads: 0,
    }
    srcEntry.total += 1
    if (isSkill) srcEntry.skills += 1
    else srcEntry.subagents += 1
    if (isAssigned) srcEntry.assigned += 1
    srcEntry.calls += calls
    srcEntry.reads += reads
    sourceMap.set(srcLabel, srcEntry)

    if (asset.upstream) {
      const uKey = repoKey(asset.upstream)
      const uEntry = upstreamMap.get(uKey) ?? {
        key: uKey,
        repo: asset.upstream.repo,
        provider: asset.upstream.provider,
        total: 0,
        skills: 0,
        subagents: 0,
        assigned: 0,
        calls: 0,
        reads: 0,
      }
      uEntry.total += 1
      if (isSkill) uEntry.skills += 1
      else uEntry.subagents += 1
      if (isAssigned) uEntry.assigned += 1
      uEntry.calls += calls
      uEntry.reads += reads
      upstreamMap.set(uKey, uEntry)
    }
  }

  const orderedCats = categories(assets)
  const byCategory: CategoryStat[] = orderedCats
    .map((category) => {
      const entry = catMap.get(category)!
      const topTags = [...entry.tags.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh'))
        .slice(0, 3)
        .map(([tag]) => tag)
      return {
        category,
        total: entry.total,
        skills: entry.skills,
        subagents: entry.subagents,
        assigned: entry.assigned,
        share: total ? Math.round((entry.total / total) * 1000) / 10 : 0,
        calls: entry.calls,
        reads: entry.reads,
        activeSkills: entry.activeSkills,
        topTags,
      }
    })
    .sort((a, b) => {
      if (a.category === '未分类' && b.category !== '未分类') return 1
      if (b.category === '未分类' && a.category !== '未分类') return -1
      return b.total - a.total || a.category.localeCompare(b.category, 'zh')
    })

  const byTag: TagStat[] = [...tagMap.entries()]
    .map(([tag, entry]) => ({
      tag,
      total: entry.total,
      assigned: entry.assigned,
      calls: entry.calls,
      reads: entry.reads,
      categories: [...entry.categories],
    }))
    .sort((a, b) => b.total - a.total || b.calls - a.calls || a.tag.localeCompare(b.tag, 'zh'))

  const sourceOrder = ['本地', ...Object.values(providerLabels)]
  const bySource: SourceStat[] = sourceOrder
    .map((key) => sourceMap.get(key))
    .filter((item): item is SourceStat => !!item && item.total > 0)

  const byUpstream: UpstreamStat[] = [...upstreamMap.values()].sort(
    (a, b) => b.total - a.total || b.calls - a.calls || a.key.localeCompare(b.key),
  )

  const byTarget: TargetStat[] = targets
    .map((target) => {
      const toolsUsed = tools.filter((tool) =>
        assignedIds(target.assignments, tool).some((id) => assetById.has(id)),
      )
      const uniqueIds = new Set(
        toolsUsed.flatMap((tool) =>
          assignedIds(target.assignments, tool).filter((id) => assetById.has(id)),
        ),
      )
      let targetSkills = 0
      let targetSubagents = 0
      let targetCalls = 0
      let targetReads = 0
      const targetCats = new Map<string, number>()
      for (const id of uniqueIds) {
        const asset = assetById.get(id)
        if (!asset) continue
        if (asset.kind === 'skill') targetSkills += 1
        else targetSubagents += 1
        const usage = usageRanking?.get(id)
        targetCalls += usage?.calls || 0
        targetReads += usage?.reads || 0
        const cat = asset.category || '未分类'
        targetCats.set(cat, (targetCats.get(cat) || 0) + 1)
      }
      const topCategories = [...targetCats.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh'))
        .slice(0, 4)
        .map(([category, count]) => ({ category, count }))
      return {
        id: target.id,
        name: target.id === 'global' ? '全局分配' : target.name,
        isGlobal: target.id === 'global',
        bound: target.id === 'global' || !!target.path,
        total: uniqueIds.size,
        skills: targetSkills,
        subagents: targetSubagents,
        calls: targetCalls,
        reads: targetReads,
        toolsUsed,
        topCategories,
      }
    })
    .sort((a, b) => {
      if (a.isGlobal !== b.isGlobal) return a.isGlobal ? -1 : 1
      return b.total - a.total || a.name.localeCompare(b.name, 'zh')
    })

  const byTool: ToolStat[] = tools
    .map((tool) => {
      const globalIds = new Set(
        assignedIds(targets.find((t) => t.id === 'global')?.assignments || {}, tool).filter((id) =>
          assetById.has(id),
        ),
      )
      const projectIds = new Set<string>()
      for (const target of targets) {
        if (target.id === 'global') continue
        for (const id of assignedIds(target.assignments, tool)) {
          if (assetById.has(id)) projectIds.add(id)
        }
      }
      const allIds = new Set([...globalIds, ...projectIds])
      let toolCalls = 0
      let toolReads = 0
      if (trackedToolSet.has(tool) && usageRanking) {
        for (const id of allIds) {
          const entry = usageRanking.get(id)
          if (!entry) continue
          for (const row of entry.rows) {
            if (row.tool === tool) {
              toolCalls += row.calls
              toolReads += row.reads
            }
          }
        }
      }
      return {
        tool,
        name: toolNames[tool],
        globalCount: globalIds.size,
        projectCount: projectIds.size,
        uniqueTotal: allIds.size,
        calls: toolCalls,
        reads: toolReads,
      }
    })
    .filter((item) => item.uniqueTotal > 0)
    .sort((a, b) => b.uniqueTotal - a.uniqueTotal || tools.indexOf(a.tool) - tools.indexOf(b.tool))

  return {
    overview: {
      total,
      skills,
      subagents,
      assigned,
      unassigned: total - assigned,
      unassignedCalls,
      unassignedReads,
      globalAssigned,
      projectAssigned,
      categoriesCount: orderedCats.filter((c) => c !== '未分类').length,
      uncategorized,
      local,
      tracked: total - local,
      projectCount: targets.filter((t) => t.id !== 'global').length,
    },
    byCategory,
    byTag,
    bySource,
    byUpstream,
    byTarget,
    byTool,
  }
}
