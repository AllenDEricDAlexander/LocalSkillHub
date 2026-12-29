import { tools, type Asset, type Project, type Kind } from './api'

export type Filters = {
  kind: Kind | 'all'
  query: string
  category: string
  tag: string
  origin: string
  scope: string
}
export const defaults: Filters = { kind: 'all', query: '', category: '', tag: '', origin: '', scope: '' }
export const areas = [
  '前端',
  '后端',
  '设计',
  '硬件',
  '动效',
  '视频',
  '工程制造',
  '机器人',
  '测试',
  '研发工具',
]

export function categories(assets: Asset[]) {
  const present = new Set(assets.map((asset) => asset.category))
  const rest = [...present].filter((name) => !areas.includes(name)).sort((a, b) => a.localeCompare(b, 'zh'))
  return [...areas.filter((name) => present.has(name)), ...rest]
}

export function tagOptions(assets: Asset[]) {
  const counts = new Map<string, number>()
  for (const asset of assets) for (const tag of asset.tags) counts.set(tag, 1 + (counts.get(tag) || 0))
  return [...counts].sort(([a, ac], [b, bc]) => bc - ac || a.localeCompare(b, 'zh'))
}
export function textMatch(a: Asset, query: string) {
  if (!query.trim()) return true
  const text = [
    a.name,
    a.id,
    a.summary,
    a.description,
    a.category,
    ...a.tags,
    a.origin,
    a.upstream?.repo,
    a.upstream?.path,
    ...(a.origin_tags || []),
  ]
    .join(' ')
    .normalize('NFKC')
    .toLowerCase()
  return query
    .normalize('NFKC')
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .every((q) => text.includes(q))
}
export function assignments(assets: Asset[], targets: Project[]) {
  const assigned = new Map<string, Project[]>(assets.map((a) => [a.id, []]))
  for (const t of targets)
    for (const id of new Set(tools.flatMap((key) => t.assignments[key]))) assigned.get(id)?.push(t)
  return assigned
}
export function results(assets: Asset[], filters: Filters, assigned: Map<string, Project[]>) {
  const { kind, category, query, tag, origin, scope } = filters
  return assets
    .filter((a) => {
      if (kind !== 'all' && a.kind !== kind) return false
      if (category && category !== a.category) return false
      if (tag && !a.tags.includes(tag)) return false
      if (origin && (a.origin || '未记录') !== origin) return false
      const refs = assigned.get(a.id) ?? []
      if (scope && (scope === '-none' ? refs.length > 0 : !refs.some((t) => t.id === scope))) return false
      return textMatch(a, query)
    })
    .sort(
      (a, b) =>
        a.kind.localeCompare(b.kind) ||
        a.name.localeCompare(b.name, 'en') ||
        a.slug.localeCompare(b.slug, 'en'),
    )
}
