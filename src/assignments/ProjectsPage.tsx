import { useMemo, useState } from 'react'
import { Cpu, Folder, FolderOpen, FolderPlus, Link2Off, LoaderCircle, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { actionable, assignedIds, hub, pickPath, toolNames, tools, type ActionResult, type Project } from '../platform/api'
import { groupAssignedIds, projectDirGroups } from '../components/ToolSelect'
import { useHub } from '../app/state'
import { Alert, DialogButtons, Empty, Modal, PathField, SearchBox, useTask } from '../components/ui'
import { LinkSyncModal, scopedPlanRows } from './LinkSyncModal'
import { DeviceBindingsModal, formatOtherDeviceRef, getOtherDeviceProjectRefs } from './DeviceBindingsModal'
import { Assignments } from './AssignmentsWorkbench'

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
  const otherDeviceRefs = useMemo(
    () =>
      existing
        ? getOtherDeviceProjectRefs(existing.id, data.devices, data.current_device?.id)
        : [],
    [existing, data.devices, data.current_device?.id],
  )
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
              const trimmedPath = path.trim() || null
              const projRes = await hub<{ id?: string; applied?: number }>(
                existing ? 'project_edit' : 'project_create',
                {
                  id,
                  name: name.trim() || id,
                  path: trimmedPath,
                },
              )
              if ((projRes?.applied || 0) > 0) {
                await refresh(`项目配置已保存，并按本机 MAC 自动同步 ${projRes.applied} 条软连接`)
                close()
                if (!existing || navigateOnSave) go('projects', id)
                return
              }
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
                label={
                  data.current_device
                    ? `本机项目目录 · 当前设备 MAC (${data.current_device.mac} · ${data.current_device.platform})`
                    : '本机项目目录'
                }
                value={path}
                onChange={setPath}
                disabled={busy}
                placeholder={
                  data.platform === 'Windows' ? 'C:\\Projects\\my-project' : '~/Projects/my-project'
                }
                hint={
                  data.current_device
                    ? `路径按当前设备 MAC (${data.current_device.mac} · ${data.current_device.platform}) 记录在 targets/devices.toml 并随 Git 同步；换设备后独立绑定本机路径并自动同步软连接。`
                    : '路径仅保存在本机。绑定目录后，保存分配即可自动创建或清理工具软链接。'
                }
              />
              {otherDeviceRefs.length > 0 && (
                <div className="wb-device-ref-callout" role="note">
                  {otherDeviceRefs.map((ref) => (
                    <small key={ref.deviceId}>{formatOtherDeviceRef(ref)}</small>
                  ))}
                </div>
              )}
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
  const [deviceModalOpen, setDeviceModalOpen] = useState(false)
  const [projectQuery, setProjectQuery] = useState('')
  const unboundCount = useMemo(() => projects.filter((p) => !p.path).length, [projects])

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

  function batchMatchLocalDirectories() {
    if (busy) return
    void run(async () => {
      const parentDir = await pickPath('folder')
      if (!parentDir) return
      const res = await hub<{ matched: Record<string, string>; applied: number }>(
        'device_scan_projects',
        { parent_dir: parentDir },
      )
      const matchedCount = Object.keys(res?.matched || {}).length
      const latest = await refresh()
      let synced = res?.applied || 0
      if (synced === 0 && matchedCount > 0 && latest) {
        const hasAdopt = latest.plan.some((r) => r.action === 'adopt')
        const safeRows = latest.plan.filter(
          (r) => r.action === 'create' || r.action === 'relink' || r.action === 'remove',
        )
        if (safeRows.length > 0 && !hasAdopt) {
          const applyRes = await hub<ActionResult>('apply', {
            revision: latest.revision,
            keys: safeRows.map((r) => r.key),
          })
          synced = applyRes.applied
        }
      }
      if (matchedCount === 0) {
        await refresh('所选父目录下未找到同名项目文件夹，请单独绑定路径')
      } else if (synced > 0) {
        await refresh(`已批量匹配 ${matchedCount} 个本机项目目录，并自动同步 ${synced} 条软连接`)
      } else {
        await refresh(`已批量匹配 ${matchedCount} 个本机项目目录`)
      }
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
              {data.current_device && (
                <button
                  type="button"
                  className="wb-device-pill"
                  disabled={busy}
                  onClick={() => setDeviceModalOpen(true)}
                  title={`点击管理多设备 MAC 路径绑定（当前设备 ${data.current_device.name} · ${data.current_device.platform} · MAC ${data.current_device.mac}，通过 targets/devices.toml 自动同步）`}
                >
                  <Cpu aria-hidden="true" />
                  <span>本机 {data.current_device.name}</span>
                  <i className="wb-sep" aria-hidden="true">
                    ·
                  </i>
                  <code className="wb-device-pill-mac">MAC {data.current_device.mac}</code>
                  {(data.devices?.length || 0) > 1 && (
                    <>
                      <i className="wb-sep" aria-hidden="true">
                        ·
                      </i>
                      <span>{data.devices!.length} 台设备</span>
                    </>
                  )}
                </button>
              )}
            </div>
            <div className="wb-topbar-actions">
              {projects.length > 0 && (
                <SearchBox
                  value={projectQuery}
                  set={setProjectQuery}
                  placeholder="搜索项目、目录、兼容工具或资源…"
                />
              )}
              {unboundCount > 0 && (
                <button
                  type="button"
                  className="compact wb-batch-match-btn"
                  disabled={busy}
                  onClick={batchMatchLocalDirectories}
                  title={`选择公共父目录，自动匹配 ${unboundCount} 个未绑定项目的本机目录并自动同步软连接`}
                >
                  {busy ? <LoaderCircle className="spin" /> : <FolderOpen />}
                  批量匹配本机目录
                  <span className="wb-badge-num">{unboundCount}</span>
                </button>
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
                    const otherDeviceRefs = !t.path
                      ? getOtherDeviceProjectRefs(t.id, data.devices, data.current_device?.id)
                      : []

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
                            <code
                              className="wb-mono-path"
                              dir="ltr"
                              title={
                                data.current_device
                                  ? `${t.path}（当前设备 MAC: ${data.current_device.mac} · ${data.current_device.platform} · targets/devices.toml）`
                                  : t.path
                              }
                            >
                              {t.path}
                            </code>
                          ) : (
                            <div className="wb-proj-unbound-stack">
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
                              {otherDeviceRefs.length > 0 && (
                                <small
                                  className="wb-other-device-ref"
                                  title={formatOtherDeviceRef(otherDeviceRefs[0])}
                                >
                                  {formatOtherDeviceRef(otherDeviceRefs[0])}
                                </small>
                              )}
                            </div>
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
                  description="换个项目名称、目录路径、兼容工具（如 Antigravity / Codex）或已用资源关键词试试。"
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
      {deviceModalOpen && <DeviceBindingsModal close={() => setDeviceModalOpen(false)} />}
    </>
  )
}

