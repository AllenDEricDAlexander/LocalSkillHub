import { useState } from 'react'
import {
  ArrowRight,
  ChevronRight,
  Folder,
  FolderPlus,
  Globe2,
  Link2,
  Pencil,
  Plus,
  Save,
  Trash2,
} from 'lucide-react'
import {
  assignedIds, hub, kindNames, normalizeAssignment, supportsKind, toolNames, tools,
  type Assignment, type Project, type Tool,
} from './api'
import {
  assignments,
  categories,
  matchesUpstream,
  scopeDetails,
  sourceLabel,
  textMatch,
  upstreamOptions,
} from './catalog'
import { UpstreamFilter } from './UpstreamFilter'
import { ToolSelect } from './ToolSelect'
import { changedTools, sameAssignment, updateAssignment } from './assignmentModel'
import { globalResourcePath } from './toolPaths'
import { useHub } from './state'
import { Alert, DialogButtons, Empty, Modal, PathField, ResourceIcon, SearchBox, Select, useTask } from './ui'

function save(project: Project, value: Assignment) {
  return hub('assign', { key: project.id, ...normalizeAssignment(value), previous: normalizeAssignment(project.assignments) })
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
    <label
      className={'tool-choice' + (disabled ? ' disabled' : '')}
    >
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
export function AssignPicker({ ids, close }: { ids: string[]; close: () => void }) {
  const { data, refresh, go, setChecked } = useHub()
  const { busy, run, error } = useTask()
  const [targets, setTargets] = useState(data.targets)
  const [activeTool, setActiveTool] = useState<Tool>('codex')
  const [draft, setDraft] = useState<Record<string, Assignment>>(
    Object.fromEntries(targets.map((t) => [t.id, t.assignments])),
  )
  const selectedAssets = data.assets.filter((a) => ids.includes(a.id))
  const assigned = assignments(selectedAssets, data.targets)
  const identity = (
    <div className="assignment-identities">
      {selectedAssets.map((a) => (
        <div key={a.id}>
          <strong>{a.name}</strong>
          <small>
            {sourceLabel(a)} · {a.id}
          </small>
          <small>作用域 · {scopeDetails(a, assigned.get(a.id) || []).join('、')}</small>
          {a.upstream && (
            <small>
              {a.upstream.repo} · {a.upstream.channel}{' '}
              {a.upstream.revision && ' · ' + a.upstream.revision.slice(0, 9)}
            </small>
          )}
        </div>
      ))}
    </div>
  )
  const changed = targets.filter((t) => !sameAssignment(t.assignments, draft[t.id]))
  const compatible = (tool: Tool) => tool === 'codex' ? ids : ids.filter((id) => id.startsWith('skill/'))
  const allowed = compatible(activeTool)
  const changedToolCount = new Set(changed.flatMap((target) => changedTools(target.assignments, draft[target.id]))).size
  return (
    <Modal title="分配资源" close={close} locked={busy}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void run(async () => {
            try {
              for (const t of changed) {
                await save(t, draft[t.id])
                setTargets((previous) => previous.map((target) =>
                  target.id === t.id ? { ...target, assignments: draft[t.id] } : target,
                ))
              }
            } finally {
              await refresh()
            }
            setChecked((previous) => new Set([...previous].filter((id) => !ids.includes(id))))
            close()
            go('plan')
          })
        }}
      >
        <div className="modal-body">
          {selectedAssets.length === 1 ? (
            identity
          ) : (
            <details>
              <summary>已选 {ids.length} 项资源，查看来源与作用域</summary>
              {identity}
            </details>
          )}
          <div className="tool-switch">
            <ToolSelect value={activeTool} change={setActiveTool} disabled={busy}
              count={(tool) => targets.reduce((sum, target) => sum + compatible(tool).filter((id) => assignedIds(draft[target.id], tool).includes(id)).length, 0)}
              available={tools.filter((tool) => compatible(tool).length > 0)}
            />
            {changed.length > 0 && <small role="status">待保存 · {changed.length} 个作用域 / {changedToolCount} 个工具</small>}
          </div>
          <div className="table-panel">
            <div className="assign-row head">
              <span>作用域</span>
              <span>{toolNames[activeTool]} · {allowed.length} 项可分配</span>
            </div>
            {targets.map((t) => {
              const count = allowed.filter((id) => assignedIds(draft[t.id], activeTool).includes(id)).length
              return <div className="assign-row" key={t.id}>
                <div className="identity">
                  {t.id === 'global' ? <Globe2 /> : <Folder />}
                  <div>
                    <strong>{t.name}</strong>
                    {t.id !== 'global' && !t.path && <small>待绑定</small>}
                    {!(t.id === 'global' ? data.homes[activeTool] : data.project_dirs?.[activeTool]) && (
                      <small>待配置工具路径</small>
                    )}
                  </div>
                </div>
                <Choice
                  label={count + ' / ' + allowed.length + ' 项'}
                  accessibleLabel={toolNames[activeTool] + ' · 分配至' + t.name}
                  disabled={!allowed.length || busy}
                  checked={count > 0 && count === allowed.length}
                  partial={count > 0 && count < allowed.length}
                  onChange={(v) =>
                    setDraft((previous) => ({ ...previous, [t.id]: updateAssignment(previous[t.id], activeTool, allowed, v) }))
                  }
                />
              </div>
            })}
          </div>
          {ids.some((id) => id.startsWith('subagent/')) && (
            <small>Subagent TOML 仅支持 Codex，其他工具只分配所选的 Skill。</small>
          )}
          <span className="form-hint">切换工具会保留已选内容。保存后可以在下一步预览并应用链接。</span>
          <Alert>{error}</Alert>
        </div>
        <DialogButtons busy={busy} close={close} action="保存并预览" disabled={!changed.length} />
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
            <p>移除「{existing?.name}」的共享配置和本机绑定，项目文件会保留。已有链接需先取消分配并移除。</p>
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
                hint="路径只保存在本机。留空时可以编辑分配清单，绑定已有目录后再创建链接。"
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
  const { data, go, target } = useHub()
  const projects = data.targets.slice(1)
  const active = projects.find((t) => t.id === target)
  const [open, setOpen] = useState(false)
  return (
    <>
      {active ? (
        <Assignments key={active.id} project={active} edit={() => setOpen(true)} />
      ) : (
        <>
          <div className="page-heading">
            <div>
              <h1>项目管理</h1>
              <p>不同设备共享项目 ID 和资源清单，每台设备单独绑定本机路径。</p>
            </div>
            <button className="primary" onClick={() => setOpen(true)}>
              <Plus />
              添加项目
            </button>
          </div>
          {projects.length ? (
            <div className="table-panel">
              {projects.map((t) => (
                <button className="project-row" onClick={() => go('projects', t.id)} key={t.id}>
                  <span className="resource-icon">
                    <Folder />
                  </span>
                  <div className="flex">
                    <strong>{t.name}</strong>
                    <code>{t.path || '尚未绑定本机路径'}</code>
                  </div>
                  <small>{new Set(Object.values(t.assignments).flat()).size} 个资源</small>
                  <ChevronRight />
                </button>
              ))}
            </div>
          ) : (
            <Empty
              icon={<FolderPlus />}
              title="还没有项目"
              description="添加一个项目，单独配置它使用的 Skill 和 Subagent。"
            />
          )}
        </>
      )}
      {open && <ProjectForm existing={active} close={() => setOpen(false)} />}
    </>
  )
}

export function Assignments({ project, edit }: { project: Project; edit?: () => void }) {
  const { data, go, refresh } = useHub()
  const [pending, setPending] = useState<{ original: Project; value: Assignment }>()
  const [activeTool, setActiveTool] = useState<Tool>(() =>
    tools.find((tool) => assignedIds(project.assignments, tool).length > 0) ?? 'codex',
  )
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState('')
  const [area, setArea] = useState('')
  const [upstream, setUpstream] = useState('')
  const repos = upstreamOptions(data.assets)
  const { run, busy, error } = useTask()
  const value = pending?.value || project.assignments
  const activeIds = assignedIds(value, activeTool)
  const global = project.id === 'global'
  const directory = global ? data.homes[activeTool] : data.project_dirs?.[activeTool]
  const assigned = assignments(data.assets, data.targets)
  const missing = [
    ...new Set(
      Object.values(value)
        .flat()
        .filter((id) => !data.assets.some((a) => a.id === id)),
    ),
  ]
  const visible = data.assets.filter(
    (a) =>
      supportsKind(activeTool, a.kind) &&
      (!area || a.category === area) &&
      matchesUpstream(a, upstream) &&
      textMatch(a, search, assigned.get(a.id)) &&
      (filter === 'active' ? activeIds.includes(a.id) : filter === '' || a.kind === filter),
  )
  const select = (ids: string[], checked: boolean) => {
    const next = updateAssignment(value, activeTool, ids, checked)
    setPending(
      sameAssignment(next, project.assignments) ? undefined : { original: pending?.original || project, value: next },
    )
  }
  const activeVisible = visible.filter((asset) => activeIds.includes(asset.id)).length
  const pendingToolCount = pending ? changedTools(pending.original.assignments, value).length : 0
  return (
    <>
      <div className="page-heading">
        <div>
          <h1>{global ? '全局分配' : project.name}</h1>
          <p>
            {global
              ? '全局资源可在所有项目中使用。同一工具只需链接一次。'
              : project.path || '本机尚未绑定项目目录，应用前请先绑定。'}
          </p>
        </div>
        <div className="buttons">
          {edit && (
            <button onClick={edit}>
              <Pencil />
              {project.path ? '编辑项目' : '绑定目录'}
            </button>
          )}
          {pending ? (
            <button
              className="primary"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  await save(pending.original, value)
                  setPending(undefined)
                  await refresh('分配清单已保存')
                  go('plan')
                })
              }
            >
              <Save />
              保存并预览
            </button>
          ) : (
            <button onClick={() => go('plan')}>
              <Link2 />
              链接计划
            </button>
          )}
        </div>
      </div>
      <Alert>{error}</Alert>
      {pending && (
        <div className="notice">
          {pendingToolCount} 个工具有未保存的修改。
          <button className="link" disabled={busy} onClick={() => setPending(undefined)}>
            放弃修改
          </button>
        </div>
      )}
      {missing.length > 0 && (
        <Alert>
          清单引用了无法读取的资源：{missing.join('、')}{' '}
          <button
            className="link"
            disabled={busy}
            onClick={() => {
              const next = tools.reduce((current, tool) => updateAssignment(current, tool, missing, false), value)
              setPending({ original: pending?.original || project, value: next })
            }}
          >
            取消这些分配
          </button>
        </Alert>
      )}
      {!data.assets.length ? (
        <Empty icon={<Link2 />} title="还没有可分配的资源" description="先在资源库导入或创建一个资源。">
          <button onClick={() => go('library')}>
            前往资源库
            <ArrowRight />
          </button>
        </Empty>
      ) : (
        <>
          <div className="assignment-tool-bar">
            <div className="tool-switch">
              <ToolSelect value={activeTool} count={(tool) => assignedIds(value, tool).length}
                disabled={busy}
                change={(tool) => {
                  setActiveTool(tool)
                  if (tool !== 'codex' && filter === 'subagent') setFilter('')
                }}
              />
              <small>{activeIds.length} 项已分配</small>
            </div>
            <div className="assignment-location">
              {directory ? (
                <small title={directory}>Skill · <code>{global ? globalResourcePath(directory, 'skill', data.platform) : directory}</code></small>
              ) : (
                <button className="link" disabled={!!pending || busy} onClick={() => go('settings')}>
                  待配置工具路径
                </button>
              )}
            </div>
          </div>
          <div className="toolbar">
            <SearchBox value={search} set={setSearch} />
            {filter !== 'subagent' && (repos.length > 0 || upstream) && (
              <UpstreamFilter value={upstream} options={repos} onChange={setUpstream} />
            )}
            <Select value={area} onChange={setArea} label="按用途筛选">
              <option value="">全部用途</option>
              {categories(data.assets).map((c) => (
                <option key={c}>{c}</option>
              ))}
            </Select>
            <Select
              value={filter}
              onChange={(v) => {
                if (v === 'subagent') setUpstream('')
                setFilter(v)
              }}
              label="筛选资源"
            >
              <option value="">全部资源</option>
              <option value="skill">Skill</option>
              {activeTool === 'codex' && <option value="subagent">Subagent</option>}
              <option value="active">已分配</option>
            </Select>
          </div>
          <div className="table-panel">
            <div className="assign-row head">
              <span>当前结果 · {visible.length}</span>
              <div className="assignment-choice">
                <Choice
                  label="全选当前结果"
                  accessibleLabel={toolNames[activeTool] + ' · 全选当前结果'}
                  checked={activeVisible > 0 && activeVisible === visible.length}
                  partial={activeVisible > 0 && activeVisible < visible.length}
                  disabled={!visible.length || busy}
                  onChange={(v) => select(visible.map((a) => a.id), v)}
                />
              </div>
            </div>
            {!visible.length && <p className="pad">当前工具没有符合筛选条件的资源。</p>}
            {visible.map((asset) => (
              <div className="assign-row" key={asset.id}>
                <div className="identity">
                  <ResourceIcon kind={asset.kind} />
                  <div>
                    <strong>{asset.name}</strong>
                    <small>
                      {[kindNames[asset.kind], asset.category, sourceLabel(asset)]
                        .filter(Boolean)
                        .join(' · ')}
                    </small>
                    <small className="assignment-scope" title={scopeDetails(asset, assigned.get(asset.id) || []).join('、')}>
                      作用域 · {scopeDetails(asset, assigned.get(asset.id) || []).join('、')}
                    </small>
                  </div>
                </div>
                <div className="assignment-choice">
                  <Choice
                    label="分配"
                    accessibleLabel={toolNames[activeTool] + ' · 分配 ' + asset.name + ' · ' + asset.id}
                    checked={activeIds.includes(asset.id)}
                    disabled={busy}
                    onChange={(v) => select([asset.id], v)}
                  />
                  {!global && assignedIds(data.targets[0].assignments, activeTool).includes(asset.id) && (
                    <small className="inherited">全局已分配</small>
                  )}
                </div>
              </div>
            ))}
          </div>
          <div className="undertext">切换工具会保留未保存修改。Subagent TOML 仅支持 Codex。保存后可在链接计划中确认文件变更。</div>
        </>
      )}
    </>
  )
}
