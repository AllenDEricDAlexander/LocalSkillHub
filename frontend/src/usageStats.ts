import type { Asset, UsageDailyRow } from './api'
import { matchesUpstream } from './catalog'

type Counts = { calls: number; reads: number }
export type Ranked = Counts & { asset: Asset; lastUsed: string; rows: UsageDailyRow[] }
type Bucket = Counts & { date: string }

function localDate(date: Date) {
  const two = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`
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

type UsageFilters = {
  period: string
  tool: string
  target: string
  upstream: string
  query: string
  showUnused: boolean
  sort: 'calls' | 'reads' | 'recent'
}

export function usageSummary(
  skills: Asset[],
  daily: UsageDailyRow[],
  { period, tool, target, upstream, query, showUnused, sort }: UsageFilters,
  today = new Date(),
) {
  const search = query.normalize('NFKC').trim().toLowerCase()
  const matching = skills.filter(
    (asset) =>
      matchesUpstream(asset, upstream) &&
      `${asset.name} ${asset.slug}`.normalize('NFKC').toLowerCase().includes(search),
  )
  const ranking = new Map<string, Ranked>(
    matching.map((asset) => [asset.id, { asset, calls: 0, reads: 0, lastUsed: '', rows: [] }]),
  )
  const days = datesIn(period, today)
  const rows = daily.filter(
    (row) =>
      ranking.has(row.asset_id) &&
      (!period || (row.date >= days[0] && row.date <= days[days.length - 1])) &&
      (!tool || row.tool === tool) &&
      (!target || row.target_id === target),
  )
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
  return { days, rows, ranking, matching, used, totals, ordered }
}
