import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowUpDown,
  CheckSquare2,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  CloudDownload,
  Focus,
  LayoutGrid,
  Link2,
  List,
  Plus,
  RotateCcw,
  SearchX,
  Settings2,
  Tags,
} from 'lucide-react'
import { hub, moveArrayItem, orderedTools, toolNames, type Asset, type Detail } from '../platform/api'
import { ResourceSheet } from './ResourceSheet'
import { hasDifference, LibraryBar, UpdateBadge, type LibraryUpstream } from '../sources/Sources'
import { ResourceGroupDialog } from './ResourceGroupDialog'
import { TagManagerModal, allWorkspaceTags } from './TagManagerModal'
import {
  assignments,
  categoryOptions,
  defaults,
  groupResourcesBy,
  groupSubscriptions,
  matchesOrigin,
  matchesScope,
  matchesTool,
  matchesUpstream,
  resourceGroupLabel,
  results,
  saveFilters,
  scopeDetails,
  scopeNames,
  scopeOptions,
  sourceLabels,
  toggleVisible,
  toolFilterOptions,
  upstreamOptions,
  type Filters,
  type GroupBy,
  type ResourceGroup,
  type SortBy,
} from './catalog'
import { AssetOrderModal } from '../components/OrderModals'
import { Empty, Modal, ResourceIcon, Select } from '../components/ui'
import { storageGet, storageSet, useHub, usePersistedSet } from '../app/state'
import { UpstreamFilter } from '../sources/UpstreamFilter'

const validGroupModes: GroupBy[] = ['source', 'category', 'scope', 'none']
const validSortModes: SortBy[] = ['custom', 'name', 'updated', 'assigned']

function readStoredMode<T extends string>(key: string, allowed: T[], fallback: T): T {
  const value = storageGet(key) as T | null
  return value && allowed.includes(value) ? value : fallback
}

function readNullableStoredSet(key: string): Set<string> | null {
  const raw = storageGet(key)
  if (raw === null) return null
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed)
      ? new Set(parsed.filter((item): item is string => typeof item === 'string'))
      : null
  } catch {
    return null
  }
}

function useGridCollapsedSet(
  groupBy: GroupBy,
  allGroupKeys: string[],
): [Set<string>, (updater: Set<string> | ((previous: Set<string>) => Set<string>)) => void] {
  const storageKey = 'lsh-collapsed:catalog-grid:' + groupBy
  const [byKey, setByKey] = useState<Record<string, Set<string> | null>>(() => ({
    [storageKey]: readNullableStoredSet(storageKey),
  }))
  const stored = Object.hasOwn(byKey, storageKey) ? byKey[storageKey] : readNullableStoredSet(storageKey)
  const effective = useMemo(() => stored ?? new Set(allGroupKeys), [stored, allGroupKeys])
  function update(updater: Set<string> | ((previous: Set<string>) => Set<string>)) {
    setByKey((prevMap) => {
      const prevStored = Object.hasOwn(prevMap, storageKey)
        ? prevMap[storageKey]
        : readNullableStoredSet(storageKey)
      const base = prevStored ?? new Set(allGroupKeys)
      const next = typeof updater === 'function' ? updater(base) : updater
      storageSet(storageKey, JSON.stringify([...next]))
      return { ...prevMap, [storageKey]: next }
    })
  }
  return [effective, update]
}

export function readFilters(): Filters {
  const defaultGroup = readStoredMode('lsh-catalog-groupby', validGroupModes, 'source')
  const defaultSort = readStoredMode('lsh-catalog-sort', validSortModes, 'custom')
  try {
    const raw =
      typeof window !== 'undefined' && window.sessionStorage
        ? window.sessionStorage.getItem('lsh-search')
        : null
    const fields = JSON.parse(raw || '{}')
    const saved = { ...defaults, groupBy: defaultGroup, sort: defaultSort, ...fields }
    return {
      ...saved,
      origin: sourceLabels.includes(saved.origin) ? saved.origin : '',
      groupBy: validGroupModes.includes(saved.groupBy) ? saved.groupBy : defaultGroup,
      sort: validSortModes.includes(saved.sort) ? saved.sort : defaultSort,
    }
  } catch {
    return { ...defaults, groupBy: defaultGroup, sort: defaultSort }
  }
}

type Props = {
  manager: LibraryUpstream
  created: string[]
  current: Filters
  setCurrent: (filters: Filters) => void
  create: (group?: string) => void
  importLocal: () => void
  edit: (a: Detail) => void
  editLabels: (a: Asset) => void
  assign: (ids: string[], group?: ResourceGroup) => void
}

export function CatalogView({
  manager,
  created,
  current,
  setCurrent,
  create,
  importLocal,
  edit,
  editLabels,
  assign,
}: Props) {
  const {
    data: { assets, targets, platform, tags: workspaceTags, order: workspaceOrder },
    checked,
    setChecked,
    refresh,
    notify,
  } = useHub()
  const [list, setList] = useState(() => storageGet('lsh-view') !== 'grid')
  const [multi, setMulti] = useState(false)
  const [focusedId, setFocusedId] = useState('')
  const [openPreview, setPreview] = useState(false)
  const index = useRef<HTMLDivElement>(null)
  const [review, setReview] = useState(false)
  const [changedOnly, setChangedOnly] = useState(false)
  const groupBy: GroupBy = current.groupBy || 'source'
  const sort: SortBy = current.sort || 'custom'
  const [persistedListCollapsed, setPersistedListCollapsed] = usePersistedSet('lsh-collapsed:catalog:' + groupBy)
  const [tempCollapsed, setTempCollapsed] = useState<Set<string>>(new Set())
  const [managing, setManaging] = useState<Asset[]>()
  const [tagManagerOpen, setTagManagerOpen] = useState(false)
  const [orderModalOpen, setOrderModalOpen] = useState(false)
  const [dragAssetId, setDragAssetId] = useState<string | null>(null)
  const [overAssetId, setOverAssetId] = useState<string | null>(null)
  const [dragGroupKey, setDragGroupKey] = useState<string | null>(null)
  const [overGroupKey, setOverGroupKey] = useState<string | null>(null)

  const { kind, category, query, tag, scope, origin, upstream, tool = '' } = current
  const assigned = useMemo(() => assignments(assets, targets), [assets, targets])
  const subscriptions = useMemo(() => groupSubscriptions(targets), [targets])
  const selected = useMemo(() => assets.filter((a) => checked.has(a.id)), [assets, checked])
  const reviewing = review && !!selected.length
  const useTemporaryCollapse = reviewing || changedOnly || query.trim() !== ''

  useEffect(() => {
    setTempCollapsed(new Set())
  }, [query, reviewing, changedOnly])

  const typed = useMemo(
    () => assets.filter((a) => current.kind === 'all' || a.kind === current.kind),
    [assets, current.kind],
  )
  const categoryContext = useMemo(
    () =>
      typed.filter(
        (a) =>
          matchesOrigin(a, origin) &&
          matchesUpstream(a, upstream) &&
          matchesTool(a, targets, tool) &&
          matchesScope(a, assigned.get(a.id) || [], scope, targets),
      ),
    [typed, origin, upstream, targets, tool, assigned, scope],
  )
  const topicsWithCounts = useMemo(
    () => categoryOptions(categoryContext).filter((item) => item.count > 0 || item.name === category),
    [categoryContext, category],
  )
  const scopes = useMemo(() => scopeOptions(typed, targets), [typed, targets])
  const generalScopeOpts = scopes.filter((item) => item.group === 'general')
  const projectScopeOpts = scopes.filter((item) => item.group === 'project')
  const toolOrder = useMemo(() => orderedTools(workspaceOrder), [workspaceOrder])
  const toolOpts = useMemo(
    () => toolFilterOptions(typed, targets, toolOrder),
    [typed, targets, toolOrder],
  )
  const unassignedToolCount = useMemo(
    () => typed.filter((a) => matchesTool(a, targets, '-none')).length,
    [typed, targets],
  )
  const allTags = useMemo(
    () => allWorkspaceTags({ assets, tags: workspaceTags }),
    [assets, workspaceTags],
  )
  const scopedForTags = useMemo(
    () => typed.filter((a) => !category || (a.category || '未分类') === category),
    [typed, category],
  )
  const choices = useMemo(() => {
    const counts = new Map<string, number>()
    for (const name of allTags) counts.set(name, 0)
    for (const asset of scopedForTags) {
      for (const item of asset.tags) counts.set(item, 1 + (counts.get(item) || 0))
    }
    if (tag && !counts.has(tag)) counts.set(tag, 0)
    return [...counts].sort(([a, ac], [b, bc]) => bc - ac || a.localeCompare(b, 'zh'))
  }, [allTags, scopedForTags, tag])
  const filtered = useMemo(
    () => results(assets, current, assigned, targets, workspaceOrder?.assets),
    [assets, current, assigned, targets, workspaceOrder?.assets],
  )

  const visible = reviewing
    ? selected
    : changedOnly
      ? filtered.filter((a) => hasDifference(manager.checks.get(a.id)))
      : filtered
  const choosing = multi || selected.length > 0
  const grouped = useMemo(
    () => groupResourcesBy(visible, groupBy, assigned, targets, workspaceOrder?.groups),
    [visible, groupBy, assigned, targets, workspaceOrder?.groups],
  )
  const allGroupKeys = useMemo(() => grouped.map((group) => group.key), [grouped])
  const [persistedGridCollapsed, setPersistedGridCollapsed] = useGridCollapsedSet(groupBy, allGroupKeys)
  const collapsed = useTemporaryCollapse
    ? tempCollapsed
    : list
      ? persistedListCollapsed
      : persistedGridCollapsed
  const flatMode = groupBy === 'none'
  const allCollapsed = !flatMode && grouped.length > 0 && grouped.every((group) => collapsed.has(group.key))
  const browsable = useMemo(() => {
    const raw = flatMode
      ? visible
      : grouped.filter((group) => !collapsed.has(group.key)).flatMap((group) => group.assets)
    const unique = new Map<string, Asset>()
    for (const item of raw) if (!unique.has(item.id)) unique.set(item.id, item)
    return [...unique.values()]
  }, [flatMode, visible, grouped, collapsed])
  const focused = browsable.find((a) => a.id === focusedId) || browsable[0]
  const preview = openPreview && focused?.id === focusedId
  const checkedHere = visible.filter((a) => checked.has(a.id)).length
  const repos = useMemo(() => upstreamOptions(typed.filter((a) => matchesOrigin(a, origin))), [typed, origin])
  const originCounts = useMemo(
    () => ({
      local: typed.filter((a) => !a.upstream).length,
      github: typed.filter((a) => a.upstream?.provider === 'github').length,
      skillhub: typed.filter((a) => a.upstream?.provider === 'skillhub').length,
    }),
    [typed],
  )
  const active = !!(category || tag || origin || scope || tool || upstream || query.trim())

  useLayoutEffect(() => {
    const row = index.current?.querySelector('.resource.current')
    if (row) row.scrollIntoView({ block: 'nearest' })
    else index.current?.scrollTo(0, 0)
  }, [current, reviewing, list, choosing, changedOnly])

  useLayoutEffect(() => {
    if (!created.length) return
    setReview(false)
    setChangedOnly(false)
    setFocusedId(created[0])
    const targetGroups = groupResourcesBy(
      assets.filter((a) => created.includes(a.id)),
      groupBy,
      assigned,
      targets,
    )
    if (targetGroups.length) {
      const uncollapse = (prev: Set<string>) => {
        const next = new Set(prev)
        for (const g of targetGroups) next.delete(g.key)
        return next
      }
      setPersistedListCollapsed(uncollapse)
      setPersistedGridCollapsed(uncollapse)
    }
    const frame = requestAnimationFrame(() => {
      index.current
        ?.querySelector(`[data-asset="${CSS.escape(created[0])}"]`)
        ?.scrollIntoView({ block: 'nearest' })
    })
    return () => cancelAnimationFrame(frame)
  }, [created])

  function update(change: Partial<Filters>) {
    setReview(false)
    setPreview(false)
    if ('query' in change || 'kind' in change || 'origin' in change || 'upstream' in change) {
      setChangedOnly(false)
    }
    const value = { ...current, ...change }
    if (change.groupBy) storageSet('lsh-catalog-groupby', change.groupBy)
    if (change.sort) storageSet('lsh-catalog-sort', change.sort)
    setCurrent(value)
    saveFilters(value)
  }

  function setCollapsedState(updater: Set<string> | ((previous: Set<string>) => Set<string>)) {
    if (useTemporaryCollapse) setTempCollapsed(updater)
    else if (list) setPersistedListCollapsed(updater)
    else setPersistedGridCollapsed(updater)
  }

  function chooseTopic(name: string) {
    update({ category: category === name ? '' : name, tag: '' })
  }

  function switchType(next: Filters['kind']) {
    const items = assets.filter((a) => next === 'all' || a.kind === next)
    update({
      kind: next,
      category: items.some((a) => (a.category || '未分类') === category) ? category : '',
      origin: items.some((a) => matchesOrigin(a, origin)) ? origin : '',
      upstream: items.some((a) => matchesUpstream(a, upstream)) ? upstream : '',
      tag: items.some((a) => a.tags.includes(tag)) ? tag : '',
      tool: items.some((a) => matchesTool(a, targets, tool)) ? tool : '',
      scope: items.some((a) => matchesScope(a, assigned.get(a.id) || [], scope, targets)) ? scope : '',
    })
  }

  function changeSelection(ids: string[], checkedValue: boolean) {
    const next = toggleVisible(checked, ids, checkedValue)
    setChecked(next)
    if (!next.size) setReview(false)
  }

  function toggleGroup(group: ResourceGroup, solo = false) {
    if (solo) {
      const otherKeys = grouped.filter((g) => g.key !== group.key).map((g) => g.key)
      const alreadySolo =
        !collapsed.has(group.key) && otherKeys.length > 0 && otherKeys.every((key) => collapsed.has(key))
      setCollapsedState(new Set(alreadySolo ? [] : otherKeys))
      if (group.assets[0]) setFocusedId(group.assets[0].id)
      return
    }
    const next = new Set(collapsed)
    if (next.has(group.key)) {
      next.delete(group.key)
    } else {
      next.add(group.key)
      if (group.assets.some((asset) => asset.id === focused?.id)) {
        const position = grouped.indexOf(group)
        const nextGroup = grouped.slice(position + 1).find((candidate) => !next.has(candidate.key))
        const previousGroup = grouped
          .slice(0, position)
          .reverse()
          .find((candidate) => !next.has(candidate.key))
        setFocusedId(nextGroup?.assets[0].id || previousGroup?.assets.at(-1)?.id || '')
        setPreview(false)
      }
    }
    setCollapsedState(next)
  }

  function clear() {
    setChangedOnly(false)
    update({ ...defaults, kind, groupBy, sort })
  }

  const selectAll = (
    <input
      type="checkbox"
      aria-label="全选当前结果"
      disabled={!visible.length}
      checked={!!visible.length && checkedHere === visible.length}
      ref={(box) => {
        if (box) box.indeterminate = checkedHere > 0 && checkedHere < visible.length
      }}
      onChange={(e) => {
        changeSelection(
          visible.map((a) => a.id),
          e.target.checked,
        )
      }}
    />
  )

  function show(asset: Asset) {
    setFocusedId(asset.id)
    if (!list || window.matchMedia('(max-width: 760px)').matches) setPreview(true)
  }

  function leaveSelection() {
    setChecked(new Set())
    setReview(false)
    setMulti(false)
  }

  async function handleDropAsset(targetAssetId: string) {
    if (!dragAssetId || dragAssetId === targetAssetId) return
    const allIds = assets.map((a) => a.id)
    const from = allIds.indexOf(dragAssetId)
    const to = allIds.indexOf(targetAssetId)
    setDragAssetId(null)
    setOverAssetId(null)
    if (from === -1 || to === -1) return
    const nextIds = moveArrayItem(allIds, from, to)
    if (sort !== 'custom') update({ sort: 'custom' })
    await hub('order_save', { assets: nextIds })
    await refresh()
    notify('已更新全局资源顺序')
  }

  async function handleDropGroup(targetGroupKey: string) {
    if (!dragGroupKey || dragGroupKey === targetGroupKey) return
    const allGroups = groupResourcesBy(assets, groupBy, assigned, targets, workspaceOrder?.groups).map(
      (g) => g.key,
    )
    const from = allGroups.indexOf(dragGroupKey)
    const to = allGroups.indexOf(targetGroupKey)
    setDragGroupKey(null)
    setOverGroupKey(null)
    if (from === -1 || to === -1) return
    const nextGroups = moveArrayItem(allGroups, from, to)
    await hub('order_save', { groups: nextGroups })
    await refresh()
    notify('已更新全局分组顺序')
  }

  function renderResourceItem(a: Asset, groupTitle: string) {
    const currentItem = a.id === focused?.id
    const refs = assigned.get(a.id) || []
    const scopeSummary = scopeDetails(a, refs).join('、')
    const compactScopes = scopeNames(a, refs)
    const info = [a.name, groupTitle, scopeSummary, a.id].filter(Boolean).join(' · ')
    const metaTokens: string[] = []
    if (groupBy !== 'category') metaTokens.push(a.category || '未分类')
    for (const t of a.tags.slice(0, list ? 2 : 3)) metaTokens.push(t)
    const canDragAsset = sort === 'custom' && !choosing
    return (
      <article
        key={groupTitle + ':' + a.id}
        data-asset={a.id}
        aria-label={info}
        draggable={canDragAsset}
        onDragStart={
          canDragAsset
            ? (e) => {
                e.stopPropagation()
                setDragAssetId(a.id)
              }
            : undefined
        }
        onDragOver={
          canDragAsset
            ? (e) => {
                if (!dragAssetId) return
                e.preventDefault()
                e.stopPropagation()
                if (overAssetId !== a.id) setOverAssetId(a.id)
              }
            : undefined
        }
        onDragEnd={
          canDragAsset
            ? () => {
                setDragAssetId(null)
                setOverAssetId(null)
              }
            : undefined
        }
        onDrop={
          canDragAsset
            ? (e) => {
                if (!dragAssetId) return
                e.preventDefault()
                e.stopPropagation()
                void handleDropAsset(a.id)
              }
            : undefined
        }
        className={
          'resource' +
          (currentItem && list ? ' current' : '') +
          (checked.has(a.id) ? ' checked' : '') +
          (dragAssetId === a.id ? ' is-dragging' : '') +
          (overAssetId === a.id && dragAssetId !== a.id ? ' is-drag-over' : '')
        }
      >
        {choosing && (
          <input
            type="checkbox"
            aria-label={'选择 ' + info}
            checked={checked.has(a.id)}
            onChange={(e) => changeSelection([a.id], e.target.checked)}
          />
        )}
        <button
          type="button"
          className="open-resource"
          onClick={() => show(a)}
          aria-current={currentItem && list ? 'true' : undefined}
          title={info + ' · ' + (a.summary || a.description)}
        >
          <div className="resource-card-top">
            <ResourceIcon kind={a.kind} category={a.category} />
            <span className="index-copy">
              <span className="index-title">
                <strong>{a.name}</strong>
                {kind === 'all' && a.kind === 'subagent' && (
                  <span className="resource-kind-tag">Agent</span>
                )}
                <UpdateBadge check={manager.checks.get(a.id)} />
                {refs.length > 0 ? (
                  <span className="resource-scope-meta assigned" title={scopeSummary}>
                    {refs.length === 1 ? compactScopes[0] : `${refs.length} 处`}
                  </span>
                ) : (
                  !list && <span className="resource-scope-meta">未分配</span>
                )}
              </span>
              <span className="resource-description">
                {a.summary || a.description || a.slug}
              </span>
              {metaTokens.length > 0 && (
                <span className="resource-meta-row">
                  {metaTokens.map((token, idx) => (
                    <span key={idx + ':' + token} className="resource-meta-token">
                      {token}
                    </span>
                  ))}
                </span>
              )}
            </span>
          </div>
        </button>
      </article>
    )
  }

  const sheet = focused && (
    <ResourceSheet
      key={focused.id + ':' + focused.updated_at}
      asset={focused}
      manager={manager}
      multi={choosing}
      assigned={assigned}
      edit={edit}
      editLabels={() => editLabels(focused)}
      assign={() => assign([focused.id])}
      removed={() => setPreview(false)}
      filter={update}
    />
  )

  return (
    <>
      <LibraryBar
        manager={manager}
        scope={selected.length ? selected : visible}
        selected={!!selected.length}
        filtered={active}
        kind={kind}
        changedOnly={changedOnly}
        toggleChanges={() => {
          setReview(false)
          setChangedOnly(!changedOnly)
        }}
        query={query}
        onQueryChange={(q) => update({ query: q })}
        shortcut={platform === 'macOS' ? '⌘F' : 'Ctrl+F'}
        visibleCount={visible.length}
        create={() => create()}
        importLocal={importLocal}
      />
      {!reviewing && (
        <section className="catalog-filter-bar" aria-label="资源筛选与视图栏">
          <div className="catalog-filter-primary">
            <div className="kind-switch segments" role="group" aria-label="资源类型">
              {(['all', 'skill', 'subagent'] as const).map((v) => (
                <button type="button" key={v} aria-pressed={kind === v} onClick={() => switchType(v)}>
                  {v === 'all' ? '全部' : v === 'skill' ? 'Skill' : 'Subagent'}
                  <span>{v === 'all' ? assets.length : assets.filter((a) => a.kind === v).length}</span>
                </button>
              ))}
            </div>
            <div className="source-switch segments" role="group" aria-label="资源来源">
              {(
                [
                  ['', '全部', typed.length],
                  ['GitHub', 'GitHub', originCounts.github],
                  ['SkillHub', 'SkillHub', originCounts.skillhub],
                  ['本地', '本地', originCounts.local],
                ] as const
              ).map(([val, label, count]) => (
                <button
                  type="button"
                  key={label}
                  aria-pressed={origin === val}
                  disabled={val !== '' && count === 0 && origin !== val}
                  onClick={() =>
                    update({
                      origin: val,
                      upstream:
                        !val || typed.some((a) => matchesUpstream(a, upstream) && matchesOrigin(a, val))
                          ? upstream
                          : '',
                    })
                  }
                >
                  {label}
                  <span>{count}</span>
                </button>
              ))}
            </div>
            <div className="catalog-filter-selects">
              {origin !== '本地' && (repos.length > 0 || upstream) && (
                <UpstreamFilter
                  value={upstream}
                  options={repos}
                  onChange={(v) => update({ upstream: v })}
                />
              )}
              <Select
                label="按分配范围筛选"
                value={scope}
                onChange={(v) => update({ scope: v })}
              >
                <option value="">全部范围 ({typed.length})</option>
                <optgroup label="分配状态">
                  {generalScopeOpts.map(({ value, label, count }) => (
                    <option key={value} value={value}>
                      {label} ({count})
                    </option>
                  ))}
                </optgroup>
                {projectScopeOpts.length > 0 && (
                  <optgroup label="项目">
                    {projectScopeOpts.map(({ value, label, count }) => (
                      <option key={value} value={value}>
                        {label} ({count})
                      </option>
                    ))}
                  </optgroup>
                )}
              </Select>
              <Select
                label="按分配工具筛选"
                value={tool}
                onChange={(v) => update({ tool: v as Filters['tool'] })}
              >
                <option value="">全部工具 ({typed.length})</option>
                {toolOpts.map((item) => (
                  <option key={item.tool} value={item.tool}>
                    {item.label} ({item.count})
                  </option>
                ))}
                <option value="-none">未分配 ({unassignedToolCount})</option>
              </Select>
              {(allTags.length > 0 || tag) && (
                <Select label="按标签筛选" value={tag} onChange={(v) => update({ tag: v })}>
                  <option value="">全部标签 ({choices.length})</option>
                  {choices.map(([name, count]) => (
                    <option key={name} value={name}>
                      {name} ({count})
                    </option>
                  ))}
                </Select>
              )}
              <button
                type="button"
                className="tag-manage-btn"
                title="管理标签（新建、重命名、删除与批量关联资源）"
                onClick={() => setTagManagerOpen(true)}
              >
                <Tags />
                <span>标签管理</span>
              </button>
              {(active || changedOnly) && (
                <button
                  type="button"
                  className="filter-reset-btn"
                  title="重置当前筛选条件"
                  onClick={clear}
                >
                  <RotateCcw />
                  重置
                </button>
              )}
            </div>
          </div>

          <div className="catalog-subbar">
            <div className="category-pills" role="group" aria-label="按用途分类">
              <button
                type="button"
                className="category-pill"
                aria-pressed={!category}
                onClick={() => update({ category: '', tag: '' })}
              >
                全部
                <span>{categoryContext.length}</span>
              </button>
              {topicsWithCounts.map((item) => (
                <button
                  type="button"
                  key={item.name}
                  className="category-pill"
                  aria-pressed={category === item.name}
                  onClick={() => chooseTopic(item.name)}
                >
                  {item.name}
                  <span>{item.count}</span>
                </button>
              ))}
            </div>
            <div className="catalog-view-tools">
              <Select
                label="分组方式"
                value={groupBy}
                onChange={(v) => update({ groupBy: v as GroupBy })}
              >
                <option value="source">按来源</option>
                <option value="category">按分类</option>
                <option value="scope">按分配范围</option>
                <option value="none">平铺</option>
              </Select>
              <Select
                label="排序方式"
                value={sort}
                onChange={(v) => update({ sort: v as SortBy })}
              >
                <option value="custom">自定义排序</option>
                <option value="name">按名称</option>
                <option value="updated">最近更新</option>
                <option value="assigned">分配数</option>
              </Select>
              <button
                type="button"
                className="index-collapse-btn"
                title="管理全局资源与分组排序（支持置顶、拖拽与搜索提权，全站同步生效）"
                onClick={() => setOrderModalOpen(true)}
              >
                <ArrowUpDown />
                <span>排序管理</span>
              </button>
              {!flatMode && grouped.length > 0 && (
                <button
                  type="button"
                  className="index-collapse-btn"
                  title={
                    allCollapsed
                      ? '展开全部资源分组（折叠状态自动记忆）'
                      : '收起全部资源分组（折叠状态自动记忆）'
                  }
                  onClick={() => {
                    setPreview(false)
                    setCollapsedState(new Set(allCollapsed ? [] : grouped.map((group) => group.key)))
                  }}
                >
                  {allCollapsed ? <ChevronsUpDown /> : <ChevronsDownUp />}
                  <span>{allCollapsed ? '展开全部' : '收起全部'}</span>
                </button>
              )}
              <button
                type="button"
                className="index-multi"
                aria-pressed={choosing}
                onClick={() => {
                  if (choosing) leaveSelection()
                  else {
                    setMulti(true)
                    setFocusedId(focused?.id || '')
                  }
                }}
              >
                <CheckSquare2 />
                <span>多选</span>
              </button>
              <div className="view-button" role="group" aria-label="视图模式">
                {[true, false].map((v) => (
                  <button
                    type="button"
                    className="view-mode-btn"
                    key={String(v)}
                    aria-pressed={v === list}
                    aria-label={v ? '列表视图' : '网格视图'}
                    title={v ? '分栏列表视图' : '网格视图'}
                    onClick={() => {
                      setList(v)
                      setPreview(false)
                      storageSet('lsh-view', v ? 'list' : 'grid')
                    }}
                  >
                    {v ? <List /> : <LayoutGrid />}
                    <span>{v ? '列表' : '网格'}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>
        </section>
      )}

      <div className={'catalog catalog-body ' + (list ? 'split' : 'gallery')}>
        <section className="catalog-index" aria-label="资源目录">
          {choosing && (
            <div className="selection-bar">
              <label>
                {selectAll}
                <span>全选 ({checkedHere}/{visible.length})</span>
              </label>
              <span className="selection-count">已选 <code>{selected.length}</code> 项</span>
              <div className="selection-actions">
                <button
                  type="button"
                  className="link"
                  disabled={!selected.length}
                  onClick={() => setReview(!reviewing)}
                >
                  {reviewing ? '返回筛选' : '查看已选'}
                </button>
                <button
                  type="button"
                  className="link"
                  disabled={!selected.length}
                  title="管理已选资源的分组或上游"
                  onClick={() => setManaging(selected)}
                >
                  分组
                </button>
                <button type="button" className="link" onClick={leaveSelection}>
                  取消
                </button>
                <button
                  type="button"
                  className="primary"
                  disabled={!selected.length}
                  onClick={() => assign(selected.map((a) => a.id))}
                >
                  <Link2 />
                  批量分配
                </button>
              </div>
            </div>
          )}
          <div
            ref={index}
            className={'catalog-items catalog-scroll' + (flatMode ? ' flat-items' : '')}
            onKeyDown={(event) => {
              if (!list || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return
              const buttons = Array.from(
                event.currentTarget.querySelectorAll<HTMLButtonElement>('.open-resource'),
              )
              const position = buttons.indexOf(event.target as HTMLButtonElement)
              if (position === -1) return
              event.preventDefault()
              const next = buttons[position + (event.key === 'ArrowDown' ? 1 : -1)]
              next?.focus()
              next?.click()
            }}
          >
            {flatMode ? (
              <div className="resource-group-items">
                {visible.map((a) => renderResourceItem(a, a.category || '未分类'))}
              </div>
            ) : (
              grouped.map((group) => {
                const closed = collapsed.has(group.key)
                const ids = group.assets.map((asset) => asset.id)
                const selectedCount = ids.filter((id) => checked.has(id)).length
                const groupLabel = resourceGroupLabel(group)
                const groupId = 'resource-group-' + encodeURIComponent(group.key)
                const managementScope = reviewing
                  ? '当前已选'
                  : active || kind !== 'all'
                    ? '当前筛选'
                    : '本组'
                const isSourceGroup = groupBy === 'source'
                const subscribable = groupBy === 'source' || groupBy === 'category'
                const groupSubs = subscribable ? subscriptions.get(group.key) || [] : []
                const subHint = groupSubs
                  .map(
                    (s) =>
                      `${s.target.name}（${s.tools.map((t) => toolNames[t]).join('、')}）`,
                  )
                  .join('；')
                const compactTile = !list && closed
                const previewAssets =
                  group.assets.length > 4 ? group.assets.slice(0, 3) : group.assets.slice(0, 4)
                const canDragGroup =
                  !choosing && (groupBy === 'source' || groupBy === 'category') && grouped.length > 1
                return (
                  <section
                    key={group.key}
                    className={
                      'resource-group' +
                      (closed ? ' is-collapsed' : '') +
                      (dragGroupKey === group.key ? ' is-dragging' : '') +
                      (overGroupKey === group.key && dragGroupKey !== group.key
                        ? ' is-drag-over'
                        : '')
                    }
                    aria-label={groupLabel}
                  >
                    <div
                      className="resource-group-header"
                      draggable={canDragGroup}
                      onDragStart={
                        canDragGroup
                          ? () => {
                              setDragGroupKey(group.key)
                            }
                          : undefined
                      }
                      onDragOver={
                        canDragGroup
                          ? (e) => {
                              if (!dragGroupKey) return
                              e.preventDefault()
                              if (overGroupKey !== group.key) setOverGroupKey(group.key)
                            }
                          : undefined
                      }
                      onDragEnd={
                        canDragGroup
                          ? () => {
                              setDragGroupKey(null)
                              setOverGroupKey(null)
                            }
                          : undefined
                      }
                      onDrop={
                        canDragGroup
                          ? (e) => {
                              if (!dragGroupKey) return
                              e.preventDefault()
                              void handleDropGroup(group.key)
                            }
                          : undefined
                      }
                    >
                      {choosing && (
                        <input
                          type="checkbox"
                          aria-label={'选择分组 ' + groupLabel}
                          checked={selectedCount === ids.length}
                          ref={(box) => {
                            if (box) box.indeterminate = selectedCount > 0 && selectedCount < ids.length
                          }}
                          onChange={(e) => changeSelection(ids, e.target.checked)}
                        />
                      )}
                      <button
                        type="button"
                        className="resource-group-toggle"
                        aria-expanded={!closed}
                        aria-controls={groupId}
                        aria-label={
                          (closed ? '展开 ' : '收起 ') +
                          groupLabel +
                          '，' +
                          ids.length +
                          ' 项' +
                          (choosing ? '，已选 ' + selectedCount + ' 项' : '')
                        }
                        title={groupLabel + '（按住 Alt/Option 点击可仅展开此组）'}
                        onClick={(event) => toggleGroup(group, event.altKey)}
                      >
                        <ChevronRight />
                        <span className="resource-group-title">{group.title}</span>
                        {isSourceGroup && group.source && (
                          <small className="resource-group-badge">
                            {group.custom ? '自定义' : group.source}
                          </small>
                        )}
                        {groupSubs.length > 0 && (
                          <small
                            className="resource-group-auto"
                            title={'已自动纳入：' + subHint}
                          >
                            {compactTile ? '自动' : '已自动纳入'}
                            {groupSubs.length > 1 ? ` · ${groupSubs.length}` : ''}
                          </small>
                        )}
                        <code className="resource-group-count">
                          {choosing ? selectedCount + '/' : ''}
                          {ids.length}
                        </code>
                      </button>
                      <div className="resource-group-actions">
                        {!choosing && !compactTile && grouped.length > 1 && (
                          <button
                            type="button"
                            className="icon-btn small resource-group-solo"
                            title={'仅展开「' + group.title + '」并折叠其余分组'}
                            aria-label={'仅展开 ' + group.title}
                            onClick={() => toggleGroup(group, true)}
                          >
                            <Focus />
                          </button>
                        )}
                        {!choosing && !compactTile && isSourceGroup && group.assets[0]?.upstream && (
                          <button
                            type="button"
                            className="icon-btn small resource-group-action"
                            disabled={manager.locked}
                            aria-label={'预览更新 ' + group.title}
                            title={'预览本组更新 · ' + group.title}
                            onClick={() => manager.previewGroup(group.assets)}
                          >
                            <CloudDownload />
                          </button>
                        )}
                        {!choosing && !compactTile && isSourceGroup && group.custom && (
                          <button
                            type="button"
                            className="icon-btn small resource-group-action"
                            title={'在「' + group.title + '」中新建资源'}
                            aria-label={'在分组中新建 ' + group.title}
                            onClick={() => create(group.title)}
                          >
                            <Plus />
                          </button>
                        )}
                        {!choosing && (
                          <button
                            type="button"
                            className="resource-group-assign resource-group-assign-pill"
                            aria-label={`分配 ${groupLabel}，${managementScope} ${ids.length} 项`}
                            title={
                              subscribable
                                ? `整组分配或开启自动纳入（${group.title}）`
                                : `分配${managementScope} ${ids.length} 项`
                            }
                            onClick={() =>
                              assign(
                                group.assets.map((a) => a.id),
                                subscribable ? group : undefined,
                              )
                            }
                          >
                            <Link2 />
                            <span>
                              {compactTile
                                ? '分配'
                                : subscribable
                                  ? '分配 / 自动纳入'
                                  : managementScope === '本组'
                                    ? '整组分配'
                                    : '分配'}
                            </span>
                          </button>
                        )}
                        {isSourceGroup && (
                          <button
                            type="button"
                            className="icon-btn small resource-group-manage"
                            aria-label={
                              '管理本组资源 ' + groupLabel + '，' + managementScope + ' ' + ids.length + ' 项'
                            }
                            title={'管理本组资源（' + managementScope + ' ' + ids.length + ' 项）'}
                            onClick={() => setManaging(group.assets)}
                          >
                            <Settings2 />
                          </button>
                        )}
                      </div>
                    </div>
                    {compactTile && (
                      <button
                        type="button"
                        tabIndex={-1}
                        className="collection-preview"
                        aria-label={'展开 ' + groupLabel + '，包含 ' + ids.length + ' 项资源'}
                        title={'点击展开「' + group.title + '」（共 ' + ids.length + ' 项）'}
                        onClick={(event) => toggleGroup(group, event.altKey)}
                      >
                        {previewAssets.map((item) => (
                          <span key={item.id} className="collection-preview-chip">
                            <ResourceIcon kind={item.kind} category={item.category} />
                            <span className="collection-preview-name">{item.name}</span>
                          </span>
                        ))}
                        {group.assets.length > 4 && (
                          <span className="collection-preview-more">+{group.assets.length - 3} 项</span>
                        )}
                      </button>
                    )}
                    <div id={groupId} className="resource-group-items" hidden={closed}>
                      {!closed && group.assets.map((a) => renderResourceItem(a, group.title))}
                    </div>
                  </section>
                )
              })
            )}
            {!visible.length && (
              <Empty icon={<SearchX />} title="没有匹配的资源" description="换个关键词或重置当前筛选条件。">
                <button type="button" onClick={clear}>
                  重置筛选条件
                </button>
              </Empty>
            )}
          </div>
          <div className="index-footer">
            <span>
              {flatMode
                ? `平铺 · ${visible.length} 项`
                : `${grouped.length} 组（展开 ${grouped.filter((g) => !collapsed.has(g.key)).length}） · ${visible.length} 项`}
            </span>
            <code>{platform}</code>
          </div>
        </section>
        {list &&
          !preview &&
          (sheet || (
            <div className="sheet-empty">
              <SearchX />
              {visible.length ? '展开任一分组选择资源查看详情' : '暂无可预览的资源'}
            </div>
          ))}
        {preview && sheet && (
          <Modal wide title="资源详情" close={() => setPreview(false)}>
            {sheet}
          </Modal>
        )}
        {managing && <ResourceGroupDialog assets={managing} close={() => setManaging(undefined)} />}
        {tagManagerOpen && (
          <TagManagerModal
            initialTag={tag}
            activeFilterTag={tag}
            onFilterTag={(nextTag, shouldClose) => {
              update({ tag: nextTag })
              if (shouldClose) setTagManagerOpen(false)
            }}
            close={() => setTagManagerOpen(false)}
          />
        )}
        {orderModalOpen && (
          <AssetOrderModal
            close={() => setOrderModalOpen(false)}
            onSaved={() => {
              if (sort !== 'custom') update({ sort: 'custom' })
            }}
          />
        )}
      </div>
    </>
  )
}
