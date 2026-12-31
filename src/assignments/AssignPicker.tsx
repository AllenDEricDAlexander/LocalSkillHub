import { useMemo, useState } from 'react'
import { Folder, Globe2, Sparkles } from 'lucide-react'
import { actionable, actionLabels, assignedIds, hub, linkedToolNames, toolNames, visibleTools, type ActionResult, type Asset, type Assignment, type LinkRow, type Tool, type Workspace } from '../platform/api'
import { assignments, scopeDetails, sourceLabel, type ResourceGroup } from '../library/catalog'
import { FlatToolBar, groupAssignedIds, prioritizeDisplayTools } from '../components/ToolSelect'
import { changedDraftTools, initialDraft, isGroupSubscribed, resolveDraft, sameDraft, type AssignmentDraft } from './assignmentModel'
import { allToolPaths, projectAgentPath, sharedDirectory } from '../platform/toolPaths'
import { useHub } from '../app/state'
import { Alert, DialogButtons, Modal, ResourceIcon, useTask } from '../components/ui'
import { Choice, saveDraft, toggleDraftAssetsForTools, toggleGroupSubscriptionForTools } from './draftHelpers'
import { useT } from '../i18n'

export function AssignPicker({
  ids,
  group,
  close,
}: {
  ids: string[]
  group?: ResourceGroup
  close: () => void
}) {
  const t = useT()
  const { data, refresh, setChecked, preferredTool } = useHub()
  const toolOrder = useMemo(() => visibleTools(data.order), [data.order])
  const { busy, run, error } = useTask()
  const [targets, setTargets] = useState(data.targets)
  const [activeTool, setActiveTool] = useState<Tool>(
    () => toolOrder.find((tool) => tool === preferredTool) ?? toolOrder[0] ?? 'codex',
  )
  const [draft, setDraft] = useState<Record<string, AssignmentDraft>>(() =>
    Object.fromEntries(targets.map((target) => [target.id, initialDraft(target)])),
  )
  const [pendingSync, setPendingSync] = useState<{
    revision: string
    rows: LinkRow[]
    hadUnboundProject?: boolean
  }>()

  const resolvedByTarget = useMemo(
    () =>
      Object.fromEntries(
        targets.map((target) => [target.id, resolveDraft(draft[target.id], data.assets)]),
      ) as Record<string, Assignment>,
    [targets, draft, data.assets],
  )

  const hasSkillSelection = useMemo(() => ids.some((id) => id.startsWith('skill/')), [ids])
  const hasSubagentSelection = useMemo(() => ids.some((id) => id.startsWith('subagent/')), [ids])
  const projectDirsMap = useMemo(() => allToolPaths(data.project_dirs), [data.project_dirs])
  const sharedProjSiblings = useMemo(
    () => sharedDirectory(projectDirsMap, activeTool, data.platform),
    [projectDirsMap, activeTool, data.platform],
  )
  const activeProjectDir = (projectDirsMap[activeTool] ?? '').trim().replace(/[/\\]+$/, '')
  const projectPeerTools = useMemo<Tool[]>(
    () =>
      hasSkillSelection && activeProjectDir
        ? [activeTool, ...sharedProjSiblings]
        : [activeTool],
    [hasSkillSelection, activeProjectDir, activeTool, sharedProjSiblings],
  )
  const sharedDirHint = useMemo(() => {
    if (!activeProjectDir) return ''
    if (sharedProjSiblings.length === 0) {
      return t('项目内写入 {dir}（仅 {tool}）', {
        dir: activeProjectDir,
        tool: toolNames[activeTool],
      })
    }
    const ordered = prioritizeDisplayTools(projectPeerTools)
    const sample = ordered
      .slice(0, 2)
      .map((tool) => toolNames[tool])
      .join('、')
    const suffix = ordered.length > 2 ? t(' 等 {count} 款', { count: ordered.length }) : ''
    return t('项目内共用 {dir}（含 {sample}{suffix}）', {
      dir: activeProjectDir,
      sample,
      suffix,
    })
  }, [activeProjectDir, activeTool, sharedProjSiblings, projectPeerTools, t])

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
            <small>
              {t('作用域 · {scopes}', { scopes: scopeDetails(a, assigned.get(a.id) || []).join('、') })}
            </small>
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
  const changed = targets.filter((target) => !sameDraft(target, draft[target.id]))
  const onlyUnboundProjectsChanged =
    changed.length > 0 && changed.every((item) => item.id !== 'global' && !item.path)
  const compatible = (_tool: Tool) => ids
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
  const existing = targets.map((target) => {
    if (target.id === 'global' || !hasSkillSelection) {
      const targetAssigned = assignedIds(resolvedByTarget[target.id], activeTool)
      return others.filter((a) => targetAssigned.includes(a.id))
    }
    const skillAssigned = groupAssignedIds(resolvedByTarget[target.id], projectPeerTools)
    const subagentAssigned = assignedIds(resolvedByTarget[target.id], activeTool)
    return others.filter((a) =>
      a.kind === 'subagent' ? subagentAssigned.includes(a.id) : skillAssigned.includes(a.id),
    )
  })
  const changedToolsSet = useMemo(
    () => new Set(changed.flatMap((target) => changedDraftTools(target, draft[target.id]))),
    [changed, draft],
  )

  if (pendingSync) {
    const actionableRows = pendingSync.rows.filter(actionable)
    const conflictRows = pendingSync.rows.filter((r) => r.action === 'conflict')
    return (
      <Modal wide title={t('确认接管并同步链接')} close={close} locked={busy}>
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
                await refresh(
                  pendingSync.hadUnboundProject && res.applied > 0
                    ? t('已保存并同步 {count} 项链接（未绑定目录的项目待绑定后同步）', {
                        count: res.applied,
                      })
                    : t('已保存分配并同步 {count} 项本机链接', { count: res.applied }),
                )
              }
              close()
            })
          }}
        >
          <div className="modal-body">
            <p>{t('分配清单已保存。以下位置包含需要接管的原件或路径提示：')}</p>
            {actionableRows.some((r) => r.action === 'adopt') && (
              <Alert>{t('接管会把目标路径已有原件完整备份至 .local/backups/ 后创建软链接。')}</Alert>
            )}
            <div className="confirm-list">
              {pendingSync.rows.map((r) => (
                <div key={r.key}>
                  <strong>
                    {t(actionLabels[r.action])} · {r.name}（{r.target_name}）
                  </strong>
                  <small>
                    {linkedToolNames(r)} · {r.reason}
                  </small>
                  {r.destination && <code>{r.destination}</code>}
                </div>
              ))}
            </div>
            {conflictRows.length > 0 && !actionableRows.length && (
              <small>{t('冲突项已保留原状，请到全局分配或项目管理中检查冲突路径。')}</small>
            )}
            <Alert>{error}</Alert>
          </div>
          {actionableRows.length > 0 ? (
            <DialogButtons
              busy={busy}
              close={close}
              action={t('确认同步 ({count})', { count: actionableRows.length })}
              danger={actionableRows.some((r) => r.action === 'adopt')}
            />
          ) : (
            <footer className="actions">
              <button type="button" className="primary" onClick={close}>
                {t('我知道了')}
              </button>
            </footer>
          )}
        </form>
      </Modal>
    )
  }

  return (
    <Modal
      wide
      title={group ? t('分配资源组 · {title}', { title: group.title }) : t('分配资源')}
      close={close}
      locked={busy}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void run(async () => {
            const changedIds = new Set(changed.map((target) => target.id))
            const hadUnboundProject = changed.some((item) => item.id !== 'global' && !item.path)
            let latest: Workspace | undefined
            try {
              for (const item of changed) {
                const nextDraft = draft[item.id]
                await saveDraft(item, nextDraft)
                setTargets((previous) =>
                  previous.map((target) =>
                    target.id === item.id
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
                if (!res.errors.length && !hasConflict && res.applied > 0) {
                  await refresh(
                    hadUnboundProject
                      ? t('已保存并同步 {count} 项链接（未绑定目录的项目待绑定后同步）', {
                          count: res.applied,
                        })
                      : t('已保存分配并同步 {count} 项本机链接', { count: res.applied }),
                  )
                  close()
                  return
                }
                if (res.errors.length || hasConflict) {
                  latest = await refresh()
                }
              }
              if ((hasAdopt || hasConflict) && latest) {
                const nextAffected = latest.plan.filter(
                  (r) => changedIds.has(r.target_id) && (actionable(r) || r.action === 'conflict'),
                )
                if (nextAffected.length) {
                  setPendingSync({
                    revision: latest.revision,
                    rows: nextAffected,
                    hadUnboundProject,
                  })
                  return
                }
              }
            }
            await refresh(
              hadUnboundProject
                ? t('分配清单已保存（绑定项目目录后即可同步链接）')
                : t('分配清单已保存'),
            )
            close()
          })
        }}
      >
        <div className="modal-body assignment-picker">
          {selectedAssets.length === 1 ? (
            identity
          ) : (
            <details>
              <summary>{t('已选 {count} 项资源，查看来源与作用域', { count: ids.length })}</summary>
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
              ariaLabel={t('选择分配工具')}
              countOf={(tool) => {
                const toolDir = (projectDirsMap[tool] ?? '').trim().replace(/[/\\]+$/, '')
                const peers: Tool[] =
                  hasSkillSelection && toolDir
                    ? [tool, ...sharedDirectory(projectDirsMap, tool, data.platform)]
                    : [tool]
                return targets.reduce((sum, target) => {
                  if (target.id === 'global' || !hasSkillSelection) {
                    const directToolAssigned = assignedIds(resolvedByTarget[target.id], tool)
                    return (
                      sum + compatible(tool).filter((id) => directToolAssigned.includes(id)).length
                    )
                  }
                  if (!group && hasSubagentSelection) {
                    const skillAssigned = groupAssignedIds(resolvedByTarget[target.id], peers)
                    const subagentAssigned = assignedIds(resolvedByTarget[target.id], tool)
                    return (
                      sum +
                      compatible(tool).filter((id) =>
                        id.startsWith('subagent/')
                          ? subagentAssigned.includes(id)
                          : skillAssigned.includes(id),
                      ).length
                    )
                  }
                  const targetAssigned = groupAssignedIds(resolvedByTarget[target.id], peers)
                  return sum + compatible(tool).filter((id) => targetAssigned.includes(id)).length
                }, 0)
              }}
            />
            {changed.length > 0 && (
              <small role="status">
                {t('待保存 · {count} 个作用域', { count: changed.length })}
              </small>
            )}
          </div>
          {(severalVersions || existing.some((items) => items.length)) && (
            <div className="version-note" role="status">
              {severalVersions
                ? t('已选资源中有同名资源。')
                : t('保存会保留已有的同名资源。')}
              {t('同名资源指向同一路径时会产生链接冲突。')}
            </div>
          )}
          <div className="table-panel picker-targets" tabIndex={0} role="region" aria-label={t('分配作用域')}>
            <div className="assign-row head">
              <span>{t('作用域 · 共 {count} 个', { count: targets.length })}</span>
              <span>
                {t('{tool} · {count} 项可分配', {
                  tool: toolNames[activeTool],
                  count: allowed.length,
                })}
              </span>
            </div>
            {targets.map((target, index) => {
              const targetTools: readonly Tool[] =
                target.id === 'global' ? [activeTool] : projectPeerTools
              const isMixedDirectProject =
                !group && target.id !== 'global' && hasSkillSelection && hasSubagentSelection
              const count = isMixedDirectProject
                ? allowed.filter((id) =>
                    id.startsWith('subagent/')
                      ? assignedIds(resolvedByTarget[target.id], activeTool).includes(id)
                      : groupAssignedIds(resolvedByTarget[target.id], projectPeerTools).includes(id),
                  ).length
                : (() => {
                    const effectiveAssigned =
                      target.id === 'global'
                        ? assignedIds(resolvedByTarget[target.id], activeTool)
                        : groupAssignedIds(resolvedByTarget[target.id], targetTools)
                    return allowed.filter((id) => effectiveAssigned.includes(id)).length
                  })()
              const subscribed = group
                ? targetTools.some((tool) => isGroupSubscribed(draft[target.id], tool, group.key))
                : false
              return (
                <div className="assign-row" key={target.id}>
                  <div className="identity">
                    {target.id === 'global' ? <Globe2 /> : <Folder />}
                    <div className="row-wrap">
                      <strong>{target.name}</strong>
                      {target.id !== 'global' && !target.path && <small>{t('待绑定')}</small>}
                      {!(target.id === 'global' ? data.homes[activeTool] : data.project_dirs?.[activeTool]) && (
                        <small>{t('待配置工具路径')}</small>
                      )}
                      {target.id !== 'global' && sharedDirHint && allowed.some((id) => id.startsWith('skill/')) && (
                        <small className="picker-shared-dir-note">{sharedDirHint}</small>
                      )}
                      {target.id !== 'global' &&
                        !allowed.some((id) => id.startsWith('skill/')) &&
                        allowed.some((id) => id.startsWith('subagent/')) && (
                          <small className="picker-shared-dir-note">
                            {t('项目内写入 {dir}（仅 {tool}）', {
                              dir: projectAgentPath(activeTool),
                              tool: toolNames[activeTool],
                            })}
                          </small>
                        )}
                      {existing[index].length > 0 && (
                        <small className="assigned-version">
                          {t('已有同名资源 · {items}', {
                            items: existing[index]
                              .map((a) => (a.upstream ? a.upstream.channel + ' (' + a.slug + ')' : a.slug))
                              .join('、'),
                          })}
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
                        aria-label={t('自动纳入分组（新增成员自动同步） · {name}', { name: target.name })}
                        title={t('自动纳入分组（新增成员自动同步）')}
                        onClick={() =>
                          setDraft((previous) => ({
                            ...previous,
                            [target.id]: toggleGroupSubscriptionForTools(
                              previous[target.id],
                              targetTools,
                              group.key,
                              data.assets,
                            ),
                          }))
                        }
                      >
                        <Sparkles />
                        {subscribed ? t('已自动纳入') : t('自动纳入')}
                      </button>
                    )}
                    <Choice
                      label={t('{count} / {total} 项', { count, total: allowed.length })}
                      accessibleLabel={t('{tool} · 分配至{target}', {
                        tool: toolNames[activeTool],
                        target: target.name,
                      })}
                      disabled={!allowed.length || busy}
                      checked={count > 0 && count === allowed.length}
                      partial={count > 0 && count < allowed.length}
                      onChange={(v) =>
                        setDraft((previous) => {
                          const current = previous[target.id]
                          if (isMixedDirectProject) {
                            const skillIds = allowed.filter((id) => !id.startsWith('subagent/'))
                            const subagentIds = allowed.filter((id) => id.startsWith('subagent/'))
                            const afterSkills = toggleDraftAssetsForTools(
                              current,
                              projectPeerTools,
                              skillIds,
                              v,
                              data.assets,
                            )
                            return {
                              ...previous,
                              [target.id]: toggleDraftAssetsForTools(
                                afterSkills,
                                [activeTool],
                                subagentIds,
                                v,
                                data.assets,
                              ),
                            }
                          }
                          return {
                            ...previous,
                            [target.id]: toggleDraftAssetsForTools(
                              current,
                              targetTools,
                              allowed,
                              v,
                              data.assets,
                              group?.key,
                            ),
                          }
                        })
                      }
                    />
                  </div>
                </div>
              )
            })}
          </div>
          {ids.some((id) => id.startsWith('subagent/')) && (
            <small>{t('Subagent 会自动转换为各工具原生 Agent 定义格式并创建链接（.md / .agent.md / .toml）。')}</small>
          )}
          <Alert>{error}</Alert>
        </div>
        <DialogButtons
          busy={busy}
          close={close}
          action={onlyUnboundProjectsChanged ? t('保存分配') : t('保存并同步')}
          disabled={!changed.length}
        />
      </form>
    </Modal>
  )
}

