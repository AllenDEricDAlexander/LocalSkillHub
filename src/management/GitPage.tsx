import { useState } from 'react'
import { ArrowDownToLine, ArrowUpFromLine, Check, GitBranch, RefreshCw } from 'lucide-react'
import { hub, type ActionResult } from '../platform/api'
import { useHub } from '../app/state'
import { Alert, DialogButtons, Loading, Modal, useTask } from '../components/ui'

function gitStatusInfo(raw: string) {
  const code = raw.trim()
  if (code === '??' || code === 'A') return { label: '新增', tone: 'ok' }
  if (code === 'D') return { label: '移除', tone: 'error' }
  if (code === 'R') return { label: '重命名', tone: 'info' }
  return { label: '修改', tone: 'info' }
}

function gitChangeFileLabel(rawPath: string) {
  const normalized = rawPath.trim().replace(/\\/g, '/')
  if (normalized === 'targets/devices.toml') return '多设备 MAC 路径绑定'
  if (normalized === 'targets/global.toml') return '全局分配清单'
  if (normalized.startsWith('targets/') && normalized.endsWith('.toml')) return '项目分配清单'
  return ''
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

  return (
    <div className="git-workbench">
      {/* 1-Row Compact Workbench Topbar */}
      <header className="mgmt-topbar">
        <div className="mgmt-topbar-left">
          <h1>Git 同步</h1>
          {git && (
            <div className="mgmt-topbar-metrics" aria-label="仓库同步状态">
              <span>
                <GitBranch size={13} /> <strong>{git.branch || '未初始化'}</strong>
              </span>
              <i aria-hidden="true" />
              <span>
                领先 <strong>{git.ahead}</strong>
              </span>
              <i aria-hidden="true" />
              <span>
                落后 <strong>{git.behind}</strong>
              </span>
              <i aria-hidden="true" />
              <span>
                待提交 <strong>{git.changes.length}</strong>
              </span>
            </div>
          )}
        </div>

        {git && (
          <div className="mgmt-topbar-right">
            <button
              type="button"
              className="mgmt-compact-btn"
              disabled={busy || !git.remote}
              onClick={() =>
                run(async () => {
                  await hub('git_fetch')
                  await refresh('远端状态已更新')
                })
              }
            >
              <RefreshCw size={14} className={busy ? 'spin' : ''} />
              <span>检查远端</span>
            </button>
            <button
              type="button"
              className="mgmt-compact-btn"
              onClick={() => open('pull')}
              disabled={busy || !git.can_pull}
            >
              <ArrowDownToLine size={14} />
              <span>拉取更新</span>
            </button>
            <button
              type="button"
              className="primary mgmt-compact-btn"
              onClick={() => open('publish')}
              disabled={busy || !git.can_push}
            >
              <ArrowUpFromLine size={14} />
              <span>提交并推送</span>
            </button>
          </div>
        )}
      </header>

      {/* Inner-Scrollable Content Body */}
      <div className="git-body">
        {!git ? (
          gitError ? (
            <div className="git-inner-pad">
              <Alert>{gitError}</Alert>
            </div>
          ) : (
            <Loading />
          )
        ) : (
          <div className="git-sections">
            {!mode && error && <Alert>{error}</Alert>}

            {/* Swiss Hairline Definition Table for Remote & Branch State */}
            <section className="swiss-section" aria-label="远端与分支信息">
              <div className="swiss-section-head">
                <h2>远端与分支状态</h2>
                <small>仅同步 library 与 targets 清单；本机 .local 状态不同步</small>
              </div>
              <dl className="swiss-kv-list">
                <div className="swiss-kv-row">
                  <dt>远端仓库 (origin)</dt>
                  <dd>
                    <code>{git.remote || '未配置 origin'}</code>
                  </dd>
                </div>
                <div className="swiss-kv-row">
                  <dt>当前分支与提交</dt>
                  <dd>
                    <code>{git.branch || '无分支'}</code>
                    <span className="kv-sep">·</span>
                    <code>{git.head || '尚无提交'}</code>
                    {git.upstream && (
                      <>
                        <span className="kv-sep">→</span>
                        <code className="muted-code">{git.upstream}</code>
                      </>
                    )}
                  </dd>
                </div>
                {git.message && (
                  <div className="swiss-kv-row">
                    <dt>最新状态说明</dt>
                    <dd>{git.message}</dd>
                  </div>
                )}
              </dl>
            </section>

            {/* Pending Resource Changes Hairline Table */}
            <section className="swiss-section" aria-label="资源变更清单">
              <div className="swiss-section-head">
                <h2>待提交资源变更 ({git.changes.length})</h2>
                {git.other_changes > 0 && (
                  <small className="git-other-note">
                    另有 {git.other_changes} 处非资源库文件变更，请在 Git 客户端单独处理
                  </small>
                )}
              </div>

              {git.changes.length > 0 ? (
                <table className="swiss-hairline-table">
                  <thead>
                    <tr>
                      <th scope="col" className="col-git-status">
                        状态
                      </th>
                      <th scope="col">文件路径</th>
                    </tr>
                  </thead>
                  <tbody>
                    {git.changes.map((item) => {
                      const info = gitStatusInfo(item.status)
                      const fileTag = gitChangeFileLabel(item.path)
                      return (
                        <tr key={item.path}>
                          <td className="col-git-status">
                            <span className="audit-action-cell">
                              <i className={`status-dot ${info.tone}`} aria-hidden="true" />
                              <span>{info.label}</span>
                            </span>
                          </td>
                          <td>
                            <div className="git-change-path-cell">
                              <code>{item.path}</code>
                              {fileTag && <span className="git-change-kind-badge">{fileTag}</span>}
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              ) : (
                <div className="git-clean-line" role="status">
                  <Check size={15} />
                  <span>工作区干净，资源库与分配清单没有待提交变更</span>
                </div>
              )}
            </section>
          </div>
        )}
      </div>

      {git && mode && (
        <Modal title={mode === 'pull' ? '拉取更新' : '提交并推送'} close={close} locked={busy}>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void run(async () => {
                let pullAutoSynced = 0
                try {
                  if (mode === 'publish') {
                    await hub('git_publish', { message })
                  } else {
                    const pullRes = await hub<{ auto_synced?: number; applied?: number } | null>(
                      'git_pull',
                    )
                    if (pullRes && typeof pullRes === 'object') {
                      pullAutoSynced = Number(pullRes.auto_synced ?? pullRes.applied ?? 0) || 0
                    }
                  }
                } catch (err) {
                  await refresh()
                  throw err
                }
                close()
                if (mode === 'publish') {
                  await refresh('资源已推送')
                  return
                }
                if (pullAutoSynced > 0) {
                  await refresh(`已拉取远端更新，并自动同步本机 ${pullAutoSynced} 条软连接`)
                  return
                }
                const latest = await refresh()
                if (latest?.current_device) {
                  const hasAdopt = latest.plan.some((r) => r.action === 'adopt')
                  const safeRows = latest.plan.filter(
                    (r) =>
                      r.action === 'create' || r.action === 'relink' || r.action === 'remove',
                  )
                  if (safeRows.length > 0 && !hasAdopt) {
                    const applyRes = await hub<ActionResult>('apply', {
                      revision: latest.revision,
                      keys: safeRows.map((r) => r.key),
                    })
                    if (applyRes.applied > 0) {
                      await refresh(`已拉取远端更新，并自动同步本机 ${applyRes.applied} 条软连接`)
                      return
                    }
                  }
                }
                await refresh('已快进更新，可在全局分配或项目管理中同步链接')
              })
            }}
          >
            <div className="modal-body">
              <p>
                {mode === 'pull'
                  ? '将快进更新当前分支。已链接的资源内容会立即更新，新增和移除链接可在全局分配或项目管理中同步。'
                  : `将提交 ${git.changes.length} 个资源文件变更，并推送本地待发布提交至 origin/${git.branch}。`}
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
    </div>
  )
}

