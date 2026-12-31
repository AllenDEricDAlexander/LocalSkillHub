import { useMemo, useState } from 'react'
import { Cpu, Folder, FolderOpen, FolderPlus, Link2Off, LoaderCircle, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { actionable, assignedIds, hub, orderedTools, pickPath, toolNames, tools, type ActionResult, type Project } from '../platform/api'
import { projectAgentPath } from '../platform/toolPaths'
import { groupAssignedIds, projectDirGroups } from '../components/ToolSelect'
import { useHub } from '../app/state'
import { Alert, DialogButtons, Empty, Modal, PathField, SearchBox, useTask } from '../components/ui'
import { LinkSyncModal, scopedPlanRows } from './LinkSyncModal'
import { DeviceBindingsModal, formatOtherDeviceRef, getOtherDeviceProjectRefs } from './DeviceBindingsModal'
import { Assignments } from './AssignmentsWorkbench'
import { useT } from '../i18n'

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
  const t = useT()
  const { refresh, notify, go, data, target, setBeforeNavigate } = useHub()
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
    <Modal title={confirm ? t('移除项目') : existing ? t('编辑项目') : t('新建项目')} close={close} locked={busy}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void run(async () => {
            if (confirm) {
              await hub('project_remove', { key: id })
              await refresh(t('已移除项目配置'))
              close()
              if (target === id) {
                setBeforeNavigate?.(undefined)
                go('projects')
              }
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
              const targetId = projRes?.id || id
              if ((projRes?.applied || 0) > 0) {
                await refresh(
                  t('项目配置已保存，并按本机 MAC 自动同步 {applied} 条软连接', {
                    applied: projRes.applied || 0,
                  }),
                )
                close()
                if (!existing || navigateOnSave) go('projects', targetId)
                return
              }
              if (trimmedPath) {
                const latest = await refresh()
                if (latest) {
                  const projectRows = latest.plan.filter((r) => r.target_id === targetId)
                  const hasAdopt = projectRows.some((r) => r.action === 'adopt')
                  const safeRows = projectRows.filter(
                    (r) => r.action === 'create' || r.action === 'relink' || r.action === 'remove',
                  )
                  if (safeRows.length > 0 && !hasAdopt) {
                    const applyRes = await hub<ActionResult>('apply', {
                      revision: latest.revision,
                      keys: safeRows.map((r) => r.key),
                    })
                    if (applyRes.applied > 0) {
                      await refresh(
                        t('项目配置已保存，并按本机 MAC 自动同步 {applied} 条软连接', {
                          applied: applyRes.applied,
                        }),
                      )
                      close()
                      if (!existing || navigateOnSave) go('projects', targetId)
                      return
                    }
                    if (applyRes.errors.length > 0) {
                      await refresh(t('项目配置已保存'))
                      close()
                      if (!existing || navigateOnSave) go('projects', targetId)
                      return
                    }
                  }
                }
                notify(t('项目配置已保存'))
                close()
                if (!existing || navigateOnSave) go('projects', targetId)
                return
              }
              await refresh(t('项目配置已保存'))
              close()
              if (!existing || navigateOnSave) go('projects', targetId)
            }
          })
        }}
      >
        <div className="modal-body">
          {confirm ? (
            <p>
              {t('移除「{name}」的分配配置与本机目录绑定（原项目目录内文件不受影响）。若仍有受管软链接，请先取消分配并同步清理。', {
                name: existing?.name || '',
              })}
            </p>
          ) : (
            <>
              <div className="fields">
                <label>
                  {t('项目 ID')}
                  <input
                    required
                    maxLength={64}
                    pattern="[a-zA-Z0-9][a-zA-Z0-9._\-]*"
                    disabled={!!existing}
                    value={id}
                    autoFocus={!existing}
                    onChange={(e) => setId(e.target.value)}
                    placeholder={t('例如 my-project')}
                  />
                </label>
                <label>
                  {t('显示名称')}
                  <input
                    value={name}
                    maxLength={128}
                    onChange={(e) => setName(e.target.value)}
                    placeholder={t('默认使用项目 ID')}
                  />
                </label>
              </div>
              <PathField
                label={
                  data.current_device
                    ? t('本机项目目录 · 当前设备 MAC ({mac} · {platform})', {
                        mac: data.current_device.mac,
                        platform: data.current_device.platform,
                      })
                    : t('本机项目目录')
                }
                value={path}
                onChange={setPath}
                disabled={busy}
                placeholder={
                  data.platform === 'Windows' ? 'C:\\Projects\\my-project' : '~/Projects/my-project'
                }
                hint={
                  data.current_device
                    ? t('路径按当前设备 MAC ({mac} · {platform}) 记录在 targets/devices.toml 并随 Git 同步；换设备后独立绑定本机路径并自动同步软连接。', {
                        mac: data.current_device.mac,
                        platform: data.current_device.platform,
                      })
                    : t('路径仅保存在本机。绑定目录后，保存分配即可自动创建或清理工具软链接。')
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
                  {t('移除项目')}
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
          action={confirm ? t('确认移除') : existing ? t('保存修改') : t('新建项目')}
        />
      </form>
    </Modal>
  )
}

export function Projects() {
  const t = useT()
  const { data, go, target, refresh } = useHub()
  const { busy, error, run } = useTask()
  const projects = data.targets.slice(1)
  const active = projects.find((project) => project.id === target)
  const [dialog, setDialog] = useState<{
    mode: 'create' | 'edit' | 'delete'
    project?: Project
    stayInList?: boolean
  }>()
  const [linkModal, setLinkModal] = useState<{
    open: boolean
    scope: string
    projectName?: string
    result?: ActionResult
  }>({ open: false, scope: 'projects' })
  const [deviceModalOpen, setDeviceModalOpen] = useState(false)
  const [projectQuery, setProjectQuery] = useState('')
  const unboundCount = useMemo(() => projects.filter((p) => !p.path).length, [projects])

  const allToolsOrdered = useMemo(() => orderedTools(data.order), [data.order])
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
    () => projectPlanRows.filter((r) => r.action === 'keep').length,
    [projectPlanRows],
  )
  const inheritedAll = useMemo(
    () => projectPlanRows.filter((r) => r.action === 'inherited').length,
    [projectPlanRows],
  )
  const totalAssignedAcrossProjects = useMemo(
    () =>
      projects.reduce(
        (sum, p) => sum + new Set(tools.flatMap((tool) => assignedIds(p.assignments, tool))).size,
        0,
      ),
    [projects],
  )
  const assetById = useMemo(() => new Map(data.assets.map((a) => [a.id, a])), [data.assets])

  const filteredProjects = useMemo(() => {
    const q = projectQuery.trim().toLowerCase()
    if (!q) return projects
    return projects.filter((p) => {
      const ids = [...new Set(tools.flatMap((tool) => assignedIds(p.assignments, tool)))]
      const skillNames = ids.map((id) => assetById.get(id)?.name || id).join(' ')
      const activeGroupsSearch = dirGroups
        .filter((g) =>
          groupAssignedIds(p.assignments, g.tools).some((id) => !id.startsWith('subagent/')),
        )
        .map((g) => `${g.dir} ${g.fullToolsList} ${g.tools.join(' ')}`)
        .join(' ')
      const activeSubagentsSearch = allToolsOrdered
        .filter((tool) =>
          assignedIds(p.assignments, tool).some((id) => id.startsWith('subagent/')),
        )
        .map((tool) => `${projectAgentPath(tool)} ${toolNames[tool]} ${tool}`)
        .join(' ')
      return `${p.name} ${p.id} ${p.path || ''} ${skillNames} ${activeGroupsSearch} ${activeSubagentsSearch}`
        .toLowerCase()
        .includes(q)
    })
  }, [projects, projectQuery, assetById, dirGroups, allToolsOrdered])

  function quickSyncAllProjects() {
    if (!pendingAll.length) return
    if (pendingAll.some((r) => r.action === 'adopt')) {
      setLinkModal({ open: true, scope: 'projects' })
      return
    }
    void run(async () => {
      const res = await hub<ActionResult>('apply', {
        revision: data.revision,
        keys: pendingAll.map((r) => r.key),
      })
      if (res.errors.length) {
        await refresh()
        setLinkModal({ open: true, scope: 'projects', result: res })
        return
      }
      await refresh(t('已同步 {count} 项项目链接', { count: res.applied }))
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
        await refresh(t('所选父目录下未找到同名项目文件夹，请单独绑定路径'))
      } else if (synced > 0) {
        await refresh(
          t('已批量匹配 {matched} 个本机项目目录，并自动同步 {synced} 条软连接', {
            matched: matchedCount,
            synced,
          }),
        )
      } else {
        await refresh(t('已批量匹配 {matched} 个本机项目目录', { matched: matchedCount }))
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
              <h1>{t('项目管理')}</h1>
              <div className="wb-inline-metrics" aria-label={t('项目概览统计')}>
                <span>
                  <strong>{projects.length}</strong> {t('个项目')}
                </span>
                <i className="wb-sep" aria-hidden="true">
                  ·
                </i>
                <span>
                  {t('已分配')} <strong>{totalAssignedAcrossProjects}</strong> {t('项')}
                </span>
                <i className="wb-sep" aria-hidden="true">
                  ·
                </i>
                <span className={pendingAll.length > 0 ? 'is-accent' : undefined}>
                  {t('待同步')} <strong>{pendingAll.length}</strong> {t('项')}
                </span>
                {conflictAll.length > 0 && (
                  <>
                    <i className="wb-sep" aria-hidden="true">
                      ·
                    </i>
                    <span className="is-danger">
                      {t('冲突')} <strong>{conflictAll.length}</strong> {t('项')}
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
                  title={t('点击管理多设备 MAC 路径绑定（当前设备 {name} · {platform} · MAC {mac}，通过 targets/devices.toml 自动同步）', {
                    name: data.current_device.name,
                    platform: data.current_device.platform,
                    mac: data.current_device.mac,
                  })}
                >
                  <Cpu aria-hidden="true" />
                  <span>{t('本机 {name}', { name: data.current_device.name })}</span>
                  <i className="wb-sep" aria-hidden="true">
                    ·
                  </i>
                  <code className="wb-device-pill-mac">MAC {data.current_device.mac}</code>
                  {(data.devices?.length || 0) > 1 && (
                    <>
                      <i className="wb-sep" aria-hidden="true">
                        ·
                      </i>
                      <span>{t('{count} 台设备', { count: data.devices!.length })}</span>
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
                  placeholder={t('搜索项目、目录、兼容工具或资源…')}
                />
              )}
              {unboundCount > 0 && (
                <button
                  type="button"
                  className="compact wb-batch-match-btn"
                  disabled={busy}
                  onClick={batchMatchLocalDirectories}
                  title={t('选择公共父目录，自动匹配 {count} 个未绑定项目的本机目录并自动同步软连接', {
                    count: unboundCount,
                  })}
                >
                  {busy ? <LoaderCircle className="spin" /> : <FolderOpen />}
                  {t('批量匹配本机目录')}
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
                onClick={() => setLinkModal({ open: true, scope: 'projects' })}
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
                {conflictAll.length === 0 &&
                pendingAll.length === 0 &&
                keptAll === 0 &&
                inheritedAll > 0
                  ? t('继承全局')
                  : t('链接状态')}
                {conflictAll.length > 0 ? (
                  <span className="wb-badge-num danger">{conflictAll.length}</span>
                ) : pendingAll.length > 0 ? (
                  <span className="wb-badge-num">{pendingAll.length}</span>
                ) : keptAll > 0 ? (
                  <span className="wb-badge-num quiet">{keptAll}</span>
                ) : (
                  inheritedAll > 0 && <span className="wb-badge-num quiet">{inheritedAll}</span>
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
                  {t('一键同步 ({count})', { count: pendingAll.length })}
                </button>
              )}
              <button
                type="button"
                className="primary compact"
                onClick={() => setDialog({ mode: 'create' })}
              >
                <Plus />
                {t('新建项目')}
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
                <div className="wb-proj-table" role="table" aria-label={t('项目列表')}>
                  <div className="wb-proj-head" role="row">
                    <span role="columnheader">{t('项目名称')}</span>
                    <span role="columnheader">{t('本机目录')}</span>
                    <span role="columnheader">{t('生效目录与兼容工具')}</span>
                    <span role="columnheader" className="num">
                      {t('已分配')}
                    </span>
                    <span role="columnheader">{t('链接状态')}</span>
                    <span role="columnheader" className="act">
                      {t('操作')}
                    </span>
                  </div>
                  {filteredProjects.map((proj) => {
                    const uniqueIds = [
                      ...new Set(tools.flatMap((key) => assignedIds(proj.assignments, key))),
                    ]
                    const pRows = data.plan.filter((r) => r.target_id === proj.id)
                    const pPending = pRows.filter(actionable).length
                    const pConflict = pRows.filter((r) => r.action === 'conflict').length
                    const pKeep = pRows.filter((r) => r.action === 'keep').length
                    const pInherited = pRows.filter((r) => r.action === 'inherited').length
                    const activeSkillDirEntries = dirGroups
                      .map((group) => {
                        const skillCount = groupAssignedIds(proj.assignments, group.tools).filter(
                          (id) => !id.startsWith('subagent/'),
                        ).length
                        return {
                          group,
                          count: skillCount,
                        }
                      })
                      .filter((item) => item.count > 0)
                    const activeSubagentEntries = allToolsOrdered
                      .map((tool) => {
                        const count = assignedIds(proj.assignments, tool).filter((id) =>
                          id.startsWith('subagent/'),
                        ).length
                        return {
                          tool,
                          dirText: projectAgentPath(tool),
                          count,
                        }
                      })
                      .filter((item) => item.count > 0)
                    const subGroupCount = new Set(
                      tools.flatMap((key) => assignedIds(proj.group_assignments || {}, key)),
                    ).size
                    const otherDeviceRefs = !proj.path
                      ? getOtherDeviceProjectRefs(proj.id, data.devices, data.current_device?.id)
                      : []

                    return (
                      <div
                        className="wb-proj-row"
                        role="row"
                        key={proj.id}
                        onClick={() => go('projects', proj.id)}
                      >
                        <div className="wb-proj-cell-name" role="cell">
                          <Folder className="wb-proj-icon" aria-hidden="true" />
                          <div className="wb-proj-name-text">
                            <a
                              href={'#/projects/' + proj.id}
                              className="wb-proj-link"
                              onClick={(e) => e.stopPropagation()}
                            >
                              {proj.name}
                            </a>
                            {proj.name !== proj.id && <code className="wb-proj-slug">{proj.id}</code>}
                          </div>
                        </div>

                        <div className="wb-proj-cell-path" role="cell">
                          {proj.path ? (
                            <code
                              className="wb-mono-path"
                              dir="ltr"
                              title={
                                data.current_device
                                  ? t('{path}（当前设备 MAC: {mac} · {platform} · targets/devices.toml）', {
                                      path: proj.path,
                                      mac: data.current_device.mac,
                                      platform: data.current_device.platform,
                                    })
                                  : proj.path
                              }
                            >
                              {proj.path}
                            </code>
                          ) : (
                            <div className="wb-proj-unbound-stack">
                              <button
                                type="button"
                                className="wb-bind-trigger"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  setDialog({ mode: 'edit', project: proj, stayInList: true })
                                }}
                              >
                                <Link2Off />
                                {t('绑定目录')}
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
                          {activeSkillDirEntries.length > 0 || activeSubagentEntries.length > 0 ? (
                            <div className="wb-proj-dir-list">
                              {activeSkillDirEntries.map(({ group, count }) => {
                                const dirText = group.dir || t('待配置目录')
                                const compatText = group.isShared
                                  ? t('通用（{tools}）· {count} 项', {
                                      tools: group.shortToolsHint,
                                      count,
                                    })
                                  : t('{tool} · {count} 项', {
                                      tool: toolNames[group.primaryTool],
                                      count,
                                    })
                                const hoverTitle = group.isShared
                                  ? t('{dir} 通用目录：同时兼容 {tools} · 共 {count} 项', {
                                      dir: dirText,
                                      tools: group.fullToolsList,
                                      count,
                                    })
                                  : t('{dir}：{tools} · {count} 项', {
                                      dir: dirText,
                                      tools: group.fullToolsList,
                                      count,
                                    })
                                return (
                                  <span
                                    key={'skill:' + group.key}
                                    className="wb-proj-dir-item"
                                    title={hoverTitle}
                                  >
                                    <code className="wb-proj-dir-code">{dirText}</code>
                                    <span className="wb-proj-dir-meta">{compatText}</span>
                                  </span>
                                )
                              })}
                              {activeSubagentEntries.map(({ tool, dirText, count }) => {
                                const compatText = t('{tool} · {count} 项', {
                                  tool: toolNames[tool],
                                  count,
                                })
                                const hoverTitle = t('{dir}：{tools} · {count} 项', {
                                  dir: dirText,
                                  tools: toolNames[tool],
                                  count,
                                })
                                return (
                                  <span
                                    key={'subagent:' + tool}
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
                                  {t('+{count} 组自动纳入', { count: subGroupCount })}
                                </span>
                              )}
                            </div>
                          ) : subGroupCount > 0 ? (
                            <span className="wb-subtle-tag is-auto">
                              {t('自动纳入 {count} 组', { count: subGroupCount })}
                            </span>
                          ) : (
                            <span className="wb-faint-dash">{t('未分配')}</span>
                          )}
                        </div>

                        <div className="wb-proj-cell-count num" role="cell">
                          <strong className={uniqueIds.length === 0 ? 'is-zero' : undefined}>
                            {uniqueIds.length}
                          </strong>
                          <span>{t('项')}</span>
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
                                  scope: proj.id,
                                  projectName: proj.name,
                                })
                              }}
                            >
                              <i className="wb-dot red" aria-hidden="true" />
                              {t('{count} 项冲突', { count: pConflict })}
                            </button>
                          ) : pPending > 0 ? (
                            <button
                              type="button"
                              className="wb-status-badge create is-clickable"
                              onClick={(e) => {
                                e.stopPropagation()
                                setLinkModal({
                                  open: true,
                                  scope: proj.id,
                                  projectName: proj.name,
                                })
                              }}
                            >
                              <i className="wb-dot blue" aria-hidden="true" />
                              {t('{count} 项待同步', { count: pPending })}
                            </button>
                          ) : !proj.path && uniqueIds.length > 0 ? (
                            <span className="wb-status-inline">
                              <i className="wb-dot gold" aria-hidden="true" />
                              {t('待绑定目录')}
                            </span>
                          ) : pKeep > 0 ? (
                            <span className="wb-status-inline is-synced">
                              <i className="wb-dot green" aria-hidden="true" />
                              {t('已同步')}
                            </span>
                          ) : pInherited > 0 ? (
                            <span className="wb-status-inline">
                              <i className="wb-dot muted" aria-hidden="true" />
                              {t('继承全局')}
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
                            title={t('编辑项目')}
                            aria-label={t('编辑项目 {name}', { name: proj.name })}
                            onClick={() =>
                              setDialog({ mode: 'edit', project: proj, stayInList: true })
                            }
                          >
                            <Pencil />
                          </button>
                          <button
                            type="button"
                            className="icon-btn small wb-icon-danger"
                            title={t('移除项目')}
                            aria-label={t('移除项目 {name}', { name: proj.name })}
                            onClick={() =>
                              setDialog({ mode: 'delete', project: proj, stayInList: true })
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
                  title={t('没有匹配的项目')}
                  description={t('换个项目名称、目录路径、兼容工具（如 Antigravity / Codex）或已用资源关键词试试。')}
                >
                  <button type="button" onClick={() => setProjectQuery('')}>
                    {t('清除搜索')}
                  </button>
                </Empty>
              )
            ) : (
              <Empty
                icon={<FolderPlus />}
                title={t('还没有项目')}
                description={t('新建项目以按生效目录（如通用的 .agents/skills 或独立的 .claude/skills）管理项目级 Skill 与软链接。')}
              >
                <button
                  type="button"
                  className="primary"
                  onClick={() => setDialog({ mode: 'create' })}
                >
                  <Plus />
                  {t('新建项目')}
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
          title={
            linkModal.projectName
              ? t('{name} · 链接状态与同步', { name: linkModal.projectName })
              : t('项目链接状态与同步')
          }
          initialResult={linkModal.result}
          close={() => setLinkModal((prev) => ({ ...prev, open: false }))}
        />
      )}
      {deviceModalOpen && <DeviceBindingsModal close={() => setDeviceModalOpen(false)} />}
    </>
  )
}

