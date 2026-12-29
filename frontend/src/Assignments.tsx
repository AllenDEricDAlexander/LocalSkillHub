import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Focus,
  Folder,
  FolderOpen,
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
import { ToolSelect } from './ToolSelect'
import {
  changedDraftTools,
  initialDraft,
  isAssetViaGroup,
  isGroupSubscribed,
  resolveDraft,
  sameDraft,
  toggleDraftAssets,
  toggleGroupSubscription,
  type AssignmentDraft,
} from './assignmentModel'
import { globalResourcePath } from './toolPaths'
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

function Choice({
  label,
  accessibleLabel,
  checked,
  onChange,
  disabled = false,
  partial = false,
}: {
  label: string
  accessibleLabel?: string
  checked: boolean
  onChange: (selected: boolean) => void
  disabled?: boolean
  partial?: boolean
}) {
  return (
    <label className={'tool-choice' + (disabled ? ' disabled' : '')}>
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
              <AlertTriangle size={16} />
              <span>接管原件会先将目标位置的真实文件完整备份至 <code>.local/backups/</code>，再创建指向资源库的软链接。</span>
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
                        <span className={'chip ' + r.action}>{actionLabels[r.action]}</span>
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

function LinkStatusBanner({
  rows,
  busy,
  onQuickSync,
  onOpenDetail,
}: {
  rows: LinkRow[]
  busy: boolean
  onQuickSync: () => void
  onOpenDetail: () => void
}) {
  const pending = rows.filter(actionable)
  const conflicts = rows.filter((r) => r.action === 'conflict')
  const adopts = pending.filter((r) => r.action === 'adopt')
  if (!pending.length && !conflicts.length) return null

  const parts: string[] = []
  const creates = pending.filter((r) => r.action === 'create' || r.action === 'relink').length
  const removes = pending.filter((r) => r.action === 'remove').length
  if (creates) parts.push(`${creates} 项待创建`)
  if (removes) parts.push(`${removes} 项待移除`)
  if (adopts.length) parts.push(`${adopts.length} 项可接管原件`)
  if (conflicts.length) parts.push(`${conflicts.length} 项路径冲突`)

  return (
    <div className={'link-status-banner' + (conflicts.length ? ' has-conflict' : '')} role="status">
      <div className="link-status-banner-text">
        {conflicts.length ? <AlertTriangle size={16} /> : <Link2 size={16} />}
        <span>
          <strong>本机链接待处理：</strong>
          {parts.join(' · ')}
        </span>
      </div>
      <div className="link-status-banner-actions">
        <button type="button" className="link" disabled={busy} onClick={onOpenDetail}>
          查看路径与详情
        </button>
        {pending.length > 0 && (
          <button
            type="button"
            className="primary compact"
            disabled={busy}
            onClick={adopts.length > 0 ? onOpenDetail : onQuickSync}
          >
            {busy ? <LoaderCircle className="spin" /> : <Link2 />}
            {adopts.length > 0 ? `确认接管并同步 (${pending.length})` : `立即同步 (${pending.length})`}
          </button>
        )}
      </div>
    </div>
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
  const installName = (a: Asset) => a.kind + '/' + a.name.toLowerCase()
  const compatibleAssets = selectedAssets.filter((a) => allowed.includes(a.id))
  const names = new Set(compatibleAssets.map(installName))
  const severalVersions = names.size < compatibleAssets.length
  const others = data.assets.filter((a) => !ids.includes(a.id) && names.has(installName(a)))
  const existing = targets.map((t) =>
    others.filter((a) => assignedIds(resolvedByTarget[t.id], activeTool).includes(a.id)),
  )
  const changedToolCount = new Set(changed.flatMap((target) => changedDraftTools(target, draft[target.id])))
    .size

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
            <ToolSelect
              value={activeTool}
              change={setActiveTool}
              disabled={busy}
              count={(tool) =>
                targets.reduce(
                  (sum, target) =>
                    sum +
                    compatible(tool).filter((id) =>
                      assignedIds(resolvedByTarget[target.id], tool).includes(id),
                    ).length,
                  0,
                )
              }
              available={tools.filter((tool) => compatible(tool).length > 0)}
            />
            {changed.length > 0 && (
              <small role="status">
                待保存 · {changed.length} 个作用域 / {changedToolCount} 个工具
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
              const count = allowed.filter((id) =>
                assignedIds(resolvedByTarget[t.id], activeTool).includes(id),
              ).length
              const subscribed = group ? isGroupSubscribed(draft[t.id], activeTool, group.key) : false
              const originallySubscribed = group
                ? isGroupSubscribed(initialDraft(t), activeTool, group.key)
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
                        title={
                          subscribed
                            ? '已开启整组自动纳入：本组后续新增资源将自动加入该位置'
                            : '开启整组自动纳入：绑定整个分组，后续新增成员自动加入并建链'
                        }
                        onClick={() =>
                          setDraft((previous) => ({
                            ...previous,
                            [t.id]: subscribed
                              ? originallySubscribed
                                ? toggleGroupSubscription(
                                    previous[t.id],
                                    activeTool,
                                    group.key,
                                    false,
                                    data.assets,
                                    true,
                                  )
                                : {
                                    direct: {
                                      ...previous[t.id].direct,
                                      [activeTool]: assignedIds(initialDraft(t).direct, activeTool),
                                    },
                                    groups: {
                                      ...previous[t.id].groups,
                                      [activeTool]: assignedIds(previous[t.id].groups, activeTool).filter(
                                        (k) => k !== group.key,
                                      ),
                                    },
                                  }
                              : toggleGroupSubscription(
                                  previous[t.id],
                                  activeTool,
                                  group.key,
                                  true,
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
                          [t.id]: toggleDraftAssets(
                            previous[t.id],
                            activeTool,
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
            <small>Subagent TOML 仅支持 Codex，其他工具只分配所选的 Skill。</small>
          )}
          <div className="form-hint">
            切换工具会保留勾选。保存时自动为已绑定位置同步本机链接（接管原件前会先请求确认）。
            {targets.some((t) => t.id !== 'global' && !t.path) && (
              <div>待绑定的项目可先保存分配，绑定本机目录后即可一键同步链接。</div>
            )}
          </div>
          <Alert>{error}</Alert>
        </div>
        <DialogButtons busy={busy} close={close} action="保存并同步链接" disabled={!changed.length} />
      </form>
    </Modal>
  )
}

function ProjectForm({ existing, close }: { existing?: Project; close: () => void }) {
  const { refresh, go, data } = useHub()
  const [id, setId] = useState(existing?.id || '')
  const [name, setName] = useState(existing?.name || '')
  const [path, setPath] = useState(existing?.path || '')
  const [confirm, setConfirm] = useState(false)
  const { run, busy, error } = useTask()
  return (
    <Modal title={confirm ? '移除项目' : existing ? '编辑项目' : '添加项目'} close={close} locked={busy}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void run(async () => {
            if (confirm) {
              await hub('project_remove', { key: id })
              await refresh('已移除项目配置')
              close()
              go('projects')
            } else {
              await hub(existing ? 'project_edit' : 'project_create', {
                id,
                name: name.trim() || id,
                path: path.trim() || null,
              })
              await refresh('项目配置已保存')
              close()
              go('projects', id)
            }
          })
        }}
      >
        <div className="modal-body">
          {confirm ? (
            <p>移除「{existing?.name}」的共享配置和本机绑定，项目文件会保留。已有链接需先取消分配并同步移除。</p>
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
                label="本机项目路径"
                value={path}
                onChange={setPath}
                disabled={busy}
                placeholder={
                  data.platform === 'Windows' ? 'C:\\Projects\\my-project' : '~/Projects/my-project'
                }
                hint="路径只保存在本机。留空时可以编辑分配清单，绑定已有目录后即可一键同步软链接。"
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
          action={confirm ? '确认移除' : existing ? '保存修改' : '添加项目'}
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
  const [open, setOpen] = useState<'create' | 'edit'>()
  const [linkModal, setLinkModal] = useState<{ open: boolean; result?: ActionResult }>({ open: false })
  const [projectQuery, setProjectQuery] = useState('')
  const bound = projects.filter((project) => project.path).length
  const projectPlanRows = useMemo(() => scopedPlanRows(data.plan, 'projects'), [data.plan])
  const pendingAll = projectPlanRows.filter(actionable)
  const assetById = useMemo(() => new Map(data.assets.map((a) => [a.id, a])), [data.assets])

  const filteredProjects = useMemo(() => {
    const q = projectQuery.trim().toLowerCase()
    if (!q) return projects
    return projects.filter((p) => {
      const ids = [...new Set(Object.values(p.assignments).flat())]
      const skillNames = ids.map((id) => assetById.get(id)?.name || id).join(' ')
      return `${p.name} ${p.id} ${p.path || ''} ${skillNames}`.toLowerCase().includes(q)
    })
  }, [projects, projectQuery, assetById])

  function quickSyncAllProjects() {
    if (!pendingAll.length) return
    if (pendingAll.some((r) => r.action === 'adopt')) {
      setLinkModal({ open: true })
      return
    }
    void run(async () => {
      const res = await hub<ActionResult>('apply', {
        revision: data.revision,
        keys: pendingAll.map((r) => r.key),
      })
      if (res.errors.length) {
        await refresh()
        setLinkModal({ open: true, result: res })
        return
      }
      await refresh(`已同步 ${res.applied} 项项目链接`)
    })
  }

  const projectRail = (locked = false) => (
    <aside className="assignment-sidebar assignment-project-sidebar">
      <div className="assignment-sidebar-heading">
        <h2>项目</h2>
        <span>{projects.length} 个</span>
      </div>
      <nav className="assignment-nav" aria-label="项目列表">
        <button
          type="button"
          className="assignment-nav-item"
          aria-current={!active ? 'page' : undefined}
          disabled={locked}
          onClick={() => go('projects')}
        >
          <FolderOpen />
          <span>全部项目</span>
          <small>{projects.length}</small>
        </button>
        {projects.map((project) => {
          const rows = data.plan.filter((r) => r.target_id === project.id)
          const hasPending = rows.some(actionable)
          const hasConflict = rows.some((r) => r.action === 'conflict')
          return (
            <button
              type="button"
              className="assignment-nav-item"
              key={project.id}
              title={project.name}
              aria-current={active?.id === project.id ? 'page' : undefined}
              disabled={locked && active?.id !== project.id}
              onClick={() => go('projects', project.id)}
            >
              <Folder />
              <span>{project.name}</span>
              {(hasPending || hasConflict) && (
                <i
                  className={'project-rail-dot' + (hasConflict ? ' conflict' : '')}
                  title={hasConflict ? '存在链接冲突' : '有待同步链接'}
                />
              )}
              <small>{new Set(Object.values(project.assignments).flat()).size}</small>
            </button>
          )
        })}
      </nav>
    </aside>
  )

  return (
    <>
      {active ? (
        <Assignments
          key={active.id}
          project={active}
          edit={() => setOpen('edit')}
          projectRail={projectRail}
        />
      ) : (
        <div className="assignment-workspace assignment-project-workspace">
          {projectRail()}
          <section className="assignment-main">
            <header className="assignment-main-header assignment-project-overview-header">
              <div className="assignment-heading">
                <h1>项目管理</h1>
                <div className="assignment-actions">
                  <button type="button" onClick={() => setLinkModal({ open: true })} disabled={busy}>
                    <Link2 />
                    链接状态
                    {pendingAll.length > 0 && <span className="btn-count">{pendingAll.length}</span>}
                  </button>
                  <button className="primary" onClick={() => setOpen('create')}>
                    <Plus />
                    添加项目
                  </button>
                </div>
              </div>
              {!!projects.length && (
                <div className="assignment-project-overview-bar">
                  <div className="assignment-project-summary">
                    <span>
                      <strong>{projects.length}</strong> 个项目
                    </span>
                    <span>
                      <strong>{bound}</strong> 已绑定目录
                    </span>
                    <span>
                      <strong>{projectPlanRows.filter((r) => r.action === 'keep').length}</strong> 项已链接
                    </span>
                    {pendingAll.length > 0 && (
                      <span className="summary-highlight">
                        <strong>{pendingAll.length}</strong> 项待同步
                      </span>
                    )}
                  </div>
                  {projects.length > 2 && (
                    <SearchBox
                      value={projectQuery}
                      set={setProjectQuery}
                      placeholder="搜索项目名、路径或使用的 Skill"
                    />
                  )}
                </div>
              )}
              <LinkStatusBanner
                rows={projectPlanRows}
                busy={busy}
                onQuickSync={quickSyncAllProjects}
                onOpenDetail={() => setLinkModal({ open: true })}
              />
              <Alert>{error}</Alert>
            </header>
            <div className="assignment-list-scroll">
              {projects.length ? (
                filteredProjects.length ? (
                  <div className="assignment-project-list">
                    <div className="assignment-project-columns">
                      <span>项目</span>
                      <span>本机路径</span>
                      <span>已用工具与分类构成</span>
                      <span>链接状态</span>
                      <span>资源数</span>
                      <span aria-hidden="true" />
                    </div>
                    {filteredProjects.map((t) => {
                      const uniqueIds = [...new Set(Object.values(t.assignments).flat())]
                      const catCounts = new Map<string, number>()
                      for (const id of uniqueIds) {
                        const cat = assetById.get(id)?.category || '未分类'
                        catCounts.set(cat, (catCounts.get(cat) || 0) + 1)
                      }
                      const topCats = [...catCounts.entries()]
                        .sort((a, b) => b[1] - a[1])
                        .slice(0, 3)
                        .map(([c, n]) => `${c} ${n}`)
                        .join(' · ')
                      const pRows = data.plan.filter((r) => r.target_id === t.id)
                      const pPending = pRows.filter(actionable).length
                      const pConflict = pRows.filter((r) => r.action === 'conflict').length
                      const pKeep = pRows.filter((r) => r.action === 'keep' || r.action === 'inherited').length
                      const usedTools = tools
                        .filter((key) => assignedIds(t.assignments, key).length)
                        .map((key) => toolNames[key])
                        .join('、')
                      const subGroupCount = new Set(
                        tools.flatMap((key) => assignedIds(t.group_assignments || {}, key)),
                      ).size
                      return (
                        <a className="assignment-project-row" href={'#/projects/' + t.id} key={t.id}>
                          <span className="assignment-project-name">
                            <Folder />
                            <span>
                              <strong>{t.name}</strong>
                              {t.name !== t.id && <small>{t.id}</small>}
                            </span>
                          </span>
                          {t.path ? (
                            <code className="assignment-project-path" title={t.path}>
                              {t.path}
                            </code>
                          ) : (
                            <span className="assignment-project-path unbound">
                              <Link2Off /> 待绑定
                            </span>
                          )}
                          <span className="assignment-project-tools">
                            <strong>{usedTools || '未分配'}</strong>
                            {(subGroupCount > 0 || topCats) && (
                              <small>
                                {[subGroupCount > 0 ? `自动纳入 ${subGroupCount} 组` : '', topCats]
                                  .filter(Boolean)
                                  .join(' · ')}
                              </small>
                            )}
                          </span>
                          <span className="assignment-project-link-state">
                            {pConflict > 0 ? (
                              <span className="chip conflict">{pConflict} 项冲突</span>
                            ) : pPending > 0 ? (
                              <span className="chip create">{pPending} 项待同步</span>
                            ) : !t.path && uniqueIds.length > 0 ? (
                              <span className="chip unbound">待绑定目录</span>
                            ) : pKeep > 0 ? (
                              <span className="chip keep">已同步 {pKeep}</span>
                            ) : (
                              <small>—</small>
                            )}
                          </span>
                          <span className="assignment-project-count">{uniqueIds.length}</span>
                          <ChevronRight className="assignment-project-arrow" aria-hidden="true" />
                        </a>
                      )
                    })}
                  </div>
                ) : (
                  <Empty
                    icon={<Folder />}
                    title="没有匹配的项目"
                    description="换个项目名称或 Skill 关键词试试。"
                  >
                    <button onClick={() => setProjectQuery('')}>显示全部项目</button>
                  </Empty>
                )
              ) : (
                <Empty
                  icon={<FolderPlus />}
                  title="还没有项目"
                  description="添加一个项目，单独配置并同步它使用的 Skill 和 Subagent。"
                />
              )}
            </div>
            {!!projects.length && (
              <footer className="assignment-footer">
                点击任一项目可直接查看该项目已启用的 Skill，并一键同步本机目录软链接。
              </footer>
            )}
          </section>
        </div>
      )}
      {open && (
        <ProjectForm existing={open === 'edit' ? active : undefined} close={() => setOpen(undefined)} />
      )}
      {linkModal.open && (
        <LinkSyncModal
          scopeMode="projects"
          title="项目链接状态与同步"
          initialResult={linkModal.result}
          close={() => setLinkModal({ open: false })}
        />
      )}
    </>
  )
}

export function Assignments({
  project,
  edit,
  projectRail,
}: {
  project: Project
  edit?: () => void
  projectRail?: (locked: boolean) => ReactNode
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
  // Projects with existing assignments default to showing ONLY used skills so users see what the project uses immediately!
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
  const [groupBy, setGroupBy] = useState<GroupBy>(() =>
    storageGet('lsh-assign-groupby') === 'category' ? 'category' : 'source',
  )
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

  const baseDraft = useMemo(() => initialDraft(project), [project])
  const draft = pending?.draft || baseDraft
  const value = useMemo(() => resolveDraft(draft, data.assets), [draft, data.assets])
  const activeIds = assignedIds(value, activeTool)
  const subscribedGroupKeys = assignedIds(draft.groups, activeTool)
  const directory = global ? data.homes[activeTool] : data.project_dirs?.[activeTool]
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
      if (linkTools(row).includes(activeTool)) map.set(row.asset_id, row)
    }
    return map
  }, [scopeRows, activeTool])

  const usedToolsInProject = useMemo(
    () =>
      tools
        .map((tool) => ({ tool, name: toolNames[tool], count: assignedIds(value, tool).length }))
        .filter((item) => item.count > 0),
    [value],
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
  const forTool = (tool: Tool, mode: string) =>
    data.assets.filter(
      (a) => supportsKind(tool, a.kind) && ((mode !== 'subagent' && mode !== 'skill') || a.kind === mode),
    )
  const allCompatible = forTool(activeTool, '')
  const assignedCompatibleCount = allCompatible.filter((a) => activeIds.includes(a.id)).length
  const unassignedCompatibleCount = allCompatible.length - assignedCompatibleCount

  const candidates = forTool(activeTool, kindFilter)
  const repos = upstreamOptions(candidates)
  const visible = candidates.filter(
    (a) =>
      (!area || (a.category || '未分类') === area) &&
      matchesUpstream(a, upstream) &&
      textMatch(a, search, assigned.get(a.id)) &&
      (viewMode === 'all' ||
        (viewMode === 'active' ? activeIds.includes(a.id) : !activeIds.includes(a.id))),
  )
  const grouped = useMemo(() => groupResourcesBy(visible, groupBy, draftScopes, data.targets), [
    visible,
    groupBy,
    draftScopes,
    data.targets,
  ])
  const allCollapsed = grouped.length > 0 && grouped.every((group) => collapsed.has(group.key))
  const unselectedGroups = grouped.filter((g) => !g.assets.some((a) => activeIds.includes(a.id)))
  const canCollapseUnselected =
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
    applyDraft(toggleDraftAssets(draft, activeTool, ids, checked, data.assets, unsubscribeGroupKey))
  }

  function toggleAutoInclude(groupKey: string) {
    const origin = pending?.original || project
    const originDraft = initialDraft(origin)
    const currentlyOn = isGroupSubscribed(draft, activeTool, groupKey)
    const originallyOn = isGroupSubscribed(originDraft, activeTool, groupKey)
    if (!currentlyOn) {
      applyDraft(toggleGroupSubscription(draft, activeTool, groupKey, true, data.assets))
    } else if (originallyOn) {
      // Previously saved as subscribed: keep current members checked, just disable future auto-include
      applyDraft(toggleGroupSubscription(draft, activeTool, groupKey, false, data.assets, true))
    } else {
      // Turned on earlier in this unsaved draft: revert to original direct selections for this tool
      applyDraft({
        direct: {
          ...draft.direct,
          [activeTool]: assignedIds(originDraft.direct, activeTool),
        },
        groups: {
          ...draft.groups,
          [activeTool]: assignedIds(draft.groups, activeTool).filter((k) => k !== groupKey),
        },
      })
    }
  }

  const activeVisible = visible.filter((asset) => activeIds.includes(asset.id)).length
  const pendingToolCount = pending ? changedDraftTools(pending.original, draft).length : 0

  function changeFilter(tool: Tool, nextKind: '' | 'skill' | 'subagent') {
    const validKind = tool !== 'codex' && nextKind === 'subagent' ? '' : nextKind
    const available = forTool(tool, validKind)
    if (upstream && !available.some((a) => matchesUpstream(a, upstream))) setUpstream('')
    if (area && !available.some((a) => (a.category || '未分类') === area)) setArea('')
    setActiveTool(tool)
    setKindFilter(validKind)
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
      await refresh(!global && !project.path ? '分配清单已保存（绑定项目目录后即可同步链接）' : '分配清单已保存')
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

  const pendingLinkCount = scopeRows.filter(actionable).length
  const keptLinkCount = scopeRows.filter((r) => r.action === 'keep' || r.action === 'inherited').length

  const toolPicker = (
    <ToolSelect
      value={activeTool}
      count={(tool) => '已分配 ' + assignedIds(value, tool).length + ' 项'}
      disabled={busy}
      change={changeTool}
    />
  )

  return (
    <div
      className={
        'assignment-workspace ' + (global ? 'assignment-global-workspace' : 'assignment-project-workspace')
      }
    >
      {global ? (
        <aside className="assignment-sidebar assignment-tool-sidebar">
          <div className="assignment-sidebar-heading">
            <h2>分配工具</h2>
            <span>{tools.length} 个</span>
          </div>
          <div className="assignment-nav" role="group" aria-label="全局工具清单">
            {tools.map((tool) => (
              <button
                type="button"
                className="assignment-nav-item"
                key={tool}
                aria-pressed={activeTool === tool}
                aria-label={toolNames[tool] + ' · 已分配 ' + assignedIds(value, tool).length + ' 项'}
                title={toolNames[tool]}
                disabled={busy}
                onClick={() => changeTool(tool)}
              >
                <span>{toolNames[tool]}</span>
                <small>{assignedIds(value, tool).length}</small>
              </button>
            ))}
          </div>
        </aside>
      ) : (
        projectRail?.(!!pending || busy)
      )}
      <section className="assignment-main">
        <header className="assignment-main-header">
          <div className="assignment-heading">
            <div className="assignment-heading-text">
              <h1 className="assignment-title">
                {!global && (
                  <button
                    className="icon-btn assignment-mobile-back"
                    aria-label="返回项目管理"
                    title="返回项目管理"
                    disabled={!!pending || busy}
                    onClick={() => go('projects')}
                  >
                    <ArrowLeft />
                  </button>
                )}
                {global ? '全局分配' : project.name}
                {!global && (
                  <span className="project-total-pill">共启用 {totalUniqueInProject} 项资源</span>
                )}
              </h1>
              {!global && (
                <p title={project.path || undefined}>
                  {project.path || '本机尚未绑定项目目录，保存分配清单后绑定目录即可一键创建链接。'}
                </p>
              )}
            </div>
            <div className="assignment-actions">
              {edit && (
                <button type="button" onClick={edit} disabled={busy}>
                  <Pencil />
                  {project.path ? '编辑项目' : '绑定目录'}
                </button>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={() => setLinkModal({ open: true })}
                title="查看本机软链接路径、冲突或接管详情"
              >
                <Link2 />
                链接状态
                {pendingLinkCount > 0 ? (
                  <span className="btn-count">{pendingLinkCount}</span>
                ) : (
                  keptLinkCount > 0 && <span className="btn-count ok">{keptLinkCount}</span>
                )}
              </button>
              {pending && (
                <button className="primary" disabled={busy} onClick={handleSaveAndSync}>
                  {busy ? <LoaderCircle className="spin" /> : <Save />}
                  {!global && !project.path ? '保存分配清单' : '保存并同步链接'}
                </button>
              )}
            </div>
          </div>

          {!pending && (
            <LinkStatusBanner
              rows={scopeRows}
              busy={busy}
              onQuickSync={quickSyncCurrentScope}
              onOpenDetail={() => setLinkModal({ open: true })}
            />
          )}

          <div className="assignment-context">
            {global ? (
              <>
                <div className="assignment-current-tool">
                  <strong>{toolNames[activeTool]}</strong>
                  <span>已分配 {activeIds.length} 项</span>
                </div>
                <div className="assignment-tool-fallback">{toolPicker}</div>
              </>
            ) : (
              <div className="assignment-project-tools-bar">
                {usedToolsInProject.length > 0 && (
                  <div className="project-used-tool-pills" role="group" aria-label="本项目已用工具">
                    {usedToolsInProject.map((item) => (
                      <button
                        key={item.tool}
                        type="button"
                        className="used-tool-pill"
                        aria-pressed={activeTool === item.tool}
                        disabled={busy}
                        onClick={() => changeTool(item.tool)}
                      >
                        {item.name}
                        <span>{item.count}</span>
                      </button>
                    ))}
                  </div>
                )}
                <div className="assignment-project-tool">{toolPicker}</div>
              </div>
            )}
            <div className="assignment-location">
              {directory ? (
                <small title={global ? globalResourcePath(directory, 'skill', data.platform) : directory}>
                  Skill 路径{' '}
                  <code>{global ? globalResourcePath(directory, 'skill', data.platform) : directory}</code>
                </small>
              ) : (
                <button className="link" disabled={!!pending || busy} onClick={() => go('settings')}>
                  待配置工具路径
                </button>
              )}
            </div>
          </div>

          {(error || missing.length > 0) && (
            <div className="assignment-feedback">
              <Alert>{error}</Alert>
              {missing.length > 0 && (
                <Alert>
                  清单引用了无法读取的资源：{missing.join('、')}{' '}
                  <button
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
                    取消这些分配
                  </button>
                </Alert>
              )}
            </div>
          )}

          {!!data.assets.length && (
            <div className="assignment-controls-stack">
              <div className="assignment-view-bar">
                <div className="segments assignment-mode-switch" role="group" aria-label="查看范围">
                  <button
                    type="button"
                    aria-pressed={viewMode === 'active'}
                    onClick={() => setViewMode('active')}
                  >
                    {global ? '已分配' : '本项目已用'}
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
                <div className="assignment-view-helpers">
                  <Select
                    value={groupBy}
                    label="分组方式"
                    onChange={(v) => {
                      const next = v as GroupBy
                      setGroupBy(next)
                      storageSet('lsh-assign-groupby', next)
                    }}
                  >
                    <option value="source">按来源分组</option>
                    <option value="category">按用途分类</option>
                  </Select>
                  {canCollapseUnselected && (
                    <button
                      type="button"
                      className="index-collapse-btn"
                      onClick={() => toggleGroups(unselectedGroups.map((g) => g.key), true)}
                    >
                      收起未选组
                    </button>
                  )}
                  {grouped.length > 0 && (
                    <button
                      type="button"
                      className="index-collapse-btn"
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
              {subscribedGroupKeys.length > 0 && (
                <div className="subscribed-groups-bar" role="status">
                  <span className="subscribed-groups-label">
                    <Sparkles size={13} />
                    自动纳入分组（新增成员自动同步）：
                  </span>
                  <div className="subscribed-groups-pills">
                    {subscribedGroupKeys.map((gKey) => {
                      const info = describeGroupKey(gKey, data.assets)
                      return (
                        <button
                          key={gKey}
                          type="button"
                          className="subscribed-group-pill"
                          disabled={busy}
                          title={`点击关闭「${info.title}」的自动纳入`}
                          onClick={() => toggleAutoInclude(gKey)}
                        >
                          <span>
                            {info.source} · {info.title}
                          </span>
                          <X size={12} />
                        </button>
                      )
                    })}
                  </div>
                </div>
              )}
              <div className="toolbar assignment-toolbar">
                <SearchBox
                  value={search}
                  placeholder={
                    viewMode === 'active'
                      ? `在已用的 ${assignedCompatibleCount} 项资源中搜索…`
                      : '搜索名称、分类、分组或标签'
                  }
                  set={setSearch}
                />
                {(repos.length > 0 || upstream) && (
                  <UpstreamFilter value={upstream} options={repos} onChange={setUpstream} />
                )}
                <Select value={area} onChange={setArea} label="按用途筛选">
                  <option value="">全部用途</option>
                  {categories(candidates).map((c) => (
                    <option key={c}>{c}</option>
                  ))}
                </Select>
                {activeTool === 'codex' && (
                  <Select
                    value={kindFilter}
                    onChange={(v) => changeFilter(activeTool, v as '' | 'skill' | 'subagent')}
                    label="筛选资源"
                  >
                    <option value="">Skill + Subagent</option>
                    <option value="skill">仅 Skill</option>
                    <option value="subagent">仅 Subagent</option>
                  </Select>
                )}
                {(search || area || upstream || kindFilter) && (
                  <button
                    type="button"
                    className="link"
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
            </div>
          )}
        </header>
        {!data.assets.length ? (
          <div className="assignment-list-scroll assignment-empty">
            <Empty icon={<Link2 />} title="还没有可分配的资源" description="先在资源库导入或创建一个资源。">
              <button onClick={() => go('library')}>
                前往资源库
                <ArrowRight />
              </button>
            </Empty>
          </div>
        ) : (
          <>
            <div className="assignment-list-scroll">
              <div
                className="assignments-list"
                role="table"
                aria-label={toolNames[activeTool] + ' · 资源分配'}
              >
                <div className="assign-row head" role="row">
                  <div className="assignment-resource-head" role="columnheader">
                    <Choice
                      label="全选当前结果"
                      accessibleLabel={toolNames[activeTool] + ' · 全选当前结果'}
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
                    <span>
                      已选 {activeVisible} / {visible.length} 项
                    </span>
                  </div>
                  <div className="assignment-column assignment-group-controls" role="columnheader">
                    <span>作用域、工具与链接状态</span>
                    <span className="assignment-group-stat">
                      {grouped.length} 组（展开 {grouped.filter((g) => !collapsed.has(g.key)).length}）
                    </span>
                  </div>
                </div>
                {!visible.length && (
                  <div role="row" className="assignment-no-results">
                    <div role="cell">
                      {viewMode === 'active' && assignedCompatibleCount === 0 ? (
                        <div className="assignment-empty-active">
                          <p>当前工具（{toolNames[activeTool]}）尚未分配任何资源。</p>
                          <button type="button" onClick={() => setViewMode('all')}>
                            浏览全部 {allCompatible.length} 项资源并添加
                          </button>
                        </div>
                      ) : (
                        <div className="assignment-empty-active">
                          <p>没有符合筛选条件的资源。</p>
                          {viewMode !== 'all' && (
                            <button type="button" className="link" onClick={() => setViewMode('all')}>
                              切换到全部资源 ({allCompatible.length})
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                )}
                {grouped.map((group) => {
                  const ids = group.assets.map((asset) => asset.id)
                  const count = ids.filter((id) => activeIds.includes(id)).length
                  const closed = collapsed.has(group.key)
                  const subscribed = isGroupSubscribed(draft, activeTool, group.key)
                  const name = resourceGroupLabel(group)
                  const groupId = 'assignment-group-' + encodeURIComponent(group.key)
                  return (
                    <div
                      key={group.key}
                      className={
                        'assignment-group' +
                        (closed ? ' is-collapsed' : '') +
                        (subscribed ? ' is-subscribed' : '')
                      }
                      role="rowgroup"
                      aria-label={name}
                    >
                      <div className="assign-row assignment-group-heading" role="row">
                        <div className="assignment-group-head" role="cell" aria-colspan={2}>
                          <Choice
                            label={filtered ? '本组' : '整组'}
                            accessibleLabel={
                              toolNames[activeTool] +
                              ' · 选择分组 ' +
                              name +
                              (filtered ? '（当前筛选）' : '')
                            }
                            checked={count === ids.length}
                            partial={count > 0 && count < ids.length}
                            disabled={busy}
                            onChange={(v) => select(ids, v, group.key)}
                          />
                          <button
                            type="button"
                            className="assignment-group-toggle"
                            aria-expanded={!closed}
                            aria-controls={groupId}
                            aria-describedby={groupId + '-count'}
                            aria-label={(closed ? '展开分组 ' : '收起分组 ') + name}
                            title={group.title + '（按住 Alt/Option 点击可仅展开此组）'}
                            onClick={(e) =>
                              e.altKey ? soloGroup(group.key) : toggleGroups([group.key], !closed)
                            }
                          >
                            <ChevronRight />
                            <span className="assignment-group-title" title={group.title}>
                              {group.title}
                            </span>
                            {group.source && (
                              <small className="assignment-group-source">
                                {group.custom ? '自定义' : group.source}
                              </small>
                            )}
                            <span
                              className={'assignment-group-count' + (count > 0 ? ' has-active' : '')}
                              id={groupId + '-count'}
                            >
                              {filtered ? '筛选内已选 ' : '已选 '}
                              {count} / {ids.length} 项
                            </span>
                          </button>
                          <button
                            type="button"
                            className={'auto-include-btn' + (subscribed ? ' active' : '')}
                            aria-pressed={subscribed}
                            disabled={busy}
                            title={
                              subscribed
                                ? '已开启整组自动纳入：本组后续新增资源会自动加入。点击关闭自动纳入'
                                : '开启整组自动纳入：绑定整个分组，后续新增成员自动加入并同步软链接'
                            }
                            onClick={() => toggleAutoInclude(group.key)}
                          >
                            <Sparkles />
                            <span>{subscribed ? '已自动纳入' : '自动纳入'}</span>
                          </button>
                          {grouped.length > 1 && (
                            <button
                              type="button"
                              className="icon-btn small resource-group-solo"
                              title={`仅展开「${group.title}」`}
                              aria-label={`仅展开 ${group.title}`}
                              onClick={() => soloGroup(group.key)}
                            >
                              <Focus />
                            </button>
                          )}
                        </div>
                      </div>
                      <div
                        className="assignment-group-members"
                        id={groupId}
                        role="presentation"
                        hidden={closed}
                      >
                        {!closed &&
                          group.assets.map((asset) => {
                            const linkRow = !pending ? rowByAsset.get(asset.id) : undefined
                            const viaGroup = isAssetViaGroup(draft, activeTool, asset)
                            return (
                              <div className="assign-row" key={asset.id} role="row">
                                <div role="cell" className="assignment-resource-cell">
                                  <label className="assignment-resource-choice">
                                    <input
                                      type="checkbox"
                                      aria-label={
                                        toolNames[activeTool] + ' · 分配 ' + asset.name + ' · ' + asset.id
                                      }
                                      checked={activeIds.includes(asset.id)}
                                      disabled={busy}
                                      onChange={(event) => select([asset.id], event.target.checked)}
                                    />
                                    <ResourceIcon kind={asset.kind} category={asset.category} />
                                    <span className="assignment-resource-text">
                                      <span className="assignment-resource-title-line">
                                        <strong>{asset.name}</strong>
                                        {viaGroup && <span className="via-group-pill">自动纳入</span>}
                                      </span>
                                      <small>
                                        {[
                                          kindNames[asset.kind],
                                          asset.category,
                                          sourceLabel(asset),
                                          asset.summary || (asset.slug !== asset.name ? asset.slug : ''),
                                        ]
                                          .filter(Boolean)
                                          .join(' · ')}
                                      </small>
                                    </span>
                                  </label>
                                </div>
                                <div className="assignment-scope" role="cell">
                                  <div className="assignment-scope-row">
                                    <span>{scopeDetails(asset, draftScopes.get(asset.id) || []).join('、')}</span>
                                    {linkRow && (
                                      <span
                                        className={'chip ' + linkRow.action}
                                        title={linkRow.destination || linkRow.reason}
                                      >
                                        {linkRow.action === 'keep' && <CheckCircle2 size={12} />}
                                        {actionLabels[linkRow.action]}
                                      </span>
                                    )}
                                  </div>
                                  {linkRow?.action === 'conflict' && linkRow.reason && (
                                    <small className="conflict-hint">{linkRow.reason}</small>
                                  )}
                                  {!global &&
                                    assignedIds(data.targets[0].assignments, activeTool).includes(
                                      asset.id,
                                    ) &&
                                    linkRow?.action !== 'inherited' && (
                                      <small className="inherited">全局已分配</small>
                                    )}
                                </div>
                              </div>
                            )
                          })}
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          </>
        )}
        <footer className="assignment-footer assignment-status">
          {pending ? (
            <div className="assignment-draft" role="status">
              <span>
                {pendingToolCount} 个工具有未保存的修改。{!global && '保存或放弃后可切换项目。'}
              </span>
              <div className="assignment-draft-actions">
                <button className="link" disabled={busy} onClick={() => setPending(undefined)}>
                  放弃修改
                </button>
                <button className="primary compact" disabled={busy} onClick={handleSaveAndSync}>
                  {busy ? <LoaderCircle className="spin" /> : <Save />}
                  {!global && !project.path ? '保存分配清单' : '保存并同步链接'}
                </button>
              </div>
            </div>
          ) : (
            '切换工具会保留草稿，分组折叠状态会自动跨页记忆。保存时自动为已绑定目录同步软链接。'
          )}
        </footer>
      </section>
      {linkModal.open && (
        <LinkSyncModal
          scopeMode={project.id}
          title={(global ? '全局分配' : project.name) + ' · 链接状态与同步'}
          initialResult={linkModal.result}
          close={() => setLinkModal({ open: false })}
        />
      )}
    </div>
  )
}
