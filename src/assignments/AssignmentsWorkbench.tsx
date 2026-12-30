import { useEffect, useMemo, useState } from 'react'
import { ArrowLeft, ArrowRight, ArrowUpDown, ChevronRight, ChevronsDownUp, ChevronsUpDown, Focus, Link2, Link2Off, LoaderCircle, Pencil, RefreshCw, Save, Sparkles, X } from 'lucide-react'
import { actionable, actionLabels, assignedIds, hiddenToolsSet, hub, kindNames, linkTools, orderedTools, supportsKind, toolNames, tools, visibleTools, type ActionResult, type Asset, type LinkRow, type Project, type Tool } from '../platform/api'
import { assignments, categories, describeGroupKey, groupResourcesBy, matchesUpstream, resourceGroupLabel, scopeDetails, sourceLabel, textMatch, upstreamOptions, type GroupBy } from '../library/catalog'
import { UpstreamFilter } from '../sources/UpstreamFilter'
import { AssetOrderModal, ToolOrderModal } from '../components/OrderModals'
import { FlatToolBar, ProjectDirBar, groupAssignedIds, projectDirGroups, type ProjectDirGroup } from '../components/ToolSelect'
import { changedDraftTools, initialDraft, isAssetViaGroup, isGroupSubscribed, resolveDraft, sameDraft, toggleGroupSubscription, updateAssignment, type AssignmentDraft } from './assignmentModel'
import { globalResourcePath } from '../platform/toolPaths'
import { storageGet, storageSet, useHub, usePersistedSet } from '../app/state'
import { Alert, CopyPath, Empty, ResourceIcon, SearchBox, Select, useTask } from '../components/ui'
import { Choice, saveDraft, toggleDraftAssetsForTools, toggleGroupSubscriptionForTools } from './draftHelpers'
import { LinkSyncModal, linkDotTone, scopedPlanRows } from './LinkSyncModal'

export function Assignments({
  project,
  edit,
}: {
  project: Project
  edit?: () => void
}) {
  const { data, go, refresh, notify, preferredTool } = useHub()
  const global = project.id === 'global'
  const allOrderedTools = useMemo(() => orderedTools(data.order), [data.order])
  const toolOrder = useMemo(() => visibleTools(data.order), [data.order])
  const hiddenCount = useMemo(() => hiddenToolsSet(data.order).size, [data.order])
  const [pending, setPending] = useState<{ original: Project; draft: AssignmentDraft }>()
  const [toolOrderOpen, setToolOrderOpen] = useState(false)
  const [assetOrderOpen, setAssetOrderOpen] = useState(false)
  const [activeTool, setActiveTool] = useState<Tool>(
    () =>
      toolOrder.find((tool) => tool === preferredTool) ??
      toolOrder.find(
        (tool) =>
          assignedIds(project.assignments, tool).length > 0 ||
          assignedIds(project.group_assignments || {}, tool).length > 0,
      ) ??
      toolOrder[0] ??
      'codex',
  )
  useEffect(() => {
    if (!toolOrder.includes(activeTool) && toolOrder[0]) {
      setActiveTool(toolOrder[0])
    }
  }, [toolOrder, activeTool])
  // Opening a project with active skills defaults directly to 'active' ('本项目已用')
  const [viewMode, setViewMode] = useState<'all' | 'active' | 'unassigned'>(() => {
    if (!global) {
      const hasAny =
        Object.values(project.assignments).some((ids) => (ids?.length || 0) > 0) ||
        Object.values(project.group_assignments || {}).some((keys) => (keys?.length || 0) > 0)
      return hasAny ? 'active' : 'all'
    }
    return 'all'
  })
  const [kindFilter, setKindFilter] = useState<'' | 'skill' | 'subagent'>('')
  const [groupBy, setGroupBy] = useState<GroupBy>(() => {
    const stored = storageGet('lsh-assign-groupby')
    return stored === 'category' || stored === 'none' ? stored : 'source'
  })
  const [search, setSearch] = useState('')
  const [area, setArea] = useState('')
  const [upstream, setUpstream] = useState('')
  const [persistedCollapsed, setPersistedCollapsed] = usePersistedSet(
    `lsh-collapsed:assign:${project.id}:${groupBy}`,
  )
  const [tempCollapsed, setTempCollapsed] = useState<Set<string>>(new Set())
  const [linkModal, setLinkModal] = useState<{ open: boolean; result?: ActionResult }>({ open: false })
  const { run, busy, error } = useTask()

  const searching = search.trim() !== ''
  const collapsed = searching ? tempCollapsed : persistedCollapsed

  useEffect(() => {
    setTempCollapsed(new Set())
  }, [search])

  const dirGroups = useMemo(
    () =>
      projectDirGroups(
        data.project_dirs,
        data.platform,
        data.order?.customized ? toolOrder : undefined,
      ),
    [data.project_dirs, data.platform, data.order?.customized, toolOrder],
  )
  const currentDirGroup = useMemo<ProjectDirGroup>(
    () => dirGroups.find((g) => g.tools.includes(activeTool)) ?? dirGroups[0],
    [dirGroups, activeTool],
  )
  const scopeTools = useMemo<readonly Tool[]>(
    () => (global ? [activeTool] : currentDirGroup.tools),
    [global, activeTool, currentDirGroup],
  )
  const supportsSubagentInScope = useMemo(
    () => scopeTools.includes('codex'),
    [scopeTools],
  )
  const contextLabel = global ? toolNames[activeTool] : currentDirGroup.shortLabel

  const baseDraft = useMemo(() => initialDraft(project), [project])
  const baseValue = useMemo(() => resolveDraft(baseDraft, data.assets), [baseDraft, data.assets])
  const draft = pending?.draft || baseDraft
  const value = useMemo(() => resolveDraft(draft, data.assets), [draft, data.assets])

  const activeIds = useMemo(
    () => (global ? assignedIds(value, activeTool) : groupAssignedIds(value, scopeTools)),
    [global, value, activeTool, scopeTools],
  )
  const baseActiveIds = useMemo(
    () => (global ? assignedIds(baseValue, activeTool) : groupAssignedIds(baseValue, scopeTools)),
    [global, baseValue, activeTool, scopeTools],
  )
  const subscribedGroupKeys = useMemo(
    () =>
      global
        ? assignedIds(draft.groups, activeTool)
        : [...new Set(scopeTools.flatMap((t) => assignedIds(draft.groups, t)))],
    [global, draft.groups, activeTool, scopeTools],
  )

  const directory = global ? data.homes[activeTool] : currentDirGroup.dir
  const resolvedToolDir = directory
    ? global
      ? globalResourcePath(directory, 'skill', data.platform)
      : directory
    : ''
  const resolvedSubagentGlobalDir =
    global && activeTool === 'codex' && directory
      ? globalResourcePath(directory, 'subagent', data.platform)
      : ''

  const resolvedProjectFullDir = useMemo(() => {
    if (global || !currentDirGroup.dir) return ''
    const sep = data.platform === 'Windows' ? '\\' : '/'
    const rel =
      data.platform === 'Windows'
        ? currentDirGroup.dir.replace(/\//g, '\\')
        : currentDirGroup.dir
    const rootPrefix = project.path ? project.path.replace(/[/\\]+$/, '') : '<项目目录>'
    return rootPrefix + sep + rel
  }, [global, currentDirGroup.dir, data.platform, project.path])

  // Check if a legacy project TOML only listed skills under some tools (e.g. codex) in a shared directory
  const hasUnsyncedPeersInDir = useMemo(() => {
    if (global || !currentDirGroup.isShared) return false
    const unionSkillIds = activeIds.filter((id) => !id.startsWith('subagent/'))
    if (!unionSkillIds.length && !subscribedGroupKeys.length) return false
    return currentDirGroup.tools.some((t) => {
      const toolSkills = assignedIds(value, t).filter((id) => !id.startsWith('subagent/'))
      if (toolSkills.length !== unionSkillIds.length) return true
      const toolGroups = assignedIds(draft.groups, t)
      return toolGroups.length !== subscribedGroupKeys.length
    })
  }, [global, currentDirGroup, activeIds, subscribedGroupKeys, value, draft.groups])

  const assigned = useMemo(() => assignments(data.assets, data.targets), [data.assets, data.targets])
  const draftScopes = useMemo(
    () =>
      pending
        ? assignments(
            data.assets,
            data.targets.map((target) =>
              target.id === project.id ? { ...target, assignments: value } : target,
            ),
          )
        : assigned,
    [pending, data.assets, data.targets, project.id, value, assigned],
  )

  const scopeRows = useMemo(() => scopedPlanRows(data.plan, project.id), [data.plan, project.id])
  const rowByAsset = useMemo(() => {
    const map = new Map<string, LinkRow>()
    for (const row of scopeRows) {
      const rowTools = linkTools(row)
      if (rowTools.some((t) => scopeTools.includes(t))) {
        map.set(row.asset_id, row)
      }
    }
    return map
  }, [scopeRows, scopeTools])

  const changedToolsList = useMemo(
    () => (pending ? changedDraftTools(pending.original, draft) : []),
    [pending, draft],
  )
  const changedToolsSet = useMemo(() => new Set(changedToolsList), [changedToolsList])

  const usedToolCount = useMemo(
    () => tools.filter((tool) => assignedIds(value, tool).length > 0).length,
    [value],
  )
  const usedDirGroupCount = useMemo(
    () => dirGroups.filter((g) => groupAssignedIds(value, g.tools).length > 0).length,
    [dirGroups, value],
  )
  const totalUniqueInProject = useMemo(
    () => new Set(tools.flatMap((tool) => assignedIds(value, tool))).size,
    [value],
  )

  const missing = [
    ...new Set(
      Object.values(value)
        .flat()
        .filter((id) => !data.assets.some((a) => a.id === id)),
    ),
  ]
  const forScopeTools = (targetTools: readonly Tool[], mode: string) => {
    const allowsSubagent = targetTools.some((t) => supportsKind(t, 'subagent'))
    return data.assets.filter(
      (a) =>
        (a.kind === 'skill' || allowsSubagent) &&
        ((mode !== 'subagent' && mode !== 'skill') || a.kind === mode),
    )
  }
  const allCompatible = forScopeTools(scopeTools, '')
  const assignedCompatibleCount = allCompatible.filter((a) => activeIds.includes(a.id)).length
  const unassignedCompatibleCount = allCompatible.length - assignedCompatibleCount

  const candidates = forScopeTools(scopeTools, kindFilter)
  const repos = upstreamOptions(candidates)
  const workspaceHasRepos = useMemo(() => upstreamOptions(data.assets).length > 0, [data.assets])
  const visible = candidates.filter((a) => {
    if (area && (a.category || '未分类') !== area) return false
    if (!matchesUpstream(a, upstream)) return false
    if (!textMatch(a, search, assigned.get(a.id))) return false
    if (viewMode === 'all') return true
    if (viewMode === 'active') {
      // Keep items visible in 'active' tab while unsaved draft unchecks them so rows don't jump away mid-click
      return activeIds.includes(a.id) || (!!pending && baseActiveIds.includes(a.id))
    }
    return !activeIds.includes(a.id)
  })

  const grouped = useMemo(
    () => groupResourcesBy(visible, groupBy, draftScopes, data.targets, data.order?.groups),
    [visible, groupBy, draftScopes, data.targets, data.order?.groups],
  )
  const isFlat = groupBy === 'none'
  const allCollapsed = !isFlat && grouped.length > 0 && grouped.every((group) => collapsed.has(group.key))
  const unselectedGroups = grouped.filter((g) => !g.assets.some((a) => activeIds.includes(a.id)))
  const canCollapseUnselected =
    !isFlat &&
    viewMode === 'all' &&
    unselectedGroups.length > 0 &&
    unselectedGroups.some((g) => !collapsed.has(g.key))
  const filtered = !!(search.trim() || area || upstream || kindFilter || viewMode !== 'all')

  function setCollapsedState(updater: Set<string> | ((previous: Set<string>) => Set<string>)) {
    if (searching) setTempCollapsed(updater)
    else setPersistedCollapsed(updater)
  }

  function toggleGroups(keys: string[], close: boolean) {
    setCollapsedState((previous) => {
      const next = new Set(previous)
      for (const key of keys) {
        if (close) next.add(key)
        else next.delete(key)
      }
      return next
    })
  }

  function soloGroup(key: string) {
    const otherKeys = grouped.filter((g) => g.key !== key).map((g) => g.key)
    const alreadySolo =
      !collapsed.has(key) && otherKeys.length > 0 && otherKeys.every((k) => collapsed.has(k))
    setCollapsedState(new Set(alreadySolo ? [] : otherKeys))
  }

  function applyDraft(next: AssignmentDraft) {
    const origin = pending?.original || project
    setPending(sameDraft(origin, next) ? undefined : { original: origin, draft: next })
  }

  const select = (ids: string[], checked: boolean, unsubscribeGroupKey?: string) => {
    applyDraft(
      toggleDraftAssetsForTools(draft, scopeTools, ids, checked, data.assets, unsubscribeGroupKey),
    )
  }

  function toggleAutoInclude(groupKey: string) {
    applyDraft(
      toggleGroupSubscriptionForTools(draft, scopeTools, groupKey, data.assets),
    )
  }

  function alignSharedDirPeers() {
    if (global || !currentDirGroup.isShared) return
    const unionDirectSkills = [
      ...new Set(
        currentDirGroup.tools.flatMap((t) =>
          assignedIds(draft.direct, t).filter((id) => !id.startsWith('subagent/')),
        ),
      ),
    ]
    let next = draft
    for (const gKey of subscribedGroupKeys) {
      for (const t of currentDirGroup.tools) {
        if (!isGroupSubscribed(next, t, gKey)) {
          next = toggleGroupSubscription(next, t, gKey, true, data.assets)
        }
      }
    }
    let nextDirect = next.direct
    for (const t of currentDirGroup.tools) {
      nextDirect = updateAssignment(nextDirect, t, unionDirectSkills, true)
    }
    applyDraft({ ...next, direct: nextDirect })
  }

  const activeVisible = visible.filter((asset) => activeIds.includes(asset.id)).length
  const pendingToolCount = changedToolsList.length
  const pendingDirCount = useMemo(
    () => dirGroups.filter((g) => g.tools.some((t) => changedToolsSet.has(t))).length,
    [dirGroups, changedToolsSet],
  )

  function changeFilter(tool: Tool, nextKind: '' | 'skill' | 'subagent') {
    const nextGroup = global ? undefined : dirGroups.find((g) => g.tools.includes(tool))
    const nextScopeTools: readonly Tool[] = nextGroup ? nextGroup.tools : [tool]
    const allowsSubagent = nextScopeTools.includes('codex')
    const validKind = !allowsSubagent && nextKind === 'subagent' ? '' : nextKind
    const available = forScopeTools(nextScopeTools, validKind)
    if (upstream && !available.some((a) => matchesUpstream(a, upstream))) setUpstream('')
    if (area && !available.some((a) => (a.category || '未分类') === area)) setArea('')
    setActiveTool(tool)
    setKindFilter(validKind)
    // When switching to an unused directory/tool in project detail, reveal all resources so user can assign right away
    if (!global && viewMode === 'active' && groupAssignedIds(value, nextScopeTools).length === 0) {
      setViewMode('all')
    }
  }
  const changeTool = (tool: Tool) => changeFilter(tool, kindFilter)

  function handleSaveAndSync() {
    if (!pending) return
    void run(async () => {
      await saveDraft(pending.original, draft)
      setPending(undefined)
      const latest = await refresh()
      if (!latest) return
      const targetRows = scopedPlanRows(latest.plan, project.id)
      const eligible = targetRows.filter(actionable)
      const hasAdopt = eligible.some((r) => r.action === 'adopt')
      const hasConflict = targetRows.some((r) => r.action === 'conflict')
      if (eligible.length > 0 && !hasAdopt) {
        const res = await hub<ActionResult>('apply', {
          revision: latest.revision,
          keys: eligible.map((r) => r.key),
        })
        if (res.errors.length) {
          await refresh()
          setLinkModal({ open: true, result: res })
          return
        }
        await refresh(
          hasConflict
            ? `已保存并同步 ${res.applied} 项链接（另有冲突项待检查）`
            : `已保存分配并同步 ${res.applied} 项本机链接`,
        )
        if (hasConflict) setLinkModal({ open: true })
        return
      }
      if (hasAdopt || hasConflict) {
        await refresh('分配清单已保存，请确认本机链接同步')
        setLinkModal({ open: true })
        return
      }
      await refresh(
        !global && !project.path ? '分配清单已保存（绑定项目目录后即可同步链接）' : '分配清单已保存',
      )
    })
  }

  function quickSyncCurrentScope() {
    const eligible = scopeRows.filter(actionable)
    if (!eligible.length) return
    if (eligible.some((r) => r.action === 'adopt')) {
      setLinkModal({ open: true })
      return
    }
    void run(async () => {
      const res = await hub<ActionResult>('apply', {
        revision: data.revision,
        keys: eligible.map((r) => r.key),
      })
      if (res.errors.length) {
        await refresh()
        setLinkModal({ open: true, result: res })
        return
      }
      await refresh(`已同步 ${res.applied} 项本机链接`)
    })
  }

  function handleBack() {
    if (busy) return
    if (
      pending &&
      typeof window !== 'undefined' &&
      !window.confirm('当前有未保存的分配修改，确定放弃修改并返回项目列表？')
    ) {
      return
    }
    go('projects')
  }

  const pendingRows = scopeRows.filter(actionable)
  const pendingLinkCount = pendingRows.length
  const conflictLinkCount = scopeRows.filter((r) => r.action === 'conflict').length
  const keptLinkCount = scopeRows.filter(
    (r) => r.action === 'keep' || r.action === 'inherited',
  ).length
  const hasAdoptInScope = pendingRows.some((r) => r.action === 'adopt')

  function renderResourceRow(asset: Asset) {
    const checked = activeIds.includes(asset.id)
    const wasChecked = baseActiveIds.includes(asset.id)
    const linkRow = !pending ? rowByAsset.get(asset.id) : undefined
    const viaGroup = scopeTools.some((t) => isAssetViaGroup(draft, t, asset))
    const otherDirsInProject = !global
      ? dirGroups
          .filter(
            (g) =>
              g.key !== currentDirGroup.key &&
              groupAssignedIds(value, g.tools).includes(asset.id),
          )
          .map((g) => g.dir || toolNames[g.primaryTool])
      : []
    const enabledInGlobal = !global
      ? scopeTools.some((t) => assignedIds(data.targets[0].assignments, t).includes(asset.id))
      : false
    const scopeSummary = global
      ? scopeDetails(asset, draftScopes.get(asset.id) || []).join('、')
      : otherDirsInProject.length > 0
        ? `本项目亦启用 ${otherDirsInProject.join('、')}`
        : enabledInGlobal
          ? '全局已启用'
          : ''

    return (
      <div
        className={'wb-resource-row' + (checked ? ' is-checked' : '')}
        key={asset.id}
        role="row"
      >
        <div role="cell" className="wb-resource-main">
          <label className="wb-resource-choice">
            <input
              type="checkbox"
              aria-label={contextLabel + ' · 分配 ' + asset.name + ' · ' + asset.id}
              checked={checked}
              disabled={busy}
              onChange={(event) => select([asset.id], event.target.checked)}
            />
            <ResourceIcon kind={asset.kind} category={asset.category} />
            <span className="wb-resource-body">
              <span className="wb-resource-title-line">
                <strong className="wb-resource-name">{asset.name}</strong>
                {asset.kind === 'subagent' && (
                  <span className="wb-subtle-tag">{kindNames[asset.kind]}</span>
                )}
                {viaGroup && <span className="wb-subtle-tag is-auto">自动纳入</span>}
              </span>
              <small
                className="wb-resource-meta"
                title={[
                  asset.category || '未分类',
                  sourceLabel(asset),
                  asset.summary || asset.description || asset.slug,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              >
                {[
                  asset.category || '未分类',
                  sourceLabel(asset),
                  asset.summary || (asset.slug !== asset.name ? asset.slug : ''),
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </small>
            </span>
          </label>
        </div>
        <div className="wb-resource-side" role="cell">
          {scopeSummary && (
            <span className="wb-resource-scope" title={scopeSummary}>
              {scopeSummary}
            </span>
          )}
          {pending && checked !== wasChecked ? (
            <span className={'wb-status-badge ' + (checked ? 'create' : 'remove')}>
              <i className={'wb-dot ' + (checked ? 'blue' : 'red')} aria-hidden="true" />
              {checked ? '待保存 · 新增' : '待保存 · 移除'}
            </span>
          ) : (
            linkRow && (
              <button
                type="button"
                className={'wb-status-badge ' + linkRow.action + ' is-clickable'}
                title={
                  [actionLabels[linkRow.action], linkRow.destination, linkRow.reason]
                    .filter(Boolean)
                    .join(' · ')
                }
                onClick={() => setLinkModal({ open: true })}
              >
                <i className={'wb-dot ' + linkDotTone(linkRow.action)} aria-hidden="true" />
                {actionLabels[linkRow.action]}
              </button>
            )
          )}
        </div>
      </div>
    )
  }

  return (
    <section
      className={
        'wb-assignment-shell ' + (global ? 'wb-global-allocation' : 'wb-project-detail')
      }
    >
      {/* Row 1: Crisp 1-Row Workbench Topbar */}
      <header className="wb-topbar">
        <div className="wb-topbar-main">
          {!global && (
            <button
              type="button"
              className="compact wb-back-btn"
              disabled={busy}
              onClick={handleBack}
            >
              <ArrowLeft />
              返回项目
            </button>
          )}
          <h1>{global ? '全局分配' : project.name}</h1>
          <span className="wb-topbar-stat">
            共启用 {totalUniqueInProject} 项资源
            {global
              ? usedToolCount > 0
                ? ` · ${usedToolCount} 个工具`
                : ''
              : usedDirGroupCount > 0
                ? ` · ${usedDirGroupCount} 个生效目录`
                : ''}
          </span>
          {!global && (
            <>
              <span className="wb-divider" aria-hidden="true" />
              {project.path ? (
                <div className="wb-topbar-path">
                  <CopyPath text={project.path} directory={project.path} />
                </div>
              ) : edit ? (
                <button
                  type="button"
                  className="wb-bind-trigger"
                  disabled={busy}
                  onClick={edit}
                >
                  <Link2Off />
                  未绑定目录 · 点击绑定
                </button>
              ) : (
                <span className="wb-faint-dash">未绑定目录</span>
              )}
            </>
          )}
        </div>

        <div className="wb-topbar-actions">
          <button
            type="button"
            className="compact"
            disabled={busy}
            onClick={() => setAssetOrderOpen(true)}
            title="调整全局资源与分组排序（资源库与分配工作台同步生效）"
          >
            <ArrowUpDown />
            资源排序
          </button>
          {edit && (
            <button type="button" className="compact" onClick={edit} disabled={busy}>
              <Pencil />
              {project.path ? '编辑项目' : '绑定目录'}
            </button>
          )}

          <button
            type="button"
            className={
              'compact wb-link-btn' +
              (conflictLinkCount > 0
                ? ' is-conflict'
                : pendingLinkCount > 0
                  ? ' is-pending'
                  : '')
            }
            disabled={busy}
            onClick={() => setLinkModal({ open: true })}
            title="查看本机软链接路径、冲突或接管详情"
          >
            <i
              className={
                'wb-dot ' +
                (conflictLinkCount > 0
                  ? 'red'
                  : pendingLinkCount > 0
                    ? 'blue'
                    : keptLinkCount > 0
                      ? 'green'
                      : 'muted')
              }
              aria-hidden="true"
            />
            {conflictLinkCount > 0
              ? `${conflictLinkCount} 项冲突`
              : pendingLinkCount > 0
                ? `${pendingLinkCount} 项待同步`
                : keptLinkCount > 0
                  ? `已同步 ${keptLinkCount}`
                  : '链接状态'}
          </button>

          {!pending && pendingLinkCount > 0 && (
            <button
              type="button"
              className="compact wb-sync-btn"
              disabled={busy}
              onClick={quickSyncCurrentScope}
            >
              {busy ? <LoaderCircle className="spin" /> : <RefreshCw />}
              {hasAdoptInScope
                ? `确认并同步 (${pendingLinkCount})`
                : `同步链接 (${pendingLinkCount})`}
            </button>
          )}

          {pending && (
            <div className="wb-draft-controls" role="status">
              <span className="wb-dirty-summary">
                {global
                  ? `${pendingToolCount} 个工具待保存`
                  : `${pendingDirCount} 个生效目录待保存`}
              </span>
              <button
                type="button"
                className="compact"
                disabled={busy}
                onClick={() => setPending(undefined)}
              >
                放弃
              </button>
              <button
                type="button"
                className="primary compact"
                disabled={busy}
                onClick={handleSaveAndSync}
              >
                {busy ? <LoaderCircle className="spin" /> : <Save />}
                {!global && !project.path ? '保存分配' : '保存并同步'}
              </button>
            </div>
          )}
        </div>
      </header>

      {/* Row 2: Zero-Shift Flat Tool Bar (Global) OR Shared Project Directory Tabs (Project) */}
      <div className="wb-tool-strip">
        <div className="wb-tool-strip-main">
          <div className="wb-tool-strip-left">
            <span className="wb-strip-label">{global ? '工具' : '生效目录'}</span>
            {global ? (
              <FlatToolBar
                value={activeTool}
                change={changeTool}
                available={toolOrder}
                hiddenCount={hiddenCount}
                disabled={busy}
                dirtyTools={changedToolsSet}
                countOf={(tool) => assignedIds(value, tool).length}
                ariaLabel="全局分配工具"
                onOpenOrderModal={() => setToolOrderOpen(true)}
                onReorderTools={(nextVisible) => {
                  const hidden = allOrderedTools.filter((t) => !nextVisible.includes(t))
                  const merged = [...nextVisible, ...hidden]
                  void run(async () => {
                    await hub('order_save', { tools: merged })
                    await refresh()
                    notify('已更新全局工具顺序')
                  })
                }}
              />
            ) : (
              <div className="row-wrap" style={{ alignItems: 'center' }}>
                <ProjectDirBar
                  groups={dirGroups}
                  activeKey={currentDirGroup.key}
                  change={(g) => changeTool(g.primaryTool)}
                  disabled={busy}
                  countOf={(g) => groupAssignedIds(value, g.tools).length}
                  isDirtyGroup={(g) => g.tools.some((t) => changedToolsSet.has(t))}
                />
                <button
                  type="button"
                  className="wb-tool-chip wb-tool-sort-trigger"
                  disabled={busy}
                  onClick={() => setToolOrderOpen(true)}
                  title="管理全局工具排序与显示/隐藏"
                >
                  <ArrowUpDown size={12.5} />
                  <span>{hiddenCount > 0 ? `工具管理 (已藏 ${hiddenCount})` : '工具排序 / 隐藏'}</span>
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Row 2b: Fixed Single-Line (28px) Directory & Group Auto-Inclusion Readout */}
        <div className="wb-dir-compat-bar">
          {global ? (
            resolvedToolDir ? (
              <span
                className="wb-dir-compat-text"
                title={
                  resolvedSubagentGlobalDir
                    ? `Skill: ${resolvedToolDir} · Subagent: ${resolvedSubagentGlobalDir}`
                    : resolvedToolDir
                }
              >
                <span>当前工具链接目录</span>
                <code dir="ltr">
                  {resolvedToolDir}
                  {resolvedSubagentGlobalDir ? ' · agents' : ''}
                </code>
              </span>
            ) : (
              <span className="wb-dir-compat-text">
                <span>当前工具链接目录</span>
                <button
                  type="button"
                  className="link"
                  disabled={busy}
                  onClick={() => go('settings')}
                >
                  待配置 {toolNames[activeTool]} 路径
                </button>
              </span>
            )
          ) : currentDirGroup.dir ? (
            <span
              className="wb-dir-compat-text"
              title={`目标路径：${resolvedProjectFullDir} · 兼容工具：${currentDirGroup.fullToolsList}`}
            >
              <span>软连接写入</span>
              <code dir="ltr">{currentDirGroup.dir}</code>
              <span>
                {currentDirGroup.isShared
                  ? `— 对 ${currentDirGroup.compatSummary}同时生效` +
                    (currentDirGroup.tools.includes('codex')
                      ? '（Codex Subagent → .codex/agents）'
                      : '')
                  : `— 对 ${toolNames[currentDirGroup.primary]} 独立生效`}
              </span>
            </span>
          ) : (
            <span className="wb-dir-compat-text">
              <span>尚未配置 {toolNames[currentDirGroup.primary]} 的项目相对目录</span>
              <button
                type="button"
                className="link"
                disabled={busy}
                onClick={() => go('settings')}
              >
                前往本机设置
              </button>
            </span>
          )}

          <div className="wb-dir-compat-right">
            {!global && hasUnsyncedPeersInDir && (
              <button
                type="button"
                className="link wb-align-peers-btn"
                disabled={busy}
                title={`将当前目录下的 Skill 清单同步写入全部 ${currentDirGroup.tools.length} 款同目录工具配置，方便在资源库按任一工具（如 Antigravity）筛选`}
                onClick={alignSharedDirPeers}
              >
                同步清单至全部 {currentDirGroup.tools.length} 款同目录工具
              </button>
            )}
            {subscribedGroupKeys.length > 0 ? (
              <div className="wb-subscribed-inline" role="status">
                <span className="wb-subscribed-title">
                  <Sparkles />
                  自动纳入 {subscribedGroupKeys.length} 组
                </span>
                {subscribedGroupKeys.map((gKey) => {
                  const info = describeGroupKey(gKey, data.assets)
                  return (
                    <button
                      key={gKey}
                      type="button"
                      className="wb-subscribed-chip"
                      disabled={busy}
                      title={`点击关闭「${info.title}」的自动纳入分组（新增成员自动同步）`}
                      onClick={() => toggleAutoInclude(gKey)}
                    >
                      <span>{info.title}</span>
                      <X />
                    </button>
                  )
                })}
              </div>
            ) : (
              <span className="wb-subscribed-quiet">未开启分组自动纳入</span>
            )}
          </div>
        </div>
      </div>

      {/* Inline error / missing asset warnings (only when non-empty) */}
      {(error || missing.length > 0) && (
        <div className="wb-inline-alerts">
          <Alert>{error}</Alert>
          {missing.length > 0 && (
            <Alert>
              清单引用了不存在的资源：{missing.join('、')}{' '}
              <button
                type="button"
                className="link"
                disabled={busy}
                onClick={() => {
                  const nextDirect = tools.reduce(
                    (current, tool) => ({
                      ...current,
                      [tool]: assignedIds(current, tool).filter((id) => !missing.includes(id)),
                    }),
                    draft.direct,
                  )
                  applyDraft({ ...draft, direct: nextDirect })
                }}
              >
                清理失效引用
              </button>
            </Alert>
          )}
        </div>
      )}

      {/* Row 3: 1-Row Filter & Grouping Toolbar */}
      {!!data.assets.length && (
        <div className="wb-filter-bar">
          <div className="segments wb-scope-tabs" role="group" aria-label="查看范围">
            <button
              type="button"
              aria-pressed={viewMode === 'active'}
              onClick={() => setViewMode('active')}
            >
              {global ? '当前工具已选' : '本项目已用'}
              <span>{assignedCompatibleCount}</span>
            </button>
            <button
              type="button"
              aria-pressed={viewMode === 'all'}
              onClick={() => setViewMode('all')}
            >
              全部资源
              <span>{allCompatible.length}</span>
            </button>
            <button
              type="button"
              aria-pressed={viewMode === 'unassigned'}
              onClick={() => setViewMode('unassigned')}
            >
              未分配
              <span>{unassignedCompatibleCount}</span>
            </button>
          </div>

          <div className="wb-filter-inputs">
            <SearchBox
              value={search}
              placeholder="搜索名称、分类、分组或标签…"
              set={setSearch}
            />
            {(workspaceHasRepos || upstream) && (
              <UpstreamFilter value={upstream} options={repos} onChange={setUpstream} />
            )}
            <Select value={area} onChange={setArea} label="按分类筛选">
              <option value="">全部分类</option>
              {categories(candidates).map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </Select>
            <Select
              value={supportsSubagentInScope ? kindFilter : 'skill'}
              disabled={!supportsSubagentInScope}
              onChange={(v) => changeFilter(activeTool, v as '' | 'skill' | 'subagent')}
              label="筛选资源类型"
            >
              {supportsSubagentInScope ? (
                <>
                  <option value="">全部类型</option>
                  <option value="skill">仅 Skill</option>
                  <option value="subagent">仅 Subagent</option>
                </>
              ) : (
                <option value="skill">仅支持 Skill</option>
              )}
            </Select>
            {(search || area || upstream || kindFilter) && (
              <button
                type="button"
                className="link wb-clear-filters"
                onClick={() => {
                  setSearch('')
                  setArea('')
                  setUpstream('')
                  setKindFilter('')
                }}
              >
                清除筛选
              </button>
            )}
          </div>

          <div className="wb-group-helpers">
            <Select
              value={groupBy}
              label="分组方式"
              onChange={(v) => {
                const next = v as GroupBy
                setGroupBy(next)
                storageSet('lsh-assign-groupby', next)
              }}
            >
              <option value="source">按来源</option>
              <option value="category">按分类</option>
              <option value="none">平铺</option>
            </Select>
            {!isFlat && (
              <>
                <button
                  type="button"
                  className="compact wb-collapse-btn"
                  disabled={!canCollapseUnselected}
                  onClick={() => toggleGroups(unselectedGroups.map((g) => g.key), true)}
                >
                  收起未选
                </button>
                <button
                  type="button"
                  className="compact wb-collapse-btn"
                  disabled={grouped.length === 0}
                  onClick={() =>
                    toggleGroups(
                      grouped.map((group) => group.key),
                      !allCollapsed,
                    )
                  }
                >
                  {allCollapsed ? <ChevronsUpDown /> : <ChevronsDownUp />}
                  {allCollapsed ? '展开全部分组' : '收起全部分组'}
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {/* Inner-Scrolling Resource List */}
      {!data.assets.length ? (
        <div className="wb-scroll wb-empty-wrap">
          <Empty icon={<Link2 />} title="还没有可分配的资源" description="先在资源库导入或创建一个资源。">
            <button type="button" onClick={() => go('library')}>
              前往资源库
              <ArrowRight />
            </button>
          </Empty>
        </div>
      ) : (
        <div className="wb-scroll">
          <div
            className="wb-resource-table"
            role="table"
            aria-label={contextLabel + ' · 资源分配'}
          >
            <div className={'wb-list-head' + (isFlat ? ' is-sticky' : '')} role="row">
              <div className="wb-list-head-left" role="columnheader">
                <Choice
                  label="全选当前结果"
                  accessibleLabel={contextLabel + ' · 全选当前结果'}
                  checked={activeVisible > 0 && activeVisible === visible.length}
                  partial={activeVisible > 0 && activeVisible < visible.length}
                  disabled={!visible.length || busy}
                  onChange={(v) =>
                    select(
                      visible.map((a) => a.id),
                      v,
                    )
                  }
                />
                <span className="wb-list-count">
                  已选 {activeVisible} / {visible.length} 项
                </span>
              </div>
              <div className="wb-list-head-right" role="columnheader">
                <span>
                  {!isFlat && grouped.length > 0
                    ? `${grouped.length} 个分组 · 展开 ${grouped.filter((g) => !collapsed.has(g.key)).length}`
                    : `${contextLabel} 分配与链接状态`}
                </span>
              </div>
            </div>

            {!visible.length ? (
              <div role="row" className="wb-no-results">
                <div role="cell">
                  {viewMode === 'active' && assignedCompatibleCount === 0 ? (
                    <div className="wb-empty-state-inline">
                      <p>{contextLabel} 当前尚未启用任何资源。</p>
                      <button type="button" onClick={() => setViewMode('all')}>
                        浏览全部 {allCompatible.length} 项资源并勾选分配
                      </button>
                    </div>
                  ) : (
                    <div className="wb-empty-state-inline">
                      <p>当前筛选条件下没有匹配的资源。</p>
                      {viewMode !== 'all' && (
                        <button type="button" className="link" onClick={() => setViewMode('all')}>
                          切换到全部资源 ({allCompatible.length})
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            ) : isFlat ? (
              <div className="wb-flat-rows" role="rowgroup" aria-label="平铺资源列表">
                {visible.map(renderResourceRow)}
              </div>
            ) : (
              grouped.map((group) => {
                const ids = group.assets.map((asset) => asset.id)
                const count = ids.filter((id) => activeIds.includes(id)).length
                const closed = collapsed.has(group.key)
                const subscribed = scopeTools.some((t) =>
                  isGroupSubscribed(draft, t, group.key),
                )
                const name = resourceGroupLabel(group)
                const groupId = 'assignment-group-' + encodeURIComponent(group.key)
                return (
                  <div
                    key={group.key}
                    className={
                      'wb-group' +
                      (closed ? ' is-collapsed' : '') +
                      (subscribed ? ' is-subscribed' : '')
                    }
                    role="rowgroup"
                    aria-label={name}
                  >
                    <div className="wb-group-header" role="row">
                      <div className="wb-group-header-inner" role="cell" aria-colspan={2}>
                        <button
                          type="button"
                          className="wb-group-chevron"
                          aria-expanded={!closed}
                          aria-controls={groupId}
                          aria-label={(closed ? '展开分组 ' : '收起分组 ') + name}
                          title="展开/收起分组（按住 Alt/Option 点击仅展开此组）"
                          onClick={(e) =>
                            e.altKey ? soloGroup(group.key) : toggleGroups([group.key], !closed)
                          }
                        >
                          <ChevronRight />
                        </button>
                        <Choice
                          accessibleLabel={
                            contextLabel +
                            ' · 选择分组 ' +
                            name +
                            (filtered ? '（当前筛选）' : '')
                          }
                          checked={ids.length > 0 && count === ids.length}
                          partial={count > 0 && count < ids.length}
                          disabled={busy}
                          onChange={(v) => select(ids, v, group.key)}
                        />
                        <button
                          type="button"
                          className="wb-group-title-btn"
                          aria-expanded={!closed}
                          aria-controls={groupId}
                          aria-describedby={groupId + '-count'}
                          title={group.title + '（点击展开/收起，Alt+点击仅展开此组）'}
                          onClick={(e) =>
                            e.altKey ? soloGroup(group.key) : toggleGroups([group.key], !closed)
                          }
                        >
                          <span className="wb-group-title">{group.title}</span>
                          {group.source && (
                            <small className="wb-group-source">
                              {group.custom ? '自定义' : group.source}
                            </small>
                          )}
                        </button>

                        <div className="wb-group-meta">
                          <span
                            className={'wb-group-count' + (count > 0 ? ' has-active' : '')}
                            id={groupId + '-count'}
                          >
                            已选 {count} / {ids.length} 项
                          </span>
                          <button
                            type="button"
                            className={'auto-include-btn' + (subscribed ? ' active' : '')}
                            aria-pressed={subscribed}
                            disabled={busy}
                            aria-label={'自动纳入分组（新增成员自动同步） · ' + name}
                            title="自动纳入分组（新增成员自动同步）"
                            onClick={() => toggleAutoInclude(group.key)}
                          >
                            <Sparkles />
                            <span>{subscribed ? '已自动纳入' : '自动纳入'}</span>
                          </button>
                          {grouped.length > 1 && (
                            <button
                              type="button"
                              className="icon-btn small wb-group-solo"
                              title={`仅展开「${group.title}」`}
                              aria-label={`仅展开 ${group.title}`}
                              onClick={() => soloGroup(group.key)}
                            >
                              <Focus />
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                    <div
                      className="wb-group-members"
                      id={groupId}
                      role="presentation"
                      hidden={closed}
                    >
                      {!closed && group.assets.map(renderResourceRow)}
                    </div>
                  </div>
                )
              })
            )}
          </div>
        </div>
      )}

      {linkModal.open && (
        <LinkSyncModal
          scopeMode={project.id}
          title={(global ? '全局分配' : project.name) + ' · 链接状态与同步'}
          initialResult={linkModal.result}
          close={() => setLinkModal({ open: false })}
        />
      )}
      {toolOrderOpen && <ToolOrderModal close={() => setToolOrderOpen(false)} />}
      {assetOrderOpen && <AssetOrderModal close={() => setAssetOrderOpen(false)} />}
    </section>
  )
}
