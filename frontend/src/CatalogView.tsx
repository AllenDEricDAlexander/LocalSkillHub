import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  CheckSquare2,
  ChevronsDownUp,
  ChevronsUpDown,
  CloudDownload,
  ChevronRight,
  Focus,
  LayoutGrid,
  Link2,
  List,
  Plus,
  RotateCcw,
  SearchX,
  Settings2,
  Sparkles,
  X,
} from 'lucide-react'
import { toolNames, type Asset, type Detail, type Tool } from './api'
import { ResourceSheet } from './ResourceSheet'
import { hasDifference, LibraryBar, UpdateBadge, type LibraryUpstream } from './Sources'
import { ResourceGroupDialog } from './ResourceGroupDialog'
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
  tagOptions,
  toggleVisible,
  toolFilterOptions,
  upstreamOptions,
  type Filters,
  type GroupBy,
  type ResourceGroup,
  type SortBy,
} from './catalog'
import { Empty, Modal, ResourceIcon, SearchBox, Select } from './ui'
import { storageGet, storageSet, useHub, usePersistedSet } from './state'
import { UpstreamFilter } from './UpstreamFilter'

const validGroupModes: GroupBy[] = ['source', 'category', 'scope', 'none']
const validSortModes: SortBy[] = ['name', 'updated', 'assigned']

function readStoredMode<T extends string>(key: string, allowed: T[], fallback: T): T {
  const value = storageGet(key) as T | null
  return value && allowed.includes(value) ? value : fallback
}

export function readFilters(): Filters {
  const defaultGroup = readStoredMode('lsh-catalog-groupby', validGroupModes, 'source')
  const defaultSort = readStoredMode('lsh-catalog-sort', validSortModes, 'name')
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
    data: { assets, targets, platform },
    checked,
    setChecked,
  } = useHub()
  const [list, setList] = useState(() => storageGet('lsh-view') !== 'grid')
  const [multi, setMulti] = useState(false)
  const [focusedId, setFocusedId] = useState('')
  const [openPreview, setPreview] = useState(false)
  const index = useRef<HTMLDivElement>(null)
  const [review, setReview] = useState(false)
  const [changedOnly, setChangedOnly] = useState(false)
  const groupBy: GroupBy = current.groupBy || 'source'
  const sort: SortBy = current.sort || 'name'
  const [persistedCollapsed, setPersistedCollapsed] = usePersistedSet('lsh-collapsed:catalog:' + groupBy)
  const [tempCollapsed, setTempCollapsed] = useState<Set<string>>(new Set())
  const [managing, setManaging] = useState<Asset[]>()

  const { kind, category, query, tag, scope, origin, upstream, tool = '' } = current
  const assigned = useMemo(() => assignments(assets, targets), [assets, targets])
  const subscriptions = useMemo(() => groupSubscriptions(targets), [targets])
  const selected = useMemo(() => assets.filter((a) => checked.has(a.id)), [assets, checked])
  const reviewing = review && !!selected.length
  // When searching by keyword, reviewing selection, or inspecting diffs, temporarily auto-expand matching groups
  // without wiping the user's saved collapsed groups!
  const useTemporaryCollapse = reviewing || changedOnly || query.trim() !== ''
  const collapsed = useTemporaryCollapse ? tempCollapsed : persistedCollapsed

  useEffect(() => {
    setTempCollapsed(new Set())
  }, [query, reviewing, changedOnly])

  const typed = useMemo(
    () => assets.filter((a) => current.kind === 'all' || a.kind === current.kind),
    [assets, current.kind],
  )
  // Compute category counts matching current kind + origin/upstream/scope/tool so pills stay informative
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
  const topicsWithCounts = useMemo(() => categoryOptions(categoryContext), [categoryContext])
  const scopes = useMemo(() => scopeOptions(typed, targets), [typed, targets])
  const generalScopeOpts = scopes.filter((item) => item.group === 'general')
  const projectScopeOpts = scopes.filter((item) => item.group === 'project')
  const toolOpts = useMemo(() => toolFilterOptions(typed, targets), [typed, targets])
  const unassignedToolCount = useMemo(
    () => typed.filter((a) => matchesTool(a, targets, '-none')).length,
    [typed, targets],
  )
  const scopedForTags = useMemo(
    () => typed.filter((a) => !category || (a.category || '未分类') === category),
    [typed, category],
  )
  const choices = useMemo(() => tagOptions(scopedForTags), [scopedForTags])
  const filtered = useMemo(
    () => results(assets, current, assigned, targets),
    [assets, current, assigned, targets],
  )

  const visible = reviewing
    ? selected
    : changedOnly
      ? filtered.filter((a) => hasDifference(manager.checks.get(a.id)))
      : filtered
  const choosing = multi || selected.length > 0
  const grouped = useMemo(
    () => groupResourcesBy(visible, groupBy, assigned, targets),
    [visible, groupBy, assigned, targets],
  )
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
  const repo = repos.find((item) => item.key === upstream)
  const originCounts = useMemo(
    () => ({
      local: typed.filter((a) => !a.upstream).length,
      tracked: typed.filter((a) => !!a.upstream).length,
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
    // Ensure the group containing the newly created resource is expanded without wiping other collapsed groups
    const targetGroups = groupResourcesBy(assets.filter((a) => created.includes(a.id)), groupBy, assigned, targets)
    if (targetGroups.length) {
      setPersistedCollapsed((prev) => {
        const next = new Set(prev)
        for (const g of targetGroups) next.delete(g.key)
        return next
      })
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
    else setPersistedCollapsed(updater)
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

  function renderResourceItem(a: Asset, groupTitle: string) {
    const currentItem = a.id === focused?.id
    const refs = assigned.get(a.id) || []
    const scopeSummary = scopeDetails(a, refs).join('、')
    const compactScopes = scopeNames(a, refs)
    const info = [a.name, groupTitle, scopeSummary, a.id].filter(Boolean).join(' · ')
    return (
      <article
        key={groupTitle + ':' + a.id}
        data-asset={a.id}
        aria-label={info}
        className={
          'resource' +
          (currentItem && list ? ' current' : '') +
          (checked.has(a.id) ? ' checked' : '')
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
              </span>
              <span className="resource-description">
                {a.summary || a.description || a.slug}
              </span>
              <span className="resource-meta-row">
                {groupBy !== 'category' && (
                  <span className="resource-cat-badge">{a.category || '未分类'}</span>
                )}
                {a.tags.slice(0, list ? 2 : 3).map((t) => (
                  <span className="resource-tag-pill" key={t}>
                    {t}
                  </span>
                ))}
                {refs.length > 0 ? (
                  <span className="resource-scope-pill assigned" title={scopeSummary}>
                    {refs.length === 1 ? compactScopes[0] : `${refs.length} 个位置`}
                  </span>
                ) : (
                  !list && <span className="resource-scope-pill">未分配</span>
                )}
              </span>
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
        create={() => create()}
        importLocal={importLocal}
      />
      {!reviewing && (
        <section className="catalog-filter-bar" aria-label="资源筛选栏">
          <div className="catalog-filter-primary">
            <SearchBox
              value={query}
              set={(q) => update({ query: q })}
              placeholder="搜索名称、用途、标签、仓库或项目"
              shortcut={platform === 'macOS' ? '⌘ F' : 'Ctrl+F'}
            />
            <div className="kind-switch segments" role="group" aria-label="资源类型">
              {(['all', 'skill', 'subagent'] as const).map((v) => (
                <button key={v} aria-pressed={kind === v} onClick={() => switchType(v)}>
                  {v === 'all' ? '全部' : v === 'skill' ? 'Skill' : 'Subagent'}
                  <span>{v === 'all' ? assets.length : assets.filter((a) => a.kind === v).length}</span>
                </button>
              ))}
            </div>
            <div className="catalog-filter-selects">
              <Select
                label="按归属或项目筛选"
                value={scope}
                onChange={(v) => update({ scope: v })}
              >
                <option value="">全部归属 ({typed.length})</option>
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
              {(toolOpts.length > 0 || tool) && (
                <Select
                  label="按分配工具筛选"
                  value={tool}
                  onChange={(v) => update({ tool: v as Filters['tool'] })}
                >
                  <option value="">全部工具</option>
                  {toolOpts.map((item) => (
                    <option key={item.tool} value={item.tool}>
                      {item.label} ({item.count})
                    </option>
                  ))}
                  <option value="-none">未分配工具 ({unassignedToolCount})</option>
                </Select>
              )}
              <Select
                label="按来源筛选"
                value={origin}
                onChange={(v) =>
                  update({
                    origin: v,
                    upstream:
                      !v || typed.some((a) => matchesUpstream(a, upstream) && matchesOrigin(a, v))
                        ? upstream
                        : '',
                  })
                }
              >
                <option value="">全部来源 ({typed.length})</option>
                <option value="本地">本地维护 ({originCounts.local})</option>
                <option value="已关联">跟踪上游 ({originCounts.tracked})</option>
                {originCounts.github > 0 && (
                  <option value="GitHub">GitHub ({originCounts.github})</option>
                )}
                {originCounts.skillhub > 0 && (
                  <option value="SkillHub">SkillHub ({originCounts.skillhub})</option>
                )}
              </Select>
              {origin !== '本地' && (repos.length > 0 || upstream) && (
                <UpstreamFilter
                  value={upstream}
                  options={repos}
                  onChange={(v) => update({ upstream: v })}
                />
              )}
              {(choices.length > 0 || tag) && (
                <Select label="按标签筛选" value={tag} onChange={(v) => update({ tag: v })}>
                  <option value="">全部标签 ({choices.length})</option>
                  {choices.map(([name, count]) => (
                    <option key={name} value={name}>
                      {name} ({count})
                    </option>
                  ))}
                </Select>
              )}
            </div>
          </div>
          <div className="catalog-category-strip" role="group" aria-label="按用途分类">
            <div className="category-pills">
              <button
                type="button"
                className="category-pill"
                aria-pressed={!category}
                onClick={() => update({ category: '', tag: '' })}
              >
                全部用途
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
            {(active || changedOnly) && (
              <div className="applied-filters">
                <span className="applied-count">
                  匹配 <strong>{visible.length}</strong> / {assets.length}
                </span>
                {(['scope', 'tool', 'origin', 'upstream', 'category', 'tag'] as const).map((field) => {
                  const val = current[field]
                  if (!val) return null
                  const label =
                    field === 'scope'
                      ? scopes.find((o) => o.value === scope)?.label || scope
                      : field === 'tool'
                        ? val === '-none'
                          ? '未分配工具'
                          : toolNames[val as Tool] || val
                        : field === 'upstream'
                          ? repo?.repo || '上游已移除'
                          : val
                  return (
                    <button
                      key={field}
                      type="button"
                      className="picked"
                      onClick={() => (field === 'category' ? chooseTopic('') : update({ [field]: '' }))}
                    >
                      <span>{label}</span>
                      <X />
                    </button>
                  )
                })}
                {query.trim() && (
                  <button type="button" className="picked" onClick={() => update({ query: '' })}>
                    <span>“{query.trim()}”</span>
                    <X />
                  </button>
                )}
                <button type="button" className="link reset-filters" onClick={clear}>
                  <RotateCcw size={13} />
                  重置筛选
                </button>
              </div>
            )}
          </div>
        </section>
      )}
      <div className={'catalog ' + (list ? 'split' : 'gallery')}>
        <section className="catalog-index" aria-label="资源目录">
          <div className="index-order">
            {choosing ? (
              <>
                <label>{selectAll}全选当前结果</label>
                <button className="link" onClick={leaveSelection}>
                  取消选择
                </button>
              </>
            ) : (
              <>
                <div className="index-actions">
                  <Select
                    label="分组方式"
                    value={groupBy}
                    onChange={(v) => update({ groupBy: v as GroupBy })}
                  >
                    <option value="source">按来源分组</option>
                    <option value="category">按用途分类</option>
                    <option value="scope">按分配位置</option>
                    <option value="none">平铺不分组</option>
                  </Select>
                  <Select
                    label="排序方式"
                    value={sort}
                    onChange={(v) => update({ sort: v as SortBy })}
                  >
                    <option value="name">按名称排序</option>
                    <option value="assigned">按分配数排序</option>
                    <option value="updated">按最近更新</option>
                  </Select>
                  {!flatMode && grouped.length > 0 && (
                    <button
                      type="button"
                      className="index-collapse-btn"
                      title={
                        allCollapsed
                          ? '展开全部资源分组（折叠状态自动跨页记忆）'
                          : '收起全部资源分组（折叠状态自动跨页记忆）'
                      }
                      onClick={() => {
                        setPreview(false)
                        setCollapsedState(new Set(allCollapsed ? [] : grouped.map((group) => group.key)))
                      }}
                    >
                      {allCollapsed ? <ChevronsUpDown /> : <ChevronsDownUp />}
                      {allCollapsed ? '展开全部' : '收起全部'}
                    </button>
                  )}
                </div>
                <div className="index-right-tools">
                  <button
                    type="button"
                    className="index-multi"
                    onClick={() => {
                      setMulti(true)
                      setFocusedId(focused?.id || '')
                    }}
                  >
                    <CheckSquare2 />
                    多选
                  </button>
                  <div className="view-button" role="group" aria-label="视图">
                    {[true, false].map((v) => (
                      <button
                        className="icon-btn small"
                        key={String(v)}
                        aria-pressed={v === list}
                        aria-label={v ? '分栏列表视图' : '卡片网格视图'}
                        title={v ? '分栏列表视图' : '卡片网格视图'}
                        onClick={() => {
                          setList(v)
                          setPreview(false)
                          storageSet('lsh-view', v ? 'list' : 'grid')
                        }}
                      >
                        {v ? <List /> : <LayoutGrid />}
                      </button>
                    ))}
                  </div>
                </div>
              </>
            )}
          </div>
          <div
            ref={index}
            className={'catalog-items' + (flatMode ? ' flat-items' : '')}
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
                const assignedInGroup = group.assets.filter(
                  (asset) => (assigned.get(asset.id)?.length || 0) > 0,
                ).length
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
                return (
                  <section
                    key={group.key}
                    className={'resource-group' + (closed ? ' is-collapsed' : '')}
                    aria-label={groupLabel}
                  >
                    <div className="resource-group-header">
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
                        {group.source && (
                          <small className="resource-group-badge">
                            {group.custom ? '自定义' : group.source}
                          </small>
                        )}
                        {groupSubs.length > 0 && (
                          <small
                            className="resource-group-auto"
                            title={'已开启自动纳入：' + subHint}
                          >
                            <Sparkles size={11} />
                            自动纳入 {groupSubs.length}
                          </small>
                        )}
                        {groupBy !== 'scope' && assignedInGroup > 0 && (
                          <small className="resource-group-assigned" title={`本组已分配 ${assignedInGroup} 项`}>
                            已用 {assignedInGroup}
                          </small>
                        )}
                        <span className="resource-group-count">
                          {choosing ? selectedCount + '/' : ''}
                          {ids.length}
                        </span>
                      </button>
                      {!choosing && grouped.length > 1 && (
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
                      {!choosing && isSourceGroup && group.assets[0].upstream && (
                        <button
                          type="button"
                          className="resource-group-assign"
                          disabled={manager.locked}
                          aria-label={'预览更新 ' + group.title}
                          title={'预览本组更新 · ' + group.title}
                          onClick={() => manager.previewGroup(group.assets)}
                        >
                          <CloudDownload />
                          <span>预览更新</span>
                        </button>
                      )}
                      {!choosing && isSourceGroup && group.custom && (
                        <button
                          type="button"
                          className="resource-group-assign"
                          title={'在「' + group.title + '」中新建资源'}
                          aria-label={'在分组中新建 ' + group.title}
                          onClick={() => create(group.title)}
                        >
                          <Plus />
                          <span>添加成员</span>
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
                          onClick={() => assign(ids, subscribable ? group : undefined)}
                        >
                          <Link2 />
                          <span>{managementScope === '本组' ? '整组分配' : '分配筛选项'}</span>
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
                    <div id={groupId} className="resource-group-items" hidden={closed}>
                      {!closed && group.assets.map((a) => renderResourceItem(a, group.title))}
                    </div>
                  </section>
                )
              })
            )}
            {!visible.length && (
              <Empty icon={<SearchX />} title="没有匹配的资源" description="换个关键词或重置当前筛选条件。">
                <button onClick={clear}>重置筛选条件</button>
              </Empty>
            )}
          </div>
          {choosing ? (
            <div className="selection-bar">
              <strong>已选 {selected.length} 项</strong>
              <button
                className="link"
                disabled={!selected.length}
                onClick={() => setReview(!reviewing)}
              >
                {reviewing ? '返回筛选' : '查看已选'}
              </button>
              <button
                className="link"
                disabled={!selected.length}
                title="管理已选资源的分组或上游"
                onClick={() => setManaging(selected)}
              >
                分组
              </button>
              <button
                className="primary"
                disabled={!selected.length}
                onClick={() => assign(selected.map((a) => a.id))}
              >
                <Link2 />
                批量分配
              </button>
            </div>
          ) : (
            <div className="index-footer">
              <span>
                {flatMode
                  ? `平铺共 ${visible.length} 项资源`
                  : `${grouped.length} 个分组（展开 ${grouped.filter((g) => !collapsed.has(g.key)).length}） · ${visible.length} 项资源`}
              </span>
              <span>{platform}</span>
            </div>
          )}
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
      </div>
    </>
  )
}
