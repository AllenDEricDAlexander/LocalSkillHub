import { useEffect, useState } from 'react'
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  Check,
  FileClock,
  FolderGit2,
  GitBranch,
  Link2,
  RefreshCw,
  RotateCcw,
  Save,
} from 'lucide-react'
import {
  hub,
  actionable,
  actionLabels,
  errorText,
  time,
  linkedToolNames,
  linkTools,
  toolNames,
  tools,
  type Tool,
  type ActionResult,
  type HistoryRow,
  type LinkRow,
} from './api'
import { allToolPaths, effectivePath, globalResourcePath, sharedDirectory } from './toolPaths'
import { useHub } from './state'
import {
  Alert,
  CopyPath,
  DialogButtons,
  Empty,
  Loading,
  Modal,
  PathField,
  Select,
  WorkspaceChooser,
  useTask,
} from './ui'

const label = (key: string) => (key === 'rollback' ? '回滚' : actionLabels[key as LinkRow['action']] || key)
export function Plan() {
  const { data, refresh, go } = useHub()
  const { busy, error, run } = useTask()
  const [filter, setFilter] = useState('')
  const [scope, setScope] = useState('')
  const [tool, setTool] = useState('')
  const [confirm, setConfirm] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const rows = data.plan.filter((r) => (!scope || scope === r.target_id) && (!filter || filter === r.action) &&
    (!tool || linkTools(r).includes(tool as Tool)))
  const eligible = rows.filter(actionable)
  const chosen = eligible.filter((r) => selected.includes(r.key))
  const hiddenSelections = data.plan.filter((r) => actionable(r) && selected.includes(r.key)).length - chosen.length
  const adopting = chosen.some((r) => r.action === 'adopt')
  const removing = chosen.some((r) => r.action === 'remove')
  const changes = data.plan.filter(actionable).length
  const [result, setResult] = useState<ActionResult>()
  return (
    <>
      <div className="page-heading">
        <div>
          <h1>链接计划</h1>
          <p>
            {changes} 项待处理 · {data.plan.filter((r) => r.action === 'keep').length} 项已链接 ·{' '}
            {data.plan.filter((r) => r.action === 'conflict').length} 项冲突
          </p>
        </div>
        <div className="buttons">
          <button disabled={busy} onClick={() => refresh('链接计划已更新')}>
            <RefreshCw />
            重新检查
          </button>
          <button className="primary" disabled={!chosen.length || busy} onClick={() => setConfirm(true)}>
            <Link2 />
            应用链接 ({chosen.length})
          </button>
        </div>
      </div>
      {data.plan.length === 0 ? (
        <Empty
          icon={<Link2 />}
          title="还没有链接计划"
          description="为全局或项目分配资源后，在这里确认软链接的创建和移除。"
        >
          <button onClick={() => go('global')}>全局分配</button>
        </Empty>
      ) : (
        <>
          <div className="toolbar">
            <Select label="作用域" value={scope} onChange={setScope}>
              <option value="">全部作用域</option>
              {[...new Map(data.plan.map((row) => [row.target_id, row.target_name]))].map(([id, name]) => (
                <option value={id} key={id}>
                  {name}
                </option>
              ))}
            </Select>
            <Select label="工具" value={tool} onChange={setTool}>
              <option value="">全部工具</option>
              {tools.filter((tool) => data.plan.some((r) => linkTools(r).includes(tool))).map((tool) => (
                <option key={tool} value={tool}>{toolNames[tool]}</option>
              ))}
            </Select>
            <Select label="状态" value={filter} onChange={setFilter}>
              <option value="">全部状态</option>
              {[...new Set(data.plan.map((row) => row.action))].map((s) => (
                <option key={s} value={s}>
                  {label(s)}
                </option>
              ))}
            </Select>
            {hiddenSelections > 0 && <small>另有 {hiddenSelections} 项已选，当前筛选已隐藏</small>}
            <label className="toolbar-end">
              <input
                type="checkbox"
                disabled={!eligible.length || busy}
                ref={(box) => {
                  if (box) box.indeterminate = chosen.length > 0 && chosen.length < eligible.length
                }}
                onChange={(e) => {
                  const keys = new Set(eligible.map((r) => r.key))
                  const outside = selected.filter((key) => !keys.has(key))
                  setSelected(e.target.checked ? [...outside, ...keys] : outside)
                }}
                checked={!!eligible.length && eligible.length === chosen.length}
              />
              全选当前可操作项
            </label>
          </div>
          <div className="table-panel">
            {!rows.length && <p className="pad">没有符合条件的计划。</p>}
            {rows.map((r) => (
              <div key={r.key} className="plan-row">
                <input
                  type="checkbox"
                  disabled={!actionable(r) || busy}
                  aria-label={'选择 ' + r.name + ' ' + r.target_name + ' ' + linkedToolNames(r)}
                  checked={chosen.some((row) => row.key === r.key)}
                  onChange={(e) =>
                    setSelected(
                      e.target.checked ? [...selected, r.key] : selected.filter((key) => key !== r.key),
                    )
                  }
                />
                <div className="flex">
                  <div className="row row-wrap">
                    <strong>{r.name}</strong>
                    <span className={'chip ' + r.action}>{label(r.action)}</span>
                  </div>
                  <small>
                    {r.target_name} · {linkedToolNames(r)} · {r.reason}
                  </small>
                  {r.destination && <CopyPath text={r.destination} />}
                  {r.source && (
                    <details>
                      <summary>仓库源路径</summary>
                      <CopyPath text={r.source} />
                    </details>
                  )}
                </div>
              </div>
            ))}
          </div>
        </>
      )}
      {confirm && (
        <Modal
          title="确认应用链接"
          close={() => {
            setConfirm(false)
            if (result) {
              setResult(undefined)
              void refresh()
            }
          }}
          locked={busy}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void run(async () => {
                const response = await hub<ActionResult>('apply', {
                  revision: data.revision,
                  keys: chosen.map((r) => r.key),
                })
                if (response.errors.length) {
                  setResult(response)
                  return
                }
                setConfirm(false)
                await refresh('已应用 ' + response.applied + ' 项变更')
              })
            }}
          >
            <div className="modal-body">
              {result ? (
                <>
                  <p>
                    完成 {result.applied} 项，失败 {result.failed} 项。
                  </p>
                  <Alert>{result.errors.join('\n')}</Alert>
                </>
              ) : (
                <>
                  <p>即将在本机执行 {chosen.length} 项变更。所有链接均指向仓库内的资源。</p>
                  {adopting && <Alert>接管会把原件移动至 .local/backups 后创建链接。</Alert>}
                  {removing && <Alert>移除只清理受管链接，源文件保留。</Alert>}
                  <div className="confirm-list">
                    {chosen.map((r) => (
                      <div key={r.key}>
                        <strong>
                          {label(r.action)} · {r.name}
                        </strong>
                        <small>{linkedToolNames(r)}</small>
                        <code>{r.destination}</code>
                      </div>
                    ))}
                  </div>
                  <Alert>{error}</Alert>
                </>
              )}
            </div>
            {result ? (
              <footer className="actions">
                <button
                  className="primary"
                  type="button"
                  onClick={() => {
                    setResult(undefined)
                    setConfirm(false)
                    void refresh()
                  }}
                >
                  重新检查
                </button>
              </footer>
            ) : (
              <DialogButtons
                busy={busy}
                close={() => setConfirm(false)}
                action="确认应用"
                danger={adopting || removing}
              />
            )}
          </form>
        </Modal>
      )}
    </>
  )
}

export function HistoryPage() {
  const { refresh, data } = useHub()
  const { busy, error, run, setError } = useTask()
  const [events, setEvents] = useState<HistoryRow[]>()
  const [tool, setTool] = useState('')
  const [selected, setSelected] = useState<HistoryRow>()
  useEffect(() => {
    hub<HistoryRow[]>('history')
      .then(setEvents)
      .catch((e) => setError(errorText(e)))
  }, [data])
  const visible = events?.filter((row) => !tool || linkTools(row).includes(tool as Tool))
  return (
    <>
      <div className="page-heading">
        <div>
          <h1>操作记录</h1>
          <p>此设备最近 100 次链接操作。回滚会还原本机链接，保留共享分配清单。</p>
        </div>
        {!!events?.length && (
          <Select label="按工具查看操作记录" value={tool} onChange={setTool}>
            <option value="">全部工具</option>
            {tools.filter((key) => events.some((row) => linkTools(row).includes(key))).map((key) => (
              <option key={key} value={key}>{toolNames[key]}</option>
            ))}
          </Select>
        )}
      </div>
      {!selected && <Alert>{error}</Alert>}
      {!events && !error && <Loading />}
      {events &&
        (!events.length ? (
          <Empty
            icon={<FileClock />}
            title="暂无操作记录"
            description="应用链接后，执行结果与可回滚操作会显示在这里。"
          />
        ) : (
          <div className="table-panel">
            {!visible?.length && <p className="pad">当前工具没有操作记录。</p>}
            {visible?.map((r) => (
              <div key={r.id} className="event">
                <div className="flex">
                  <div className="row row-wrap">
                    <strong>{r.asset_id}</strong>
                    <span className={'chip ' + (r.status === 'success' ? 'keep' : 'conflict')}>
                      {label(r.action)} · {r.status === 'success' ? '成功' : '失败'}
                    </span>
                  </div>
                  <small>
                    {time(r.created_at)} · {r.target_id === 'global' ? '全局' : r.target_id} ·{' '}
                    {linkedToolNames(r)}
                  </small>
                  <CopyPath text={r.destination} />
                  {r.status === 'error' && <Alert>{r.message}</Alert>}
                </div>
                {r.can_rollback && (
                  <button
                    onClick={() => {
                      setError('')
                      setSelected(r)
                    }}
                  >
                    <RotateCcw />
                    回滚
                  </button>
                )}
              </div>
            ))}
          </div>
        ))}
      {selected && (
        <Modal title="回滚链接操作" locked={busy} close={() => setSelected(undefined)}>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void run(async () => {
                const response = await hub<ActionResult>('rollback', { event_id: selected.id })
                if (response.errors.length) throw new Error(response.errors.join('\n'))
                setSelected(undefined)
                await refresh('已回滚链接操作')
              })
            }}
          >
            <div className="modal-body">
              <p>确认撤销「{label(selected.action)}」并还原下列位置的状态？</p>
              <CopyPath text={selected.destination} />
              <Alert>{error}</Alert>
            </div>
            <DialogButtons close={() => setSelected(undefined)} busy={busy} action="确认回滚" danger />
          </form>
        </Modal>
      )}
    </>
  )
}

export function GitPage() {
  const { git, gitError, refresh } = useHub()
  const { run, busy, error, setError } = useTask()
  const [mode, setMode] = useState<'pull' | 'publish'>()
  const [message, setMessage] = useState('更新资源库和分配清单')
  const close = () => setMode(undefined)
  function open(action: 'pull' | 'publish') {
    setError('')
    setMode(action)
  }
  if (!git) return gitError ? <Alert>{gitError}</Alert> : <Loading />
  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Git 同步</h1>
          <p>通过 origin 同步仓库资源和分配配置。本地路径与安装记录只保留在本机。</p>
        </div>
        <button
          disabled={busy || !git.remote}
          onClick={() =>
            run(async () => {
              await hub('git_fetch')
              await refresh('远端状态已更新')
            })
          }
        >
          <RefreshCw className={busy ? 'spin' : ''} />
          检查远端
        </button>
      </div>
      {!mode && <Alert>{error}</Alert>}
      <div className="panel">
        <div className="identity">
          <span className="resource-icon">
            <FolderGit2 />
          </span>
          <div className="flex">
            <strong>{git.remote || '未配置 origin'}</strong>
            <small>
              <GitBranch size={13} /> {git.branch || '无分支'} · {git.head || '尚无提交'}
            </small>
          </div>
        </div>
        <div className="git-counts">
          <span>
            <ArrowUpFromLine />
            领先 {git.ahead} 个提交
          </span>
          <span>
            <ArrowDownToLine />
            落后 {git.behind} 个提交
          </span>
        </div>
        <p>{git.message}</p>
        <div className="buttons">
          <button onClick={() => open('pull')} disabled={busy || !git.can_pull}>
            <ArrowDownToLine />
            拉取更新
          </button>
          <button className="primary" onClick={() => open('publish')} disabled={busy || !git.can_push}>
            <ArrowUpFromLine />
            提交并推送
          </button>
        </div>
      </div>
      <h2 className="section-title">资源变更 · {git.changes.length}</h2>
      {git.other_changes > 0 && (
        <div className="notice">另有 {git.other_changes} 处程序或其他文件变更，请在 Git 中单独处理。</div>
      )}
      {git.changes.length ? (
        <div className="table-panel">
          {git.changes.map((i) => (
            <div className="change" key={i.path}>
              <span className="chip blue">{i.status.trim() === '??' ? '新增' : i.status.trim()}</span>
              <code>{i.path}</code>
            </div>
          ))}
        </div>
      ) : (
        <div className="notice">
          <Check />
          资源库没有待提交的变更
        </div>
      )}
      {mode && (
        <Modal title={mode === 'pull' ? '拉取更新' : '提交并推送'} close={close} locked={busy}>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void run(async () => {
                try {
                  if (mode === 'publish') await hub('git_publish', { message })
                  else await hub('git_pull')
                } catch (err) {
                  await refresh()
                  throw err
                }
                close()
                await refresh(mode === 'pull' ? '已快进更新，请检查链接计划' : '资源已推送')
              })
            }}
          >
            <div className="modal-body">
              <p>
                {mode === 'pull'
                  ? '将快进更新当前分支。已链接的资源内容会立即改变，新增和移除链接需另行应用。'
                  : '将提交 ' +
                    git.changes.length +
                    ' 个资源文件变更，并推送本地待发布的资源提交至 origin/' +
                    git.branch +
                    '。'}
              </p>
              <code>{git.remote}</code>
              {mode === 'publish' && (
                <label>
                  提交说明
                  <input
                    required
                    maxLength={300}
                    value={message}
                    onChange={(e) => setMessage(e.target.value)}
                  />
                </label>
              )}
              <Alert>{error}</Alert>
            </div>
            <DialogButtons close={close} busy={busy} action={mode === 'pull' ? '确认拉取' : '确认推送'} />
          </form>
        </Modal>
      )}
    </>
  )
}

export function Settings() {
  const { data, refresh } = useHub()
  const [homes, setHomes] = useState(() => allToolPaths(data.homes))
  const [projectDirs, setProjectDirs] = useState(() => allToolPaths(data.project_dirs))
  const [activeTool, setActiveTool] = useState<Tool>('codex')
  const { run, error, busy } = useTask()
  const defaultHomes = allToolPaths(data.defaults)
  const defaultProjects = allToolPaths(data.default_project_dirs)
  const resolvedHomes = allToolPaths(Object.fromEntries(tools.map((tool) => [tool, effectivePath(homes[tool], defaultHomes[tool])])))
  const resolvedProjects = allToolPaths(Object.fromEntries(tools.map((tool) => [tool, effectivePath(projectDirs[tool], defaultProjects[tool])])))
  const sharedGlobal = sharedDirectory(resolvedHomes, activeTool, data.platform)
  const sharedProject = sharedDirectory(resolvedProjects, activeTool, data.platform)
  const changed = (tool: Tool) =>
    resolvedHomes[tool] !== (data.homes[tool] ?? '') ||
    resolvedProjects[tool] !== (data.project_dirs?.[tool] ?? '')
  const changedCount = tools.filter(changed).length
  const toolNote: Partial<Record<Tool, string>> = {
    openclaw: 'OpenClaw 项目需要加载工作区外的软链时，可能要在客户端 skills.load.allowSymlinkTargets 中配置可信的资源库目录。',
    hermes: 'Hermes 的项目级技能发现依赖项目的信任状态。可信项目可通过 hermes skills trust 确认。',
    workbuddy: 'WorkBuddy 项目目录按其代码开发配置设置，请在桌面客户端技能列表确认此版本支持外部目录软链接。',
  }
  return (
    <>
      <div className="page-heading">
        <div>
          <h1>本机设置</h1>
          <p>配置仅作用于当前设备，不随 Git 同步。</p>
        </div>
        <button className="primary" disabled={busy} type="submit" form="tool-settings-form">
          <Save />
          保存配置
        </button>
      </div>
      <form
        id="tool-settings-form"
        className="panel settings"
        onSubmit={(e) => {
          e.preventDefault()
          void run(async () => {
            await hub('settings', { ...homes, project_dirs: projectDirs })
            await refresh('本机配置已保存，请检查链接计划')
          })
        }}
      >
        <div className="settings-title">
          <h2>工具目录</h2>
          <small>{tools.length} 个工具</small>
        </div>
        <div className="tool-settings-layout">
          <div className="tool-settings-list" role="group" aria-label="选择配置工具">
            {tools.map((tool) => {
              const complete = !!resolvedHomes[tool] && !!resolvedProjects[tool]
              return (
                <button type="button" key={tool} aria-pressed={tool === activeTool} disabled={busy}
                  onClick={() => setActiveTool(tool)}
                >
                  <span>{toolNames[tool]}</span>
                  <small className={changed(tool) ? 'tool-path-changed' : ''}>
                    {changed(tool) ? '未保存' : complete ? '已配置' : '待配置'}
                  </small>
                </button>
              )
            })}
          </div>
          <div className="tool-settings-detail">
            <h3>{toolNames[activeTool]}</h3>
            <PathField
              label="全局配置目录"
              disabled={busy}
              value={homes[activeTool]}
              placeholder={defaultHomes[activeTool] || '选择本机工具的配置目录'}
              onChange={(path) => setHomes((current) => ({ ...current, [activeTool]: path }))}
              hint={defaultHomes[activeTool] ? '留空时使用默认目录 ' + defaultHomes[activeTool] : '该工具需手动配置全局目录。'}
            />
            {resolvedHomes[activeTool] && (
              <div className="tool-path-example">
                <small>全局 Skill 链接位置</small>
                <code>{globalResourcePath(resolvedHomes[activeTool], 'skill', data.platform)}</code>
              </div>
            )}
            <label>
              项目 Skill 相对目录
              <input
                disabled={busy}
                value={projectDirs[activeTool]}
                onChange={(e) => setProjectDirs((current) => ({ ...current, [activeTool]: e.target.value }))}
                placeholder={defaultProjects[activeTool] || '例如 .agents/skills'}
                spellCheck={false}
                autoComplete="off"
                aria-describedby="project-tool-path-hint"
              />
              <small id="project-tool-path-hint">
                {defaultProjects[activeTool] ? '留空时使用 ' + defaultProjects[activeTool] : '该工具需手动配置项目内的 Skill 目录。'} 相对于已绑定的项目根目录。
              </small>
            </label>
            {activeTool === 'codex' && (
              <div className="tool-path-example">
                <small>Subagent TOML 链接位置</small>
                {resolvedHomes.codex && <code>{globalResourcePath(resolvedHomes.codex, 'subagent', data.platform)}</code>}
                <code>.codex/agents/（项目）</code>
              </div>
            )}
            {sharedGlobal.length > 0 && <div className="tool-path-shared">全局目录与 {sharedGlobal.map((tool) => toolNames[tool]).join('、')} 共用。</div>}
            {sharedProject.length > 0 && <div className="tool-path-shared">项目目录与 {sharedProject.map((tool) => toolNames[tool]).join('、')} 共用。</div>}
            <button type="button" disabled={busy} className="link reset-tool" onClick={() => {
              setHomes((current) => ({ ...current, [activeTool]: defaultHomes[activeTool] }))
              setProjectDirs((current) => ({ ...current, [activeTool]: defaultProjects[activeTool] }))
            }}>恢复当前工具默认值</button>
            <p className="form-hint">共用目录内的同一 Skill 只创建一次链接，保留任一工具的分配时链接会继续使用。</p>
            {toolNote[activeTool] && <p className="form-hint">{toolNote[activeTool]}</p>}
          </div>
        </div>
        <div className="buttons">
          <button type="button" disabled={busy} onClick={() => {
            setHomes(defaultHomes)
            setProjectDirs(defaultProjects)
          }}>
            恢复所有默认值
          </button>
          {changedCount > 0 && <small role="status">{changedCount} 个工具有未保存修改</small>}
        </div>
        <Alert>{error}</Alert>
      </form>
      <section className="panel info">
        <h2>本机存储</h2>
        <div>
          <small>仓库根目录</small>
          <CopyPath text={data.root} directory={data.root} />
          <div className="workspace-actions">
            <WorkspaceChooser switching disabled={busy} />
          </div>
        </div>
        <div>
          <small>设备路径与安装记录</small>
          <code>.local/device.toml · .local/state.sqlite</code>
        </div>
        {data.platform === 'Windows' && <p>Windows 需要开启开发者模式或拥有创建符号链接的权限。</p>}
      </section>
    </>
  )
}
