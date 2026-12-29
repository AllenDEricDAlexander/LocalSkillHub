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
import { hub, kindNames, toolNames, tools, type Assignment, type Project, type Tool } from './api'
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
import { useHub } from './state'
import { Alert, DialogButtons, Empty, Modal, PathField, ResourceIcon, SearchBox, Select, useTask } from './ui'

function updated(value: Assignment, tool: Tool, ids: string[], selected: boolean): Assignment {
  return {
    ...value,
    [tool]: selected ? [...new Set([...value[tool], ...ids])] : value[tool].filter((x) => !ids.includes(x)),
  }
}
function save(project: Project, value: Assignment) {
  return hub('assign', { key: project.id, ...value, previous: project.assignments })
}
function same(a: Assignment, b: Assignment) {
  return tools.every((t) => a[t].length === b[t].length && a[t].every((id) => b[t].includes(id)))
}
function Choice({
  tool,
  checked,
  onChange,
  disabled = false,
  partial = false,
}: {
  tool: Tool
  checked: boolean
  onChange: (selected: boolean) => void
  disabled?: boolean
  partial?: boolean
}) {
  return (
    <label
      className={'tool-choice' + (disabled ? ' disabled' : '')}
      title={disabled ? 'Subagent TOML 仅支持 Codex' : undefined}
    >
      <input
        type="checkbox"
        disabled={disabled}
        checked={checked}
        ref={(el) => {
          if (el) el.indeterminate = partial
        }}
        onChange={(e) => onChange(e.target.checked)}
      />
      {toolNames[tool]}
    </label>
  )
}
export function AssignPicker({ ids, close }: { ids: string[]; close: () => void }) {
  const { data, refresh, go, setChecked } = useHub()
  const { busy, run, error } = useTask()
  const [targets] = useState(data.targets)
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
  const changed = targets.filter((t) => !same(t.assignments, draft[t.id]))
  const compatible = (tool: Tool) => (tool === 'claude' ? ids.filter((id) => id.startsWith('skill/')) : ids)
  return (
    <Modal title="分配资源" close={close} locked={busy}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void run(async () => {
            try {
              for (const t of changed) await save(t, draft[t.id])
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
          <div className="table-panel">
            {targets.map((t) => (
              <div className="assign-row" key={t.id}>
                <div className="identity">
                  {t.id === 'global' ? <Globe2 /> : <Folder />}
                  <div>
                    <strong>{t.name}</strong>
                    {t.id !== 'global' && !t.path && <small>待绑定</small>}
                  </div>
                </div>
                <div className="pair">
                  {tools.map((tool) => {
                    const allowed = compatible(tool)
                    const count = allowed.filter((id) => draft[t.id][tool].includes(id)).length
                    return (
                      <Choice
                        key={tool}
                        tool={tool}
                        disabled={!allowed.length || busy}
                        checked={count > 0 && count === allowed.length}
                        partial={count > 0 && count < allowed.length}
                        onChange={(v) =>
                          setDraft({ ...draft, [t.id]: updated(draft[t.id], tool, allowed, v) })
                        }
                      />
                    )
                  })}
                </div>
              </div>
            ))}
          </div>
          {ids.some((id) => id.startsWith('subagent/')) && (
            <small>Claude Code 只会分配所选的 Skill，跳过 Subagent TOML。</small>
          )}
          <span className="form-hint">保存只更新分配清单，可以在下一步预览并应用链接。</span>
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
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState('')
  const [area, setArea] = useState('')
  const [upstream, setUpstream] = useState('')
  const repos = upstreamOptions(data.assets)
  const { run, busy, error } = useTask()
  const value = pending?.value || project.assignments
  const global = project.id === 'global'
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
      (!area || a.category === area) &&
      matchesUpstream(a, upstream) &&
      textMatch(a, search, assigned.get(a.id)) &&
      (filter === 'active' ? tools.some((k) => value[k].includes(a.id)) : filter === '' || a.kind === filter),
  )
  const select = (tool: Tool, ids: string[], checked: boolean) => {
    const next = updated(value, tool, ids, checked)
    setPending(
      same(next, project.assignments) ? undefined : { original: pending?.original || project, value: next },
    )
  }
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
          分配有未保存的修改。
          <button className="link" onClick={() => setPending(undefined)}>
            放弃修改
          </button>
        </div>
      )}
      {missing.length > 0 && (
        <Alert>
          清单引用了无法读取的资源：{missing.join('、')}{' '}
          <button
            className="link"
            onClick={() => {
              const next = updated(updated(value, 'codex', missing, false), 'claude', missing, false)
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
              <option value="subagent">Subagent</option>
              <option value="active">已分配</option>
            </Select>
          </div>
          <div className="table-panel">
            <div className="assign-row head">
              <span>当前结果 · {visible.length}</span>
              <div className="pair">
                {tools.map((tool) => {
                  const valid = visible.filter((a) => a.kind === 'skill' || tool === 'codex').map((a) => a.id)
                  const count = valid.filter((id) => value[tool].includes(id)).length
                  return (
                    <Choice
                      key={tool}
                      tool={tool}
                      checked={count > 0 && count === valid.length}
                      partial={count > 0 && count < valid.length}
                      disabled={!valid.length || busy}
                      onChange={(v) => select(tool, valid, v)}
                    />
                  )
                })}
              </div>
            </div>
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
                    <small title={scopeDetails(asset, assigned.get(asset.id) || []).join('、')}>
                      作用域 · {scopeDetails(asset, assigned.get(asset.id) || []).join('、')}
                    </small>
                  </div>
                </div>
                <div className="pair">
                  {tools.map((tool) => {
                    const inherited = !global && data.targets[0].assignments[tool].includes(asset.id)
                    return (
                      <div key={tool}>
                        <Choice
                          tool={tool}
                          checked={value[tool].includes(asset.id)}
                          disabled={busy || (asset.kind === 'subagent' && tool === 'claude')}
                          onChange={(v) => select(tool, [asset.id], v)}
                        />
                        {inherited && <small className="inherited">继承全局</small>}
                      </div>
                    )
                  })}
                </div>
              </div>
            ))}
          </div>
          <div className="undertext">Subagent TOML 只支持 Codex。保存后可在链接计划中确认文件变更。</div>
        </>
      )}
    </>
  )
}
