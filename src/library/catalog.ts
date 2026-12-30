import { t } from '../i18n'
import {
  assignedIds,
  providerLabels,
  toolNames,
  tools,
  type Asset,
  type Project,
  type Kind,
  type Tool,
  type Upstream,
} from '../platform/api'

export type GroupBy = 'source' | 'category' | 'scope' | 'none'
export type SortBy = 'custom' | 'name' | 'updated' | 'assigned'

export type Filters = {
  kind: Kind | 'all'
  query: string
  category: string
  tag: string
  origin: string
  upstream: string
  scope: string
  tool?: Tool | '-none' | ''
  groupBy?: GroupBy
  sort?: SortBy
}
export const defaults: Filters = {
  kind: 'all',
  query: '',
  category: '',
  tag: '',
  origin: '',
  upstream: '',
  scope: '',
  tool: '',
  groupBy: 'source',
  sort: 'name',
}
export function saveFilters(value: Filters) {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      window.sessionStorage.setItem('lsh-search', JSON.stringify(value))
    }
  } catch {
    // Ignore storage access errors
  }
}

type Source = Pick<Upstream, 'provider' | 'repo'>
export type UpstreamOption = Source & { key: string; count: number }

export function repoKey(source: Source) {
  return source.provider + ':' + source.repo.toLowerCase()
}

export function upstreamOptions(assets: Asset[]): UpstreamOption[] {
  // Count every linked resource ID, including agent definitions.
  const repos = new Map<string, UpstreamOption>()
  const seen = new Set<string>()
  for (const asset of assets) {
    if (!asset.upstream || seen.has(asset.id)) continue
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
export const sourceLabels = [...Object.values(providerLabels), '本地', '已关联']
export function matchesOrigin(asset: Asset, origin: string) {
  return origin === '已关联' ? !!asset.upstream : !origin || sourceLabel(asset) === origin
}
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
  const present = new Set(assets.map((asset) => asset.category || '未分类'))
  const rest = [...present].filter((name) => !areas.includes(name)).sort((a, b) => a.localeCompare(b, 'zh'))
  return [...areas.filter((name) => present.has(name)), ...rest]
}

export function categoryOptions(assets: Asset[]) {
  const counts = new Map<string, number>()
  for (const asset of assets) {
    const name = asset.category || '未分类'
    counts.set(name, (counts.get(name) || 0) + 1)
  }
  return categories(assets).map((name) => ({ name, count: counts.get(name) || 0 }))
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

export function scopeNames(asset: Asset, refs: Project[]) {
  if (!refs.length) return [importedScope(asset)].filter(Boolean)
  return refs.map((ref) => {
    if (ref.id !== 'global') return ref.name
    const names = tools.filter((tool) => assignedIds(ref.assignments, tool).includes(asset.id))
    return names.length === 1
      ? t('{tool} 全局', { tool: toolNames[names[0]] })
      : t('全局 · {count} 个工具', { count: names.length })
  })
}

export function scopeDetails(asset: Asset, refs: Project[]) {
  if (!refs.length) {
    const previous = importedScope(asset)
    return previous ? [t('{scope}（导入时，未分配）', { scope: previous })] : [t('未分配')]
  }
  return refs.map((ref) => {
    const matched = tools.filter((tool) => assignedIds(ref.assignments, tool).includes(asset.id))
    const names = matched.map((tool) => toolNames[tool])
    if (ref.id !== 'global') {
      if (names.length > 4) {
        const preview = [
          matched.includes('codex') ? toolNames.codex : '',
          matched.includes('agy') ? toolNames.agy : '',
          ...names,
        ].filter((v, idx, arr) => v && arr.indexOf(v) === idx)
        return t('{name} · 通用（含 {tools} 等 {count} 款）', {
          name: ref.name,
          tools: preview.slice(0, 2).join('、'),
          count: names.length,
        })
      }
      return ref.name + ' · ' + names.join('、')
    }
    return names.length === 1
      ? t('{tool} 全局', { tool: names[0] })
      : names.length > 4
        ? t('全局 · {tools} 等 {count} 款', {
            tools: names.slice(0, 2).join('、'),
            count: names.length,
          })
        : t('全局 · {tools}', { tools: names.join('、') })
  })
}

export const generalScopes = [
  { value: '-assigned', label: '已分配' },
  { value: 'global', label: '全局分配' },
  { value: '-projects', label: '项目已分配' },
  { value: '-none', label: '未分配' },
]

function sameProject(a: string, b: string) {
  return a.toLowerCase() === b.toLowerCase()
}

export function scopeOptions(assets: Asset[], targets: Project[]) {
  const assigned = assignments(assets, targets)
  const projects = targets.filter((target) => target.id !== 'global')
  const countFor = (value: string) =>
    assets.filter((asset) => matchesScope(asset, assigned.get(asset.id) || [], value, targets)).length
  return [
    ...generalScopes.map((item) => ({ ...item, count: countFor(item.value), group: 'general' as const })),
    ...projects.map((t) => ({
      value: t.id,
      label: t.name,
      count: countFor(t.id),
      group: 'project' as const,
    })),
  ]
}

export function matchesScope(asset: Asset, refs: Project[], scope: string, _targets: Project[]) {
  if (!scope) return true
  if (scope === '-none') return refs.length === 0
  if (scope === '-assigned') return refs.length > 0
  if (scope === 'global') return refs.some((t) => t.id === 'global')
  if (scope === '-projects') return refs.some((t) => t.id !== 'global')
  if (scope.startsWith('-import:')) {
    return refs.length === 0 && sameProject(importedScope(asset), scope.slice('-import:'.length))
  }
  return refs.some((t) => t.id === scope)
}

export function matchesTool(asset: Asset, targets: Project[], tool = '') {
  if (!tool) return true
  if (tool === '-none') {
    return !targets.some((t) => tools.some((key) => assignedIds(t.assignments, key).includes(asset.id)))
  }
  return targets.some((t) => assignedIds(t.assignments, tool as Tool).includes(asset.id))
}

export function toolFilterOptions(
  assets: Asset[],
  targets: Project[],
  customToolOrder: readonly Tool[] = tools,
) {
  const assetIds = new Set(assets.map((asset) => asset.id))
  return customToolOrder
    .map((tool) => {
      const matched = new Set<string>()
      for (const target of targets) {
        for (const id of assignedIds(target.assignments, tool)) {
          if (assetIds.has(id)) matched.add(id)
        }
      }
      return { tool, label: toolNames[tool], count: matched.size }
    })
    .filter((item) => item.count > 0)
    .sort((a, b) => b.count - a.count || customToolOrder.indexOf(a.tool) - customToolOrder.indexOf(b.tool))
}

export function textMatch(a: Asset, query: string, refs: Project[] = []) {
  if (!query.trim()) return true
  const text = [
    a.name,
    a.id,
    a.summary,
    a.description,
    a.category || '未分类',
    !a.upstream ? a.group : '',
    ...a.tags,
    sourceLabel(a),
    a.upstream?.repo,
    a.upstream?.path,
    ...scopeDetails(a, refs),
    ...refs.flatMap((ref) =>
      tools
        .filter((tool) => assignedIds(ref.assignments, tool).includes(a.id))
        .map((tool) => toolNames[tool]),
    ),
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
    for (const id of new Set(tools.flatMap((key) => assignedIds(t.assignments, key))))
      assigned.get(id)?.push(t)
  return assigned
}
export function results(
  assets: Asset[],
  filters: Filters,
  assigned: Map<string, Project[]>,
  targets: Project[],
  customAssetOrder?: readonly string[],
) {
  const { kind, category, query, tag, origin, scope, tool = '', sort = 'name' } = filters
  const filtered = assets.filter((a) => {
    if (kind !== 'all' && a.kind !== kind) return false
    if (category && category !== (a.category || '未分类')) return false
    if (tag && !a.tags.includes(tag)) return false
    if (!matchesOrigin(a, origin)) return false
    if (!matchesUpstream(a, filters.upstream)) return false
    if (!matchesTool(a, targets, tool)) return false
    const refs = assigned.get(a.id) ?? []
    if (!matchesScope(a, refs, scope, targets)) return false
    return textMatch(a, query, refs)
  })
  if (sort === 'custom') {
    if (!customAssetOrder?.length) return filtered
    const rank = new Map(customAssetOrder.map((id, idx) => [id, idx]))
    return [...filtered].sort((a, b) => {
      const ra = rank.get(a.id) ?? Number.MAX_SAFE_INTEGER
      const rb = rank.get(b.id) ?? Number.MAX_SAFE_INTEGER
      if (ra !== rb) return ra - rb
      return (
        a.kind.localeCompare(b.kind) ||
        a.name.localeCompare(b.name, 'en') ||
        a.slug.localeCompare(b.slug, 'en')
      )
    })
  }
  return filtered.sort((a, b) => {
    if (sort === 'updated') {
      const diff = (b.updated_at || '').localeCompare(a.updated_at || '')
      if (diff) return diff
    } else if (sort === 'assigned') {
      const diff = (assigned.get(b.id)?.length || 0) - (assigned.get(a.id)?.length || 0)
      if (diff) return diff
    }
    return (
      a.kind.localeCompare(b.kind) ||
      a.name.localeCompare(b.name, 'en') ||
      a.slug.localeCompare(b.slug, 'en')
    )
  })
}

export type ResourceGroup = {
  key: string
  title: string
  source: string
  custom: boolean
  assets: Asset[]
}

export function resourceGroupLabel(group: ResourceGroup) {
  const source = group.custom ? t('本地自定义分组') : t(group.source)
  const isUserTitle =
    group.custom ||
    group.key.startsWith('github:') ||
    group.key.startsWith('skillhub:') ||
    (group.key.startsWith('scope:') && group.key !== 'scope:global' && group.key !== 'scope:-none')
  const title = isUserTitle ? group.title : t(group.title)
  return source + ' · ' + title
}

export function primaryGroupKey(asset: Asset) {
  const category = asset.category || '未分类'
  const customGroup = !asset.upstream ? asset.group?.trim() || '' : ''
  return asset.upstream
    ? repoKey(asset.upstream)
    : customGroup
      ? 'local-group:' + customGroup
      : 'local:' + category
}

export function assetGroupKeys(asset: Asset) {
  const category = asset.category || '未分类'
  return [primaryGroupKey(asset), 'category:' + category]
}

export function describeGroupKey(key: string, assets: Asset[] = []) {
  if (key.startsWith('github:') || key.startsWith('skillhub:')) {
    const provider = key.startsWith('github:') ? 'github' : 'skillhub'
    const found = assets.find((a) => a.upstream && repoKey(a.upstream) === key)
    return {
      key,
      title: found?.upstream?.repo || key.slice(provider.length + 1),
      source: providerLabels[provider],
      custom: false,
    }
  }
  if (key.startsWith('local-group:')) {
    return { key, title: key.slice('local-group:'.length), source: '本地', custom: true }
  }
  if (key.startsWith('local:')) {
    return { key, title: key.slice('local:'.length), source: '本地', custom: false }
  }
  if (key.startsWith('category:')) {
    return { key, title: key.slice('category:'.length), source: '分类', custom: false }
  }
  return { key, title: key, source: '分组', custom: false }
}

export function groupSubscriptions(targets: Project[]) {
  const map = new Map<string, { target: Project; tools: Tool[] }[]>()
  for (const target of targets) {
    const groups = target.group_assignments
    if (!groups) continue
    const byKey = new Map<string, Tool[]>()
    for (const tool of tools) {
      for (const gkey of assignedIds(groups, tool)) {
        const list = byKey.get(gkey) ?? []
        list.push(tool)
        byKey.set(gkey, list)
      }
    }
    for (const [gkey, toolList] of byKey) {
      const entries = map.get(gkey) ?? []
      entries.push({ target, tools: toolList })
      map.set(gkey, entries)
    }
  }
  return map
}

export function groupResources(assets: Asset[], customGroupOrder?: readonly string[]) {
  const bySource = new Map<string, ResourceGroup>()
  for (const asset of assets) {
    const category = asset.category || '未分类'
    const customGroup = !asset.upstream ? asset.group?.trim() || '' : ''
    const key = asset.upstream
      ? repoKey(asset.upstream)
      : customGroup
        ? 'local-group:' + customGroup
        : 'local:' + category
    const group = bySource.get(key) ?? {
      key,
      title: asset.upstream?.repo || customGroup || category,
      source: sourceLabel(asset),
      custom: !!customGroup,
      assets: [],
    }
    group.assets.push(asset)
    bySource.set(key, group)
  }
  const sourceOrder = [...Object.values(providerLabels), '本地']
  const rank = customGroupOrder?.length
    ? new Map(customGroupOrder.map((k, idx) => [k, idx]))
    : null
  return [...bySource.values()].sort((a, b) => {
    if (rank) {
      const ra = rank.get(a.key) ?? Number.MAX_SAFE_INTEGER
      const rb = rank.get(b.key) ?? Number.MAX_SAFE_INTEGER
      if (ra !== rb) return ra - rb
    }
    return (
      sourceOrder.indexOf(a.source) - sourceOrder.indexOf(b.source) ||
      a.title.localeCompare(b.title, 'zh')
    )
  })
}

export function groupResourcesBy(
  assets: Asset[],
  mode: GroupBy = 'source',
  assigned?: Map<string, Project[]>,
  targets: Project[] = [],
  customGroupOrder?: readonly string[],
): ResourceGroup[] {
  if (!assets.length) return []
  if (mode === 'none') {
    return [{ key: 'flat:all', title: '全部资源', source: '', custom: false, assets }]
  }
  if (mode === 'category') {
    const byCat = new Map<string, ResourceGroup>()
    for (const asset of assets) {
      const cat = asset.category || '未分类'
      const key = 'category:' + cat
      const group = byCat.get(key) ?? {
        key,
        title: cat,
        source: '分类',
        custom: false,
        assets: [],
      }
      group.assets.push(asset)
      byCat.set(key, group)
    }
    const orderedCats = categories(assets)
    const base = orderedCats.map((cat) => byCat.get('category:' + cat)!).filter(Boolean)
    if (customGroupOrder?.length) {
      const rank = new Map(customGroupOrder.map((k, idx) => [k, idx]))
      base.sort(
        (a, b) =>
          (rank.get(a.key) ?? Number.MAX_SAFE_INTEGER) -
          (rank.get(b.key) ?? Number.MAX_SAFE_INTEGER),
      )
    }
    return base
  }
  if (mode === 'scope') {
    const scopeMap = assigned ?? assignments(assets, targets)
    const byScope = new Map<string, ResourceGroup>()
    const ensure = (key: string, title: string, source: string) => {
      let group = byScope.get(key)
      if (!group) {
        group = { key, title, source, custom: false, assets: [] }
        byScope.set(key, group)
      }
      return group
    }
    for (const asset of assets) {
      const refs = scopeMap.get(asset.id) || []
      if (!refs.length) {
        ensure('scope:-none', '未分配', '空闲').assets.push(asset)
      } else {
        for (const ref of refs) {
          ensure(
            'scope:' + ref.id,
            ref.id === 'global' ? '全局分配' : ref.name,
            ref.id === 'global' ? '全局' : '项目',
          ).assets.push(asset)
        }
      }
    }
    const order = ['scope:global', ...targets.filter((t) => t.id !== 'global').map((t) => 'scope:' + t.id), 'scope:-none']
    return [...byScope.values()].sort((a, b) => {
      const ai = order.indexOf(a.key)
      const bi = order.indexOf(b.key)
      if (ai !== -1 && bi !== -1) return ai - bi
      if (ai !== -1) return -1
      if (bi !== -1) return 1
      return a.title.localeCompare(b.title, 'zh')
    })
  }
  return groupResources(assets, customGroupOrder)
}
