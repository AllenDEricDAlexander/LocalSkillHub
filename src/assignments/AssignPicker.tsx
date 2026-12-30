import { useMemo, useState } from 'react'
import { Folder, Globe2, Sparkles } from 'lucide-react'
import { actionable, actionLabels, assignedIds, hub, linkedToolNames, toolNames, visibleTools, type ActionResult, type Asset, type Assignment, type LinkRow, type Tool, type Workspace } from '../platform/api'
import { assignments, scopeDetails, sourceLabel, type ResourceGroup } from '../library/catalog'
import { FlatToolBar, groupAssignedIds, prioritizeDisplayTools } from '../components/ToolSelect'
import { changedDraftTools, initialDraft, isGroupSubscribed, resolveDraft, sameDraft, type AssignmentDraft } from './assignmentModel'
import { allToolPaths, sharedDirectory } from '../platform/toolPaths'
import { useHub } from '../app/state'
import { Alert, DialogButtons, Modal, ResourceIcon, useTask } from '../components/ui'
import { Choice, saveDraft, toggleDraftAssetsForTools, toggleGroupSubscriptionForTools } from './draftHelpers'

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
  const toolOrder = useMemo(() => {
    const vis = visibleTools(data.order)
    // If assigning a Codex Subagent when Codex happens to be hidden, still include Codex so it can be assigned.
    if (ids.some((id) => id.startsWith('subagent/')) && !vis.includes('codex')) {
      return [...vis, 'codex' as Tool]
    }
    return vis
  }, [data.order, ids])
  const { busy, run, error } = useTask()
  const [targets, setTargets] = useState(data.targets)
  const [activeTool, setActiveTool] = useState<Tool>(() => {
    const firstCompat = toolOrder.find((t) =>
      t === 'codex' ? ids.length > 0 : ids.some((id) => id.startsWith('skill/')),
    )
    return firstCompat ?? 'codex'
  })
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
    () => toolOrder.filter((tool) => compatible(tool).length > 0),
    [ids, toolOrder],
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

