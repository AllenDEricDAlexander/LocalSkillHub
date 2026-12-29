import { useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Focus,
  Folder,
  FolderPlus,
  Globe2,
  Link2,
  Link2Off,
  LoaderCircle,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react'
import {
  actionable,
  actionLabels,
  assignedIds,
  hub,
  kindNames,
  linkedToolNames,
  linkTools,
  normalizeAssignment,
  supportsKind,
  toolNames,
  tools,
  type ActionResult,
  type Asset,
  type Assignment,
  type LinkRow,
  type Project,
  type Tool,
  type Workspace,
} from './api'
import {
  assignments,
  categories,
  describeGroupKey,
  groupResourcesBy,
  matchesUpstream,
  resourceGroupLabel,
  scopeDetails,
  sourceLabel,
  textMatch,
  upstreamOptions,
  type GroupBy,
  type ResourceGroup,
} from './catalog'
import { UpstreamFilter } from './UpstreamFilter'
import {
  FlatToolBar,
  ProjectDirBar,
  groupAssignedIds,
  prioritizeDisplayTools,
  projectDirectoryGroups,
  projectDirGroups,
  type ProjectDirectoryGroup,
  type ProjectDirGroup,
} from './ToolSelect'
import {
  changedDraftTools,
  compatibleForGroupTool,
  initialDraft,
  isAssetViaGroup,
  isGroupSubscribed,
  resolveDraft,
  sameDraft,
  toggleDraftAssets,
  toggleGroupSubscription,
  updateAssignment,
  type AssignmentDraft,
} from './assignmentModel'
import { allToolPaths, globalResourcePath, sharedDirectory } from './toolPaths'
import { storageGet, storageSet, useHub, usePersistedSet } from './state'
import {
  Alert,
  CopyPath,
  DialogButtons,
  Empty,
  Modal,
  PathField,
  ResourceIcon,
  SearchBox,
  Select,
  useTask,
} from './ui'

export { projectDirectoryGroups, projectDirGroups, groupAssignedIds, type ProjectDirectoryGroup }

function saveDraft(project: Project, draft: AssignmentDraft) {
  const base = initialDraft(project)
  return hub('assign', {
    key: project.id,
    ...normalizeAssignment(draft.direct),
    group_assignments: normalizeAssignment(draft.groups),
    previous: normalizeAssignment(base.direct),
    previous_groups: normalizeAssignment(base.groups),
  })
}

function toggleDraftAssetsForTools(
  draft: AssignmentDraft,
  targetTools: readonly Tool[],
  ids: string[],
  selected: boolean,
  assets: Asset[],
  unsubscribeGroupKey?: string,
): AssignmentDraft {
  let working = draft
  const assetMap = new Map(assets.map((a) => [a.id, a]))
  for (const tool of targetTools) {
    const compatibleIds = ids.filter((id) => {
      if (id.startsWith('subagent/')) return tool === 'codex'
      const asset = assetMap.get(id)
      return asset ? compatibleForGroupTool(asset, tool) : true
    })
    if (compatibleIds.length > 0 || (!selected && unsubscribeGroupKey)) {
      working = toggleDraftAssets(
        working,
        tool,
        compatibleIds,
        selected,
        assets,
        unsubscribeGroupKey,
      )
    }
  }
  return working
}

function toggleGroupSubscriptionForTools(
  draft: AssignmentDraft,
  targetTools: readonly Tool[],
  groupKey: string,
  assets: Asset[],
): AssignmentDraft {
  const currentlyOn = targetTools.some((t) => isGroupSubscribed(draft, t, groupKey))
  let working = draft
  for (const tool of targetTools) {
    if (!currentlyOn) {
      working = toggleGroupSubscription(working, tool, groupKey, true, assets)
    } else if (isGroupSubscribed(working, tool, groupKey)) {
      working = toggleGroupSubscription(working, tool, groupKey, false, assets, true)
    }
  }
  return working
}

function Choice({
  label,
  accessibleLabel,
  checked,
  onChange,
  disabled = false,
  partial = false,
}: {
  label?: string
  accessibleLabel?: string
  checked: boolean
  onChange: (selected: boolean) => void
  disabled?: boolean
  partial?: boolean
}) {
  return (
    <label className={'tool-choice' + (disabled ? ' disabled' : '') + (!label ? ' icon-only' : '')}>
      <input
        type="checkbox"
        aria-label={accessibleLabel}
        disabled={disabled}
        checked={checked}
        ref={(el) => {
          if (el) el.indeterminate = partial
        }}
        onChange={(e) => onChange(e.target.checked)}
      />
      {label}
    </label>
  )
}

function scopedPlanRows(plan: LinkRow[], scopeMode: 'global' | 'projects' | string) {
  if (scopeMode === 'global') return plan.filter((row) => row.target_id === 'global')
  if (scopeMode === 'projects') return plan.filter((row) => row.target_id !== 'global')
  return plan.filter((row) => row.target_id === scopeMode)
}

function linkDotTone(action: LinkRow['action']): 'green' | 'blue' | 'gold' | 'red' {
  if (action === 'keep' || action === 'inherited') return 'green'
  if (action === 'create' || action === 'relink') return 'blue'
  if (action === 'adopt' || action === 'unbound') return 'gold'
  return 'red'
}

export function LinkSyncModal({
  scopeMode,
  title,
  initialResult,
  close,
}: {
  scopeMode: 'global' | 'projects' | string
  title: string
  initialResult?: ActionResult
  close: () => void
}) {
  const { data, refresh } = useHub()
  const { busy, error, run } = useTask()
  const allRows = useMemo(() => scopedPlanRows(data.plan, scopeMode), [data.plan, scopeMode])
  const [targetFilter, setTargetFilter] = useState('')
  const [toolFilter, setToolFilter] = useState('')
  const [statusFilter, setStatusFilter] = useState('')
  const [expanded, setExpanded] = useState<string>()
  const [result, setResult] = useState<ActionResult | undefined>(initialResult)
  const [selected, setSelected] = useState<string[]>(() =>
    allRows.filter(actionable).map((row) => row.key),
  )

  useEffect(() => {
    const validKeys = new Set(allRows.filter(actionable).map((row) => row.key))
    setSelected((prev) => {
      const kept = prev.filter((k) => validKeys.has(k))
      return kept.length ? kept : [...validKeys]
    })
  }, [data.revision, scopeMode])

  const targetOptions = useMemo(() => {
    const map = new Map<string, { name: string; count: number }>()
    for (const row of allRows) {
      const cur = map.get(row.target_id) ?? { name: row.target_name || row.target_id, count: 0 }
      cur.count += 1
      map.set(row.target_id, cur)
    }
    return [...map.entries()]
  }, [allRows])

  const activeTools = useMemo(() => {
    return tools
      .map((t) => ({
        tool: t,
        name: toolNames[t],
        count: allRows.filter((r) => linkTools(r).includes(t)).length,
      }))
      .filter((item) => item.count > 0)
  }, [allRows])

  const statusOptions = useMemo(() => {
    const counts = new Map<string, number>()
    for (const row of allRows) counts.set(row.action, (counts.get(row.action) || 0) + 1)
    return [...counts.entries()]
  }, [allRows])

  const visible = allRows.filter(
    (row) =>
      (!targetFilter || row.target_id === targetFilter) &&
      (!toolFilter || linkTools(row).includes(toolFilter as Tool)) &&
      (!statusFilter ||
        (statusFilter === '-actionable' ? actionable(row) : row.action === statusFilter)),
  )
  const eligible = visible.filter(actionable)
  const chosen = eligible.filter((row) => selected.includes(row.key))
  const adopting = chosen.some((row) => row.action === 'adopt')
  const removing = chosen.some((row) => row.action === 'remove')

  function handleClose() {
    if (busy) return
    close()
  }

  return (
    <Modal wide title={title} close={handleClose} locked={busy}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          if (!chosen.length || busy) return
          void run(async () => {
            const response = await hub<ActionResult>('apply', {
              revision: data.revision,
              keys: chosen.map((r) => r.key),
            })
            if (response.errors.length) {
              setResult(response)
              await refresh()
              return
            }
            await refresh(`已同步 ${response.applied} 项本机链接`)
            close()
          })
        }}
      >
        <div className="modal-body link-sync-modal">
          {result && (
            <Alert>
              已完成 {result.applied} 项，失败 {result.failed} 项：{'\n'}
              {result.errors.join('\n')}
            </Alert>
          )}
          {adopting && (
            <div className="link-sync-notice gold">
              <AlertTriangle size={15} />
              <span>
                接管原件会先将目标路径现有文件备份至 <code>.local/backups/</code>，再创建指向资源库的软链接。
              </span>
            </div>
          )}
          {removing && (
            <div className="link-sync-notice">
              <span>移除操作仅清理受管软链接，资源库内的原文件完整保留。</span>
            </div>
          )}

          {allRows.length > 0 && (
            <div className="link-sync-toolbar">
              {scopeMode === 'projects' && targetOptions.length > 1 && (
                <Select label="按项目筛选" value={targetFilter} onChange={setTargetFilter}>
                  <option value="">全部项目 ({allRows.length})</option>
                  {targetOptions.map(([id, info]) => (
                    <option key={id} value={id}>
                      {info.name} ({info.count})
                    </option>
                  ))}
                </Select>
              )}
              {activeTools.length > 1 && (
                <Select label="按工具筛选" value={toolFilter} onChange={setToolFilter}>
                  <option value="">全部工具</option>
                  {activeTools.map((item) => (
                    <option key={item.tool} value={item.tool}>
                      {item.name} ({item.count})
                    </option>
                  ))}
                </Select>
              )}
              <Select label="按链接状态筛选" value={statusFilter} onChange={setStatusFilter}>
                <option value="">全部状态 ({allRows.length})</option>
                {allRows.some(actionable) && (
                  <option value="-actionable">
                    待同步项 ({allRows.filter(actionable).length})
                  </option>
                )}
                {statusOptions.map(([act, cnt]) => (
                  <option key={act} value={act}>
                    {actionLabels[act as LinkRow['action']] || act} ({cnt})
                  </option>
                ))}
              </Select>
              {eligible.length > 0 && (
                <label className="link-sync-select-all">
                  <input
                    type="checkbox"
                    disabled={busy}
                    checked={chosen.length === eligible.length}
                    ref={(el) => {
                      if (el) el.indeterminate = chosen.length > 0 && chosen.length < eligible.length
                    }}
                    onChange={(e) => {
                      const keys = new Set(eligible.map((r) => r.key))
                      const outside = selected.filter((k) => !keys.has(k))
                      setSelected(e.target.checked ? [...outside, ...keys] : outside)
                    }}
                  />
                  全选可同步 ({chosen.length}/{eligible.length})
                </label>
              )}
            </div>
          )}

          {!visible.length ? (
            <Empty
              icon={<Link2 />}
              title={allRows.length ? '当前筛选下没有链接记录' : '暂无链接项'}
              description={
                allRows.length
                  ? '切换状态或工具筛选查看其他链接。'
                  : '分配资源并绑定目录后，这里会展示本机软链接路径与同步状态。'
              }
            />
          ) : (
            <div className="link-sync-list">
              {visible.map((r) => {
                const canAct = actionable(r)
                const isOpen = expanded === r.key || (canAct && !!r.destination)
                return (
                  <div key={r.key} className={'link-sync-row' + (canAct ? ' actionable' : '')}>
                    <div className="link-sync-row-main">
                      {canAct ? (
                        <input
                          type="checkbox"
                          disabled={busy}
                          aria-label={'选择 ' + r.name + ' ' + r.target_name + ' ' + linkedToolNames(r)}
                          checked={selected.includes(r.key)}
                          onChange={(e) =>
                            setSelected(
                              e.target.checked
                                ? [...selected, r.key]
                                : selected.filter((k) => k !== r.key),
                            )
                          }
                        />
                      ) : (
                        <span className="link-sync-spacer" />
                      )}
                      <div className="link-sync-title">
                        <strong>{r.name}</strong>
                        <small>
                          {r.asset_id}
                          {scopeMode === 'projects' ? ` · ${r.target_name}` : ''}
                          {' · '}
                          {linkedToolNames(r)}
                        </small>
                      </div>
                      <div className="link-sync-status">
                        <span className={'wb-status-badge ' + r.action}>
                          <i className={'wb-dot ' + linkDotTone(r.action)} aria-hidden="true" />
                          {actionLabels[r.action]}
                        </span>
                        {r.reason && <small>{r.reason}</small>}
                      </div>
                      {(r.destination || r.source) && (
                        <button
                          type="button"
                          className="icon-btn small"
                          title="展开查看路径"
                          aria-label={'查看路径 ' + r.asset_id}
                          aria-expanded={expanded === r.key}
                          onClick={() => setExpanded(expanded === r.key ? undefined : r.key)}
                        >
                          <ChevronDown />
                        </button>
                      )}
                    </div>
                    {isOpen && (r.destination || (expanded === r.key && r.source)) && (
                      <div className="link-sync-paths">
                        {r.destination && (
                          <div>
                            <span>目标路径</span>
                            <CopyPath text={r.destination} />
                          </div>
                        )}
                        {expanded === r.key && r.source && (
                          <div>
                            <span>库内源路径</span>
                            <CopyPath text={r.source} />
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
          <Alert>{error}</Alert>
        </div>
        <footer className="actions">
          <button type="button" disabled={busy} onClick={handleClose}>
            关闭
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void run(() => refresh('已重新检查本机链接状态'))}
          >
            <RefreshCw className={busy ? 'spin' : ''} />
            重新检查
          </button>
          {eligible.length > 0 && (
            <button
              type="submit"
              className={adopting || removing ? 'danger' : 'primary'}
              disabled={busy || !chosen.length}
            >
              {busy && <LoaderCircle className="spin" />}
              同步所选链接 ({chosen.length})
            </button>
          )}
        </footer>
      </form>
    </Modal>
  )
}

export function AssignPicker({
  ids,
  group,
  close,
}: {
  ids: string[]
  group?: ResourceGroup
  close: () => void
}) {
  const { data, refresh, setChecked } = useHub()
  const { busy, run, error } = useTask()
  const [targets, setTargets] = useState(data.targets)
  const [activeTool, setActiveTool] = useState<Tool>('codex')
  const [draft, setDraft] = useState<Record<string, AssignmentDraft>>(() =>
    Object.fromEntries(targets.map((t) => [t.id, initialDraft(t)])),
  )
  const [pendingSync, setPendingSync] = useState<{ revision: string; rows: LinkRow[] }>()

  const resolvedByTarget = useMemo(
    () =>
      Object.fromEntries(
        targets.map((t) => [t.id, resolveDraft(draft[t.id], data.assets)]),
      ) as Record<string, Assignment>,
    [targets, draft, data.assets],
  )

  const projectDirsMap = useMemo(() => allToolPaths(data.project_dirs), [data.project_dirs])
  const sharedProjSiblings = useMemo(
    () => sharedDirectory(projectDirsMap, activeTool, data.platform),
    [projectDirsMap, activeTool, data.platform],
  )
  const activeProjectDir = (projectDirsMap[activeTool] ?? '').trim().replace(/[/\\]+$/, '')
  const projectPeerTools = useMemo<Tool[]>(
    () => (activeProjectDir ? [activeTool, ...sharedProjSiblings] : [activeTool]),
    [activeProjectDir, activeTool, sharedProjSiblings],
  )
  const sharedDirHint = useMemo(() => {
    if (!activeProjectDir || sharedProjSiblings.length === 0) return ''
    const ordered = prioritizeDisplayTools(projectPeerTools)
    const sample = ordered
      .slice(0, 2)
      .map((t) => toolNames[t])
      .join('、')
    return `项目内共用 ${activeProjectDir}（含 ${sample}${ordered.length > 2 ? ` 等 ${ordered.length} 款` : ''}）`
  }, [activeProjectDir, sharedProjSiblings, projectPeerTools])

  const selectedAssets = data.assets.filter((a) => ids.includes(a.id))
  const assigned = assignments(selectedAssets, data.targets)
  const identity = (
    <div className="assignment-identities">
      {selectedAssets.map((a) => (
        <div key={a.id} className="picker-identity">
          <ResourceIcon kind={a.kind} category={a.category} />
          <div>
            <div className="row-wrap">
              <strong>{a.name}</strong>
              <small>
                {sourceLabel(a)} · {a.id}
              </small>
            </div>
            <small>作用域 · {scopeDetails(a, assigned.get(a.id) || []).join('、')}</small>
            {a.upstream && (
              <small>
                {a.upstream.repo} · {a.upstream.channel}
                {a.upstream.revision && ' · ' + a.upstream.revision.slice(0, 9)}
              </small>
            )}
          </div>
        </div>
      ))}
    </div>
  )
  const changed = targets.filter((t) => !sameDraft(t, draft[t.id]))
  const compatible = (tool: Tool) => (tool === 'codex' ? ids : ids.filter((id) => id.startsWith('skill/')))
  const allowed = compatible(activeTool)
  const availableTools = useMemo(
    () => tools.filter((tool) => compatible(tool).length > 0),
    [ids],
  )
  const installName = (a: Asset) => a.kind + '/' + a.name.toLowerCase()
  const compatibleAssets = selectedAssets.filter((a) => allowed.includes(a.id))
  const names = new Set(compatibleAssets.map(installName))
  const severalVersions = names.size < compatibleAssets.length
  const others = data.assets.filter((a) => !ids.includes(a.id) && names.has(installName(a)))
  const existing = targets.map((t) => {
    const targetAssigned =
      t.id === 'global'
        ? assignedIds(resolvedByTarget[t.id], activeTool)
        : groupAssignedIds(resolvedByTarget[t.id], projectPeerTools)
    return others.filter((a) => targetAssigned.includes(a.id))
  })
  const changedToolsSet = useMemo(
    () => new Set(changed.flatMap((target) => changedDraftTools(target, draft[target.id]))),
    [changed, draft],
  )

  if (pendingSync) {
    const actionableRows = pendingSync.rows.filter(actionable)
    const conflictRows = pendingSync.rows.filter((r) => r.action === 'conflict')
    return (
      <Modal wide title="确认接管并同步链接" close={close} locked={busy}>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void run(async () => {
              if (actionableRows.length) {
                const res = await hub<ActionResult>('apply', {
                  revision: pendingSync.revision,
                  keys: actionableRows.map((r) => r.key),
                })
                if (res.errors.length) throw new Error(res.errors.join('\n'))
                await refresh(`已保存分配并同步 ${res.applied} 项本机链接`)
              }
              close()
            })
          }}
        >
          <div className="modal-body">
            <p>分配清单已保存。以下位置包含需要接管的原件或路径提示：</p>
            {actionableRows.some((r) => r.action === 'adopt') && (
              <Alert>接管会把目标路径已有原件完整备份至 .local/backups/ 后创建软链接。</Alert>
            )}
            <div className="confirm-list">
              {pendingSync.rows.map((r) => (
                <div key={r.key}>
                  <strong>
                    {actionLabels[r.action]} · {r.name}（{r.target_name}）
                  </strong>
                  <small>
                    {linkedToolNames(r)} · {r.reason}
                  </small>
                  {r.destination && <code>{r.destination}</code>}
                </div>
              ))}
            </div>
            {conflictRows.length > 0 && !actionableRows.length && (
              <small>冲突项已保留原状，请到全局分配或项目管理中检查冲突路径。</small>
            )}
            <Alert>{error}</Alert>
          </div>
          {actionableRows.length > 0 ? (
            <DialogButtons
              busy={busy}
              close={close}
              action={`确认同步 (${actionableRows.length})`}
              danger={actionableRows.some((r) => r.action === 'adopt')}
            />
          ) : (
            <footer className="actions">
              <button type="button" className="primary" onClick={close}>
                我知道了
              </button>
            </footer>
          )}
        </form>
      </Modal>
    )
  }

  return (
    <Modal wide title={group ? `分配资源组 · ${group.title}` : '分配资源'} close={close} locked={busy}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void run(async () => {
            const changedIds = new Set(changed.map((t) => t.id))
            let latest: Workspace | undefined
            try {
              for (const t of changed) {
                const nextDraft = draft[t.id]
                await saveDraft(t, nextDraft)
                setTargets((previous) =>
                  previous.map((target) =>
                    target.id === t.id
                      ? {
                          ...target,
                          assignments: resolveDraft(nextDraft, data.assets),
                          direct_assignments: nextDraft.direct,
                          group_assignments: nextDraft.groups,
                        }
                      : target,
                  ),
                )
              }
            } finally {
              latest = await refresh()
            }
            setChecked((previous) => new Set([...previous].filter((id) => !ids.includes(id))))
            if (latest) {
              const affected = latest.plan.filter(
                (r) =>
                  changedIds.has(r.target_id) &&
                  (ids.includes(r.asset_id) || actionable(r)) &&
                  (actionable(r) || r.action === 'conflict'),
              )
              const eligible = affected.filter(actionable)
              const hasAdopt = eligible.some((r) => r.action === 'adopt')
              const hasConflict = affected.some((r) => r.action === 'conflict')
              if (eligible.length > 0 && !hasAdopt) {
                const res = await hub<ActionResult>('apply', {
                  revision: latest.revision,
                  keys: eligible.map((r) => r.key),
                })
                if (!res.errors.length && !hasConflict) {
                  await refresh(`已保存分配并同步 ${res.applied} 项本机链接`)
                  close()
                  return
                }
                latest = await refresh()
              }
              if ((hasAdopt || hasConflict) && latest) {
                const nextAffected = latest.plan.filter(
                  (r) => changedIds.has(r.target_id) && (actionable(r) || r.action === 'conflict'),
                )
                if (nextAffected.length) {
                  setPendingSync({ revision: latest.revision, rows: nextAffected })
                  return
                }
              }
            }
            await refresh('分配清单已保存')
            close()
          })
        }}
      >
        <div className="modal-body assignment-picker">
          {selectedAssets.length === 1 ? (
            identity
          ) : (
            <details>
              <summary>已选 {ids.length} 项资源，查看来源与作用域</summary>
              {identity}
            </details>
          )}
          <div className="tool-switch">
            <FlatToolBar
              value={activeTool}
              change={setActiveTool}
              available={availableTools}
              disabled={busy}
              dirtyTools={changedToolsSet}
              ariaLabel="选择分配工具"
              countOf={(tool) => {
                const toolDir = (projectDirsMap[tool] ?? '').trim().replace(/[/\\]+$/, '')
                const peers: Tool[] = toolDir
                  ? [tool, ...sharedDirectory(projectDirsMap, tool, data.platform)]
                  : [tool]
                return targets.reduce((sum, target) => {
                  const targetAssigned =
                    target.id === 'global'
                      ? assignedIds(resolvedByTarget[target.id], tool)
                      : groupAssignedIds(resolvedByTarget[target.id], peers)
                  return sum + compatible(tool).filter((id) => targetAssigned.includes(id)).length
                }, 0)
              }}
            />
            {changed.length > 0 && (
              <small role="status">
                待保存 · {changed.length} 个作用域
              </small>
            )}
          </div>
          {(severalVersions || existing.some((items) => items.length)) && (
            <div className="version-note" role="status">
              {severalVersions ? '已选资源中有同名资源。' : '保存会保留已有的同名资源。'}
              同名资源指向同一路径时会产生链接冲突。
            </div>
          )}
          <div className="table-panel picker-targets" tabIndex={0} role="region" aria-label="分配作用域">
            <div className="assign-row head">
              <span>作用域 · 共 {targets.length} 个</span>
              <span>
                {toolNames[activeTool]} · {allowed.length} 项可分配
              </span>
            </div>
            {targets.map((t, index) => {
              const targetTools: readonly Tool[] =
                t.id === 'global' ? [activeTool] : projectPeerTools
              const effectiveAssigned =
                t.id === 'global'
                  ? assignedIds(resolvedByTarget[t.id], activeTool)
                  : groupAssignedIds(resolvedByTarget[t.id], targetTools)
              const count = allowed.filter((id) => effectiveAssigned.includes(id)).length
              const subscribed = group
                ? targetTools.some((tool) => isGroupSubscribed(draft[t.id], tool, group.key))
                : false
              return (
                <div className="assign-row" key={t.id}>
                  <div className="identity">
                    {t.id === 'global' ? <Globe2 /> : <Folder />}
                    <div className="row-wrap">
                      <strong>{t.name}</strong>
                      {t.id !== 'global' && !t.path && <small>待绑定</small>}
                      {!(t.id === 'global' ? data.homes[activeTool] : data.project_dirs?.[activeTool]) && (
                        <small>待配置工具路径</small>
                      )}
                      {t.id !== 'global' && sharedDirHint && allowed.some((id) => id.startsWith('skill/')) && (
                        <small className="picker-shared-dir-note">{sharedDirHint}</small>
                      )}
                      {existing[index].length > 0 && (
                        <small className="assigned-version">
                          已有同名资源 ·{' '}
                          {existing[index]
                            .map((a) => (a.upstream ? a.upstream.channel + ' (' + a.slug + ')' : a.slug))
                            .join('、')}
                        </small>
                      )}
                    </div>
                  </div>
                  <div className="picker-target-actions">
                    {group && (
                      <button
                        type="button"
                        className={'auto-include-btn' + (subscribed ? ' active' : '')}
                        aria-pressed={subscribed}
                        disabled={!allowed.length || busy}
                        aria-label={'自动纳入分组（新增成员自动同步） · ' + t.name}
                        title="自动纳入分组（新增成员自动同步）"
                        onClick={() =>
                          setDraft((previous) => ({
                            ...previous,
                            [t.id]: toggleGroupSubscriptionForTools(
                              previous[t.id],
                              targetTools,
                              group.key,
                              data.assets,
                            ),
                          }))
                        }
                      >
                        <Sparkles />
                        {subscribed ? '已自动纳入' : '自动纳入'}
                      </button>
                    )}
                    <Choice
                      label={count + ' / ' + allowed.length + ' 项'}
                      accessibleLabel={toolNames[activeTool] + ' · 分配至' + t.name}
                      disabled={!allowed.length || busy}
                      checked={count > 0 && count === allowed.length}
                      partial={count > 0 && count < allowed.length}
                      onChange={(v) =>
                        setDraft((previous) => ({
                          ...previous,
                          [t.id]: toggleDraftAssetsForTools(
                            previous[t.id],
                            targetTools,
                            allowed,
                            v,
                            data.assets,
                            group?.key,
                          ),
                        }))
                      }
                    />
                  </div>
                </div>
              )
            })}
          </div>
          {ids.some((id) => id.startsWith('subagent/')) && (
            <small>Subagent TOML 仅支持 Codex，其他工具仅分配所选 Skill。</small>
          )}
          <Alert>{error}</Alert>
        </div>
        <DialogButtons busy={busy} close={close} action="保存并同步" disabled={!changed.length} />
      </form>
    </Modal>
  )
}

function ProjectForm({
  existing,
  initialConfirm = false,
  navigateOnSave = true,
  close,
}: {
  existing?: Project
  initialConfirm?: boolean
  navigateOnSave?: boolean
  close: () => void
}) {
  const { refresh, go, data, target } = useHub()
  const [id, setId] = useState(existing?.id || '')
  const [name, setName] = useState(existing?.name || '')
  const [path, setPath] = useState(existing?.path || '')
  const [confirm, setConfirm] = useState(initialConfirm)
  const { run, busy, error } = useTask()
  return (
    <Modal title={confirm ? '移除项目' : existing ? '编辑项目' : '新建项目'} close={close} locked={busy}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void run(async () => {
            if (confirm) {
              await hub('project_remove', { key: id })
              await refresh('已移除项目配置')
              close()
              if (target === id) go('projects')
            } else {
              await hub(existing ? 'project_edit' : 'project_create', {
                id,
                name: name.trim() || id,
                path: path.trim() || null,
              })
              await refresh('项目配置已保存')
              close()
              if (!existing || navigateOnSave) go('projects', id)
            }
          })
        }}
      >
        <div className="modal-body">
          {confirm ? (
            <p>
              移除「{existing?.name}」的分配配置与本机目录绑定（原项目目录内文件不受影响）。若仍有受管软链接，请先取消分配并同步清理。
            </p>
          ) : (
            <>
              <div className="fields">
                <label>
                  项目 ID
                  <input
                    required
                    maxLength={64}
                    pattern="[a-zA-Z0-9][a-zA-Z0-9._\-]*"
                    disabled={!!existing}
                    value={id}
                    autoFocus={!existing}
                    onChange={(e) => setId(e.target.value)}
                    placeholder="例如 my-project"
                  />
                </label>
                <label>
                  显示名称
                  <input
                    value={name}
                    maxLength={128}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="默认使用项目 ID"
                  />
                </label>
              </div>
              <PathField
                label="本机项目目录"
                value={path}
                onChange={setPath}
                disabled={busy}
                placeholder={
                  data.platform === 'Windows' ? 'C:\\Projects\\my-project' : '~/Projects/my-project'
                }
                hint="路径仅保存在本机。绑定目录后，保存分配即可自动创建或清理工具软链接。"
              />
              {existing && (
                <button className="danger-text link" type="button" onClick={() => setConfirm(true)}>
                  <Trash2 />
                  移除项目
                </button>
              )}
            </>
          )}
          <Alert>{error}</Alert>
        </div>
        <DialogButtons
          close={close}
          busy={busy}
          danger={confirm}
          action={confirm ? '确认移除' : existing ? '保存修改' : '新建项目'}
        />
      </form>
    </Modal>
  )
}

export function Projects() {
  const { data, go, target, refresh } = useHub()
  const { busy, error, run } = useTask()
  const projects = data.targets.slice(1)
  const active = projects.find((t) => t.id === target)
  const [dialog, setDialog] = useState<{
    mode: 'create' | 'edit' | 'delete'
    project?: Project
    stayInList?: boolean
  }>()
  const [linkModal, setLinkModal] = useState<{
    open: boolean
    scope: string
    title: string
    result?: ActionResult
  }>({ open: false, scope: 'projects', title: '项目链接状态与同步' })
  const [projectQuery, setProjectQuery] = useState('')

  const dirGroups = useMemo(
    () => projectDirGroups(data.project_dirs, data.platform),
    [data.project_dirs, data.platform],
  )
  const projectPlanRows = useMemo(() => scopedPlanRows(data.plan, 'projects'), [data.plan])
  const pendingAll = useMemo(() => projectPlanRows.filter(actionable), [projectPlanRows])
  const conflictAll = useMemo(
    () => projectPlanRows.filter((r) => r.action === 'conflict'),
    [projectPlanRows],
  )
  const keptAll = useMemo(
    () => projectPlanRows.filter((r) => r.action === 'keep' || r.action === 'inherited').length,
    [projectPlanRows],
  )
  const totalAssignedAcrossProjects = useMemo(
    () =>
      projects.reduce(
        (sum, p) => sum + new Set(tools.flatMap((t) => assignedIds(p.assignments, t))).size,
        0,
      ),
    [projects],
  )
  const assetById = useMemo(() => new Map(data.assets.map((a) => [a.id, a])), [data.assets])

  const filteredProjects = useMemo(() => {
    const q = projectQuery.trim().toLowerCase()
    if (!q) return projects
    return projects.filter((p) => {
      const ids = [...new Set(tools.flatMap((t) => assignedIds(p.assignments, t)))]
      const skillNames = ids.map((id) => assetById.get(id)?.name || id).join(' ')
      const activeGroupsSearch = dirGroups
        .filter((g) => groupAssignedIds(p.assignments, g.tools).length > 0)
        .map((g) => `${g.dir} ${g.fullToolsList} ${g.tools.join(' ')}`)
        .join(' ')
      return `${p.name} ${p.id} ${p.path || ''} ${skillNames} ${activeGroupsSearch}`
        .toLowerCase()
        .includes(q)
    })
  }, [projects, projectQuery, assetById, dirGroups])

  function quickSyncAllProjects() {
    if (!pendingAll.length) return
    if (pendingAll.some((r) => r.action === 'adopt')) {
      setLinkModal({ open: true, scope: 'projects', title: '项目链接状态与同步' })
      return
    }
    void run(async () => {
      const res = await hub<ActionResult>('apply', {
        revision: data.revision,
        keys: pendingAll.map((r) => r.key),
      })
      if (res.errors.length) {
        await refresh()
        setLinkModal({ open: true, scope: 'projects', title: '项目链接状态与同步', result: res })
        return
      }
      await refresh(`已同步 ${res.applied} 项项目链接`)
    })
  }

  return (
    <>
      {active ? (
        <Assignments
          key={active.id}
          project={active}
          edit={() => setDialog({ mode: 'edit', project: active })}
        />
      ) : (
        <section className="wb-assignment-shell wb-projects-overview">
          <header className="wb-topbar">
            <div className="wb-topbar-main">
              <h1>项目管理</h1>
              <div className="wb-inline-metrics" aria-label="项目概览统计">
                <span>
                  <strong>{projects.length}</strong> 个项目
                </span>
                <i className="wb-sep" aria-hidden="true">
                  ·
                </i>
                <span>
                  已分配 <strong>{totalAssignedAcrossProjects}</strong> 项
                </span>
                <i className="wb-sep" aria-hidden="true">
                  ·
                </i>
                <span className={pendingAll.length > 0 ? 'is-accent' : undefined}>
                  待同步 <strong>{pendingAll.length}</strong> 项
                </span>
                {conflictAll.length > 0 && (
                  <>
                    <i className="wb-sep" aria-hidden="true">
                      ·
                    </i>
                    <span className="is-danger">
                      冲突 <strong>{conflictAll.length}</strong> 项
                    </span>
                  </>
                )}
              </div>
            </div>
            <div className="wb-topbar-actions">
              {projects.length > 0 && (
                <SearchBox
                  value={projectQuery}
                  set={setProjectQuery}
                  placeholder="搜索项目、目录、兼容工具或资源…"
                />
              )}
              <button
                type="button"
                className={
                  'compact wb-link-btn' +
                  (conflictAll.length > 0
                    ? ' is-conflict'
                    : pendingAll.length > 0
                      ? ' is-pending'
                      : '')
                }
                disabled={busy}
                onClick={() =>
                  setLinkModal({ open: true, scope: 'projects', title: '项目链接状态与同步' })
                }
              >
                <i
                  className={
                    'wb-dot ' +
                    (conflictAll.length > 0
                      ? 'red'
                      : pendingAll.length > 0
                        ? 'blue'
                        : keptAll > 0
                          ? 'green'
                          : 'muted')
                  }
                  aria-hidden="true"
                />
                链接状态
                {conflictAll.length > 0 ? (
                  <span className="wb-badge-num danger">{conflictAll.length}</span>
                ) : pendingAll.length > 0 ? (
                  <span className="wb-badge-num">{pendingAll.length}</span>
                ) : (
                  keptAll > 0 && <span className="wb-badge-num quiet">{keptAll}</span>
                )}
              </button>
              {pendingAll.length > 0 && (
                <button
                  type="button"
                  className="compact wb-sync-btn"
                  disabled={busy}
                  onClick={quickSyncAllProjects}
                >
                  {busy ? <LoaderCircle className="spin" /> : <RefreshCw />}
                  一键同步 ({pendingAll.length})
                </button>
              )}
              <button
                type="button"
                className="primary compact"
                onClick={() => setDialog({ mode: 'create' })}
              >
                <Plus />
                新建项目
              </button>
            </div>
          </header>

          {error && (
            <div className="wb-inline-alerts">
              <Alert>{error}</Alert>
            </div>
          )}

          <div className="wb-scroll">
            {projects.length ? (
              filteredProjects.length ? (
                <div className="wb-proj-table" role="table" aria-label="项目列表">
                  <div className="wb-proj-head" role="row">
                    <span role="columnheader">项目名称</span>
                    <span role="columnheader">本机目录</span>
                    <span role="columnheader">生效目录与兼容工具</span>
                    <span role="columnheader" className="num">
                      已分配
                    </span>
                    <span role="columnheader">链接状态</span>
                    <span role="columnheader" className="act">
                      操作
                    </span>
                  </div>
                  {filteredProjects.map((t) => {
                    const uniqueIds = [
                      ...new Set(tools.flatMap((key) => assignedIds(t.assignments, key))),
                    ]
                    const pRows = data.plan.filter((r) => r.target_id === t.id)
                    const pPending = pRows.filter(actionable).length
                    const pConflict = pRows.filter((r) => r.action === 'conflict').length
                    const pKeep = pRows.filter(
                      (r) => r.action === 'keep' || r.action === 'inherited',
                    ).length
                    const activeDirEntries = dirGroups
                      .map((group) => {
                        const idsInGroup = groupAssignedIds(t.assignments, group.tools)
                        const skillCount = idsInGroup.filter((id) => !id.startsWith('subagent/')).length
                        const subagentCount = idsInGroup.length - skillCount
                        return {
                          group,
                          count: idsInGroup.length,
                          skillCount,
                          subagentCount,
                        }
                      })
                      .filter((item) => item.count > 0)
                    const subGroupCount = new Set(
                      tools.flatMap((key) => assignedIds(t.group_assignments || {}, key)),
                    ).size

                    return (
                      <div
                        className="wb-proj-row"
                        role="row"
                        key={t.id}
                        onClick={() => go('projects', t.id)}
                      >
                        <div className="wb-proj-cell-name" role="cell">
                          <Folder className="wb-proj-icon" aria-hidden="true" />
                          <div className="wb-proj-name-text">
                            <a
                              href={'#/projects/' + t.id}
                              className="wb-proj-link"
                              onClick={(e) => e.stopPropagation()}
                            >
                              {t.name}
                            </a>
                            {t.name !== t.id && <code className="wb-proj-slug">{t.id}</code>}
                          </div>
                        </div>

                        <div className="wb-proj-cell-path" role="cell">
                          {t.path ? (
                            <code className="wb-mono-path" dir="ltr" title={t.path}>
                              {t.path}
                            </code>
                          ) : (
                            <button
                              type="button"
                              className="wb-bind-trigger"
                              onClick={(e) => {
                                e.stopPropagation()
                                setDialog({ mode: 'edit', project: t, stayInList: true })
                              }}
                            >
                              <Link2Off />
                              绑定目录
                            </button>
                          )}
                        </div>

                        <div className="wb-proj-cell-tools" role="cell">
                          {activeDirEntries.length > 0 ? (
                            <div className="wb-proj-dir-list">
                              {activeDirEntries.map(({ group, count, skillCount, subagentCount }) => {
                                const onlySubagents = skillCount === 0 && subagentCount > 0
                                const dirText = onlySubagents
                                  ? '.codex/agents'
                                  : group.dir || '待配置目录'
                                const compatText = onlySubagents
                                  ? `Codex Subagent · ${subagentCount} 项`
                                  : group.isShared
                                    ? `通用（${group.shortToolsHint}）· ${count} 项`
                                    : `${toolNames[group.primaryTool]} · ${count} 项`
                                const hoverTitle = onlySubagents
                                  ? `.codex/agents：Codex Subagent · ${subagentCount} 项`
                                  : group.isShared
                                    ? `${dirText} 通用目录：同时兼容 ${group.fullToolsList} · 共 ${count} 项`
                                    : `${dirText}：${group.fullToolsList} · ${count} 项`
                                return (
                                  <span
                                    key={group.key}
                                    className="wb-proj-dir-item"
                                    title={hoverTitle}
                                  >
                                    <code className="wb-proj-dir-code">{dirText}</code>
                                    <span className="wb-proj-dir-meta">{compatText}</span>
                                  </span>
                                )
                              })}
                              {subGroupCount > 0 && (
                                <span className="wb-subtle-tag is-auto">
                                  +{subGroupCount} 组自动纳入
                                </span>
                              )}
                            </div>
                          ) : subGroupCount > 0 ? (
                            <span className="wb-subtle-tag is-auto">自动纳入 {subGroupCount} 组</span>
                          ) : (
                            <span className="wb-faint-dash">未分配</span>
                          )}
                        </div>

                        <div className="wb-proj-cell-count num" role="cell">
                          <strong className={uniqueIds.length === 0 ? 'is-zero' : undefined}>
                            {uniqueIds.length}
                          </strong>
                          <span>项</span>
                        </div>

                        <div className="wb-proj-cell-status" role="cell">
                          {pConflict > 0 ? (
                            <button
                              type="button"
                              className="wb-status-badge conflict is-clickable"
                              onClick={(e) => {
                                e.stopPropagation()
                                setLinkModal({
                                  open: true,
                                  scope: t.id,
                                  title: `${t.name} · 链接状态与同步`,
                                })
                              }}
                            >
                              <i className="wb-dot red" aria-hidden="true" />
                              {pConflict} 项冲突
                            </button>
                          ) : pPending > 0 ? (
                            <button
                              type="button"
                              className="wb-status-badge create is-clickable"
                              onClick={(e) => {
                                e.stopPropagation()
                                setLinkModal({
                                  open: true,
                                  scope: t.id,
                                  title: `${t.name} · 链接状态与同步`,
                                })
                              }}
                            >
                              <i className="wb-dot blue" aria-hidden="true" />
                              {pPending} 项待同步
                            </button>
                          ) : !t.path && uniqueIds.length > 0 ? (
                            <span className="wb-status-inline">
                              <i className="wb-dot gold" aria-hidden="true" />
                              待绑定目录
                            </span>
                          ) : pKeep > 0 ? (
                            <span className="wb-status-inline is-synced">
                              <i className="wb-dot green" aria-hidden="true" />
                              已同步
                            </span>
                          ) : (
                            <span className="wb-faint-dash">—</span>
                          )}
                        </div>

                        <div
                          className="wb-proj-cell-actions act"
                          role="cell"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            className="icon-btn small"
                            title="编辑项目"
                            aria-label={'编辑项目 ' + t.name}
                            onClick={() =>
                              setDialog({ mode: 'edit', project: t, stayInList: true })
                            }
                          >
                            <Pencil />
                          </button>
                          <button
                            type="button"
                            className="icon-btn small wb-icon-danger"
                            title="移除项目"
                            aria-label={'移除项目 ' + t.name}
                            onClick={() =>
                              setDialog({ mode: 'delete', project: t, stayInList: true })
                            }
                          >
                            <Trash2 />
                          </button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              ) : (
                <Empty
                  icon={<Folder />}
                  title="没有匹配的项目"
                  description="换个项目名称、目录路径、兼容工具（如 agy / Codex）或已用资源关键词试试。"
                >
                  <button type="button" onClick={() => setProjectQuery('')}>
                    清除搜索
                  </button>
                </Empty>
              )
            ) : (
              <Empty
                icon={<FolderPlus />}
                title="还没有项目"
                description="新建项目以按生效目录（如通用的 .agents/skills 或独立的 .claude/skills）管理项目级 Skill 与软链接。"
              >
                <button
                  type="button"
                  className="primary"
                  onClick={() => setDialog({ mode: 'create' })}
                >
                  <Plus />
                  新建项目
                </button>
              </Empty>
            )}
          </div>
        </section>
      )}
      {dialog && (
        <ProjectForm
          existing={dialog.mode === 'create' ? undefined : dialog.project}
          initialConfirm={dialog.mode === 'delete'}
          navigateOnSave={!dialog.stayInList}
          close={() => setDialog(undefined)}
        />
      )}
      {linkModal.open && (
        <LinkSyncModal
          scopeMode={linkModal.scope}
          title={linkModal.title}
          initialResult={linkModal.result}
          close={() => setLinkModal((prev) => ({ ...prev, open: false }))}
        />
      )}
    </>
  )
}

export function Assignments({
  project,
  edit,
}: {
  project: Project
  edit?: () => void
}) {
  const { data, go, refresh, preferredTool } = useHub()
  const global = project.id === 'global'
  const [pending, setPending] = useState<{ original: Project; draft: AssignmentDraft }>()
  const [activeTool, setActiveTool] = useState<Tool>(
    () =>
      tools.find((tool) => tool === preferredTool) ??
      tools.find(
        (tool) =>
          assignedIds(project.assignments, tool).length > 0 ||
          assignedIds(project.group_assignments || {}, tool).length > 0,
      ) ??
      'codex',
  )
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
    () => projectDirGroups(data.project_dirs, data.platform),
    [data.project_dirs, data.platform],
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

  const grouped = useMemo(() => groupResourcesBy(visible, groupBy, draftScopes, data.targets), [
    visible,
    groupBy,
    draftScopes,
    data.targets,
  ])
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

      {/* Row 2: Flat Tool Bar (Global) OR Shared Project Directory Tabs (Project) */}
      <div className="wb-tool-strip">
        <div className="wb-tool-strip-main">
          <div className="wb-tool-strip-left">
            <span className="wb-strip-label">{global ? '工具' : '生效目录'}</span>
            {global ? (
              <FlatToolBar
                value={activeTool}
                change={changeTool}
                disabled={busy}
                dirtyTools={changedToolsSet}
                countOf={(tool) => assignedIds(value, tool).length}
                ariaLabel="全局分配工具"
              />
            ) : (
              <ProjectDirBar
                groups={dirGroups}
                activeKey={currentDirGroup.key}
                change={(g) => changeTool(g.primaryTool)}
                disabled={busy}
                countOf={(g) => groupAssignedIds(value, g.tools).length}
                isDirtyGroup={(g) => g.tools.some((t) => changedToolsSet.has(t))}
              />
            )}
          </div>

          {(global || subscribedGroupKeys.length > 0) && (
            <div className="wb-tool-strip-right">
              {subscribedGroupKeys.length > 0 && (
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
              )}
              {global && (
                <div className="wb-tool-target-dir">
                  {resolvedToolDir ? (
                    <code
                      title={
                        resolvedSubagentGlobalDir
                          ? `Skill: ${resolvedToolDir} · Subagent: ${resolvedSubagentGlobalDir}`
                          : resolvedToolDir
                      }
                      dir="ltr"
                    >
                      {resolvedToolDir}
                      {resolvedSubagentGlobalDir ? ' · agents' : ''}
                    </code>
                  ) : (
                    <button
                      type="button"
                      className="link"
                      disabled={busy}
                      onClick={() => go('settings')}
                    >
                      待配置 {toolNames[activeTool]} 路径
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {!global && (
          <div className="wb-dir-compat-bar">
            {currentDirGroup.dir ? (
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
            {hasUnsyncedPeersInDir && (
              <button
                type="button"
                className="link wb-align-peers-btn"
                disabled={busy}
                title={`将当前目录下的 Skill 清单同步写入全部 ${currentDirGroup.tools.length} 款同目录工具配置，方便在资源库按任一工具（如 agy）筛选`}
                onClick={alignSharedDirPeers}
              >
                同步清单至全部 {currentDirGroup.tools.length} 款同目录工具
              </button>
            )}
          </div>
        )}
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
              placeholder={
                viewMode === 'active'
                  ? `搜索已启用的 ${assignedCompatibleCount} 项资源…`
                  : '搜索名称、分类、分组或标签…'
              }
              set={setSearch}
            />
            {(repos.length > 0 || upstream) && (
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
            {supportsSubagentInScope && (
              <Select
                value={kindFilter}
                onChange={(v) => changeFilter(activeTool, v as '' | 'skill' | 'subagent')}
                label="筛选资源类型"
              >
                <option value="">全部类型</option>
                <option value="skill">仅 Skill</option>
                <option value="subagent">仅 Subagent</option>
              </Select>
            )}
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
            {canCollapseUnselected && (
              <button
                type="button"
                className="compact wb-collapse-btn"
                onClick={() => toggleGroups(unselectedGroups.map((g) => g.key), true)}
              >
                收起未选
              </button>
            )}
            {!isFlat && grouped.length > 0 && (
              <button
                type="button"
                className="compact wb-collapse-btn"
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
    </section>
  )
}
