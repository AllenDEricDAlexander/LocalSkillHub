import { assignedIds, providerLabels, toolNames, tools, type Asset, type Project, type Kind, type Upstream } from './api'

export type Filters = {
  kind: Kind | 'all'
  query: string
  category: string
  tag: string
  origin: string
  upstream: string
  scope: string
}
export const defaults: Filters = {
  kind: 'all',
  query: '',
  category: '',
  tag: '',
  origin: '',
  upstream: '',
  scope: '',
}
export function saveFilters(value: Filters) {
  sessionStorage.setItem('lsh-search', JSON.stringify(value))
}

type Source = Pick<Upstream, 'provider' | 'repo'>
export type UpstreamOption = Source & { key: string; count: number }

export function repoKey(source: Source) {
  return source.provider + ':' + source.repo.toLowerCase()
}

export function upstreamOptions(assets: Asset[]): UpstreamOption[] {
  // A repository may have several channels and multiple versions of the same
  // installation name. Every library ID is independently selectable.
  const repos = new Map<string, UpstreamOption>()
  const seen = new Set<string>()
  for (const asset of assets) {
    if (asset.kind !== 'skill' || !asset.upstream || seen.has(asset.id)) continue
    seen.add(asset.id)
    const key = repoKey(asset.upstream)
    const { provider, repo } = asset.upstream
    const row = repos.get(key) ?? { key, provider, repo, count: 0 }
    row.count += 1
    repos.set(key, row)
  }
  return [...repos.values()].sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))
}

export function matchesUpstream(asset: Asset, key: string) {
  return !key || (!!asset.upstream && repoKey(asset.upstream) === key)
}

export function toggleVisible(checked: Set<string>, visibleIds: string[], check: boolean) {
  const next = new Set(checked)
  for (const id of visibleIds) {
    if (check) next.add(id)
    else next.delete(id)
  }
  return next
}
export const sourceLabels = [...Object.values(providerLabels), '本地']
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
export function sourceLabel(asset: Asset) {
  return asset.upstream ? providerLabels[asset.upstream.provider] : '本地'
}

export function importedScope(asset: Asset) {
  // Older libraries recorded the import location in origin.
  if (asset.imported_scope !== undefined) return asset.imported_scope
  return sourceLabels.includes(asset.origin) || asset.origin === asset.upstream?.repo
    ? ''
    : asset.origin || ''
}

function isGlobal(name: string) {
  return name === '全局' || name.endsWith(' 全局')
}

export function scopeNames(asset: Asset, refs: Project[]) {
  if (!refs.length) return [importedScope(asset)].filter(Boolean)
  return refs.map((ref) => {
    if (ref.id !== 'global') return ref.name
    const names = tools.filter((tool) => assignedIds(ref.assignments, tool).includes(asset.id))
    return names.length === 1 ? toolNames[names[0]] + ' 全局' : '全局 · ' + names.length + ' 个工具'
  })
}

export function scopeDetails(asset: Asset, refs: Project[]) {
  if (!refs.length) {
    const previous = importedScope(asset)
    return previous ? [previous + '（导入时，未分配）'] : ['未分配']
  }
  return refs.map((ref) => {
    const names = tools
      .filter((tool) => assignedIds(ref.assignments, tool).includes(asset.id))
      .map((tool) => toolNames[tool])
    if (ref.id !== 'global') return ref.name + ' · ' + names.join('、')
    return names.length === 1 ? names[0] + ' 全局' : '全局 · ' + names.join('、')
  })
}

export const generalScopes = [
  { value: 'global', label: '全局' },
  { value: '-projects', label: '全部项目' },
  { value: '-none', label: '未分配' },
]

function sameProject(a: string, b: string) {
  return a.toLowerCase() === b.toLowerCase()
}

export function scopeOptions(assets: Asset[], targets: Project[]) {
  const projects = targets.filter((target) => target.id !== 'global')
  const importedProjects = new Set(
    assets
      .filter(
        (asset) =>
          !targets.some((target) => tools.some((tool) => assignedIds(target.assignments, tool).includes(asset.id))),
      )
      .map(importedScope)
      .filter(
        (name) =>
          name &&
          !isGlobal(name) &&
          !projects.some((t) => sameProject(t.name, name) || sameProject(t.id, name)),
      ),
  )
  return [
    ...generalScopes,
    ...projects.map((t) => ({ value: t.id, label: t.name })),
    ...[...importedProjects]
      .sort((a, b) => a.localeCompare(b))
      .map((name) => ({
        value: '-import:' + name,
        label: name,
      })),
  ]
}

export function matchesScope(asset: Asset, refs: Project[], scope: string, targets: Project[]) {
  if (!scope) return true
  if (scope === '-none') return refs.length === 0
  if (refs.length) {
    return scope === '-projects' ? refs.some((t) => t.id !== 'global') : refs.some((t) => t.id === scope)
  }
  const previous = importedScope(asset)
  if (!previous) return false
  if (scope === 'global') return isGlobal(previous)
  if (scope === '-projects') return !isGlobal(previous)
  if (scope.startsWith('-import:')) return sameProject(previous, scope.slice('-import:'.length))
  const target = targets.find((t) => t.id === scope)
  return !!target && (sameProject(previous, target.name) || sameProject(previous, target.id))
}

export function textMatch(a: Asset, query: string, refs: Project[] = []) {
  if (!query.trim()) return true
  const text = [
    a.name,
    a.id,
    a.summary,
    a.description,
    a.category,
    ...a.tags,
    sourceLabel(a),
    a.upstream?.repo,
    a.upstream?.path,
    ...scopeDetails(a, refs),
    ...(matchesScope(a, refs, '-projects', []) ? ['项目'] : []),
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
    for (const id of new Set(tools.flatMap((key) => assignedIds(t.assignments, key)))) assigned.get(id)?.push(t)
  return assigned
}
export function results(
  assets: Asset[],
  filters: Filters,
  assigned: Map<string, Project[]>,
  targets: Project[],
) {
  const { kind, category, query, tag, origin, scope } = filters
  return assets
    .filter((a) => {
      if (kind !== 'all' && a.kind !== kind) return false
      if (category && category !== a.category) return false
      if (tag && !a.tags.includes(tag)) return false
      if (origin && sourceLabel(a) !== origin) return false
      if (!matchesUpstream(a, filters.upstream)) return false
      const refs = assigned.get(a.id) ?? []
      if (!matchesScope(a, refs, scope, targets)) return false
      return textMatch(a, query, refs)
    })
    .sort(
      (a, b) =>
        a.kind.localeCompare(b.kind) ||
        a.name.localeCompare(b.name, 'en') ||
        a.slug.localeCompare(b.slug, 'en'),
    )
}
