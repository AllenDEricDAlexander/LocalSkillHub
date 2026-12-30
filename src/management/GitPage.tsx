import { useState } from 'react'
import {
  Archive,
  ArchiveRestore,
  ArrowDownToLine,
  ArrowUpFromLine,
  Check,
  Download,
  GitBranch,
  KeyRound,
  RefreshCw,
} from 'lucide-react'
import {
  hub,
  pickPath,
  type ActionResult,
  type BundleExportResult,
  type BundleImportResult,
  type BundlePreviewResult,
} from '../platform/api'
import { useHub } from '../app/state'
import { Alert, CopyPath, DialogButtons, Loading, Modal, useTask } from '../components/ui'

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
  if (normalized === 'targets/global.toml') return '全局 Skill 分配清单'
  if (normalized === 'targets/mcp.toml') return 'MCP 工具分配清单'
  if (normalized === 'targets/plugins.toml') return 'Plugin 工具分配清单'
  if (normalized === 'targets/order.toml') return '全局自定义排序配置'
  if (normalized.startsWith('targets/') && normalized.endsWith('.toml')) return '项目分配清单'
  if (normalized.startsWith('library/mcp/')) return 'MCP 服务配置'
  if (normalized.startsWith('library/plugin/')) return 'Plugin 扩展包'
  if (normalized.startsWith('library/prompts/')) return '默认提示词'
  return ''
}

function formatBytes(bytes: number) {
  if (bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function parentDir(filePath: string) {
  const idx = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'))
  return idx > 0 ? filePath.slice(0, idx) : undefined
}

export function GitPage() {
  const { data, git, gitError, refresh, notify } = useHub()
  const { run, busy, error, setError } = useTask()
  const [mode, setMode] = useState<'pull' | 'publish'>()
  const [message, setMessage] = useState('更新资源库和分配清单')

  // Offline ZIP Migration State
  const [includeSecrets, setIncludeSecrets] = useState(false)
  const [includeDevices, setIncludeDevices] = useState(true)
  const [lastExport, setLastExport] = useState<BundleExportResult>()
  const [preview, setPreview] = useState<BundlePreviewResult>()
  const [importMode, setImportMode] = useState<'merge' | 'replace'>('merge')
  const [overwriteConflicts, setOverwriteConflicts] = useState(false)
  const [importSecrets, setImportSecrets] = useState(true)

  const close = () => setMode(undefined)
  const isNoGitRepo =
    !git?.branch &&
    (!git ||
      git.message.includes('尚未初始化为独立 Git 仓库') ||
      gitError.includes('尚未初始化为独立 Git 仓库'))

  function open(action: 'pull' | 'publish') {
    setError('')
    setMode(action)
  }

  async function handleExportZip() {
    setError('')
    await run(async () => {
      const saveTo = await pickPath('save_zip')
      if (!saveTo) return
      const res = await hub<BundleExportResult>('bundle_export', {
        path: saveTo,
        include_secrets: includeSecrets,
        include_devices: includeDevices,
      })
      setLastExport(res)
      notify(`已导出迁移包（${res.files} 个文件 · ${formatBytes(res.bytes)}）`)
    })
  }

  async function handleChooseImportZip() {
    setError('')
    await run(async () => {
      const zipFile = await pickPath('zip')
      if (!zipFile) return
      const info = await hub<BundlePreviewResult>('bundle_preview', { path: zipFile })
      setPreview(info)
      setImportMode('merge')
      setOverwriteConflicts(false)
      setImportSecrets(info.manifest.includes_secrets)
    })
  }

  async function handleConfirmImport(e: React.FormEvent) {
    e.preventDefault()
    if (!preview) return
    await run(async () => {
      const res = await hub<BundleImportResult>('bundle_import', {
        path: preview.path,
        mode: importMode,
        overwrite_conflicts: overwriteConflicts,
        import_secrets: importSecrets,
      })
      setPreview(undefined)
      const latest = await refresh()
      if (latest?.current_device) {
        const hasAdopt = latest.plan.some((r) => r.action === 'adopt')
        const safeRows = latest.plan.filter(
          (r) => r.action === 'create' || r.action === 'relink' || r.action === 'remove',
        )
        if (safeRows.length > 0 && !hasAdopt) {
          await hub<ActionResult>('apply', {
            revision: latest.revision,
            keys: safeRows.map((r) => r.key),
          }).catch(() => {})
        }
      }
      await refresh(
        res.mode === 'replace'
          ? '已整库恢复迁移包（原资源库已自动备份到 .local/bundle-backups/）'
          : `已合并导入迁移包${res.skipped.length ? `（跳过 ${res.skipped.length} 个同名项）` : ''}`,
      )
    })
  }

  const skillCount = data.assets.filter((a) => a.kind === 'skill').length
  const subagentCount = data.assets.filter((a) => a.kind === 'subagent').length
  const projectCount = data.targets.filter((t) => t.id !== 'global').length

  return (
    <div className="git-workbench">
      <header className="mgmt-topbar">
        <div className="mgmt-topbar-left">
          <h1>数据同步与迁移</h1>
          <div className="mgmt-topbar-metrics" aria-label="仓库同步状态">
            {git && git.branch ? (
              <>
                <span>
                  <GitBranch size={13} /> <strong>{git.branch}</strong>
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
              </>
            ) : (
              <span>
                <Archive size={13} /> <strong>纯本地模式（支持 ZIP 离线迁移）</strong>
              </span>
            )}
          </div>
        </div>

        <div className="mgmt-topbar-right">
          <button
            type="button"
            className="mgmt-compact-btn"
            disabled={busy}
            onClick={() => void handleChooseImportZip()}
          >
            <ArchiveRestore size={14} />
            <span>导入迁移包 (.zip)</span>
          </button>
          <button
            type="button"
            className="mgmt-compact-btn"
            disabled={busy}
            onClick={() => void handleExportZip()}
          >
            <Download size={14} />
            <span>导出迁移包 (.zip)</span>
          </button>

          {git && git.branch && (
            <>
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
            </>
          )}
        </div>
      </header>

      <div className="git-body">
        <div className="git-sections">
          {!mode && !preview && error && <Alert>{error}</Alert>}

          {/* Section 1: Offline ZIP Export & Import (Works with or without GitHub!) */}
          <section className="swiss-section" aria-label="离线迁移包导入与导出">
            <div className="swiss-section-head">
              <h2>离线迁移（导入 / 导出 .zip）</h2>
              <small>
                无需 GitHub 仓库即可跨电脑完整迁移 Skill、Subagent、MCP、Plugin、默认提示词及分配配置
              </small>
            </div>

            <div className="bundle-grid" style={{ padding: '14px 16px' }}>
              <div className="bundle-card">
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <strong>导出单文件 .zip 迁移包</strong>
                  <small>
                    当前库含 {skillCount} 个 Skill、{subagentCount} 个 Subagent、{projectCount} 个项目配置，以及全部已托管的 MCP、Plugin 与各工具默认提示词。
                  </small>
                  <label>
                    <input
                      type="checkbox"
                      checked={includeDevices}
                      disabled={busy}
                      onChange={(e) => setIncludeDevices(e.target.checked)}
                    />
                    包含多设备路径映射记录 (targets/devices.toml)
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={includeSecrets}
                      disabled={busy}
                      onChange={(e) => setIncludeSecrets(e.target.checked)}
                    />
                    <span>
                      包含本机 MCP 密钥（默认关闭脱敏；仅在私人离线整机迁移时勾选）
                    </span>
                  </label>
                </div>

                <div className="buttons">
                  <button
                    type="button"
                    className="primary mgmt-compact-btn"
                    disabled={busy}
                    onClick={() => void handleExportZip()}
                  >
                    <Download size={14} />
                    <span>导出迁移包 (.zip)...</span>
                  </button>
                </div>
              </div>

              <div className="bundle-card">
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <strong>从 .zip 迁移包导入或恢复</strong>
                  <small>
                    选择导出的 .zip 文件后将先展示包内资源统计与冲突预览，支持「增量合并导入」或「整库覆盖恢复」（自动备份现有资源库至 .local/bundle-backups/）。
                  </small>
                </div>

                <div className="buttons">
                  <button
                    type="button"
                    className="mgmt-compact-btn"
                    disabled={busy}
                    onClick={() => void handleChooseImportZip()}
                  >
                    <ArchiveRestore size={14} />
                    <span>选择迁移包并预览 (.zip)...</span>
                  </button>
                </div>
              </div>
            </div>

            {lastExport && (
              <dl className="swiss-kv-list">
                <div className="swiss-kv-row">
                  <dt>最近导出包</dt>
                  <dd>
                    <CopyPath
                      text={lastExport.path}
                      directory={parentDir(lastExport.path)}
                    />
                    <small className="swiss-device-note">
                      共 {lastExport.files} 个文件 · {formatBytes(lastExport.bytes)} ·{' '}
                      {lastExport.manifest.includes_secrets
                        ? '含本机 MCP 密钥（请妥善保管）'
                        : '已自动脱敏（不含本机明文密钥）'}
                    </small>
                  </dd>
                </div>
              </dl>
            )}
          </section>

          {/* Section 2: Git Remote Sync */}
          {!git && !gitError ? (
            <Loading />
          ) : isNoGitRepo ? (
            <section className="swiss-section" aria-label="纯本地无 Git 状态">
              <div className="swiss-section-head">
                <h2>Git 仓库同步（可选）</h2>
                <small>当前工作区未绑定 Git 仓库</small>
              </div>
              <div className="git-clean-line" role="status">
                <Archive size={15} />
                <span>
                  当前为纯本地资源库（无 Git / GitHub 仓库），所有资源均可通过上方「导入 / 导出 .zip」安全备份与跨机迁移。日后如需开启 Git 同步，在资源库根目录执行{' '}
                  <code>git init</code> 并配置 <code>origin</code> 远端即可。
                </span>
              </div>
            </section>
          ) : gitError ? (
            <Alert>{gitError}</Alert>
          ) : (
            git && (
              <>
                <section className="swiss-section" aria-label="远端与分支信息">
                  <div className="swiss-section-head">
                    <h2>Git 远端与分支状态</h2>
                    <small>仅同步 library 与 targets 清单；本机 .local 状态与密钥不同步</small>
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
                                  {fileTag && (
                                    <span className="git-change-kind-badge">{fileTag}</span>
                                  )}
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
              </>
            )
          )}
        </div>
      </div>

      {/* Bundle Import Preview & Confirmation Modal */}
      {preview && (
        <Modal
          wide
          title="导入 LocalSkillHub 迁移包预览"
          close={() => setPreview(undefined)}
          locked={busy}
        >
          <form onSubmit={handleConfirmImport}>
            <div className="modal-body">
              <code>{preview.path}</code>
              <div className="bundle-counts-strip">
                <span className="chip blue">Skill {preview.manifest.counts.skills}</span>
                <span className="chip blue">Subagent {preview.manifest.counts.subagents}</span>
                <span className="chip blue">MCP {preview.manifest.counts.mcp_servers}</span>
                <span className="chip blue">Plugin {preview.manifest.counts.plugins}</span>
                <span className="chip blue">默认提示词 {preview.manifest.counts.prompts}</span>
                <span className="chip">项目配置 {preview.manifest.counts.projects}</span>
                <span className="chip">
                  {preview.files} 个文件 · {formatBytes(preview.bytes)}
                </span>
                {preview.manifest.includes_secrets && (
                  <span className="chip adopt">
                    <KeyRound size={12} /> 含 MCP 密钥备份
                  </span>
                )}
              </div>

              <label>
                导入方式
                <select
                  value={importMode}
                  disabled={busy}
                  onChange={(e) => setImportMode(e.target.value as 'merge' | 'replace')}
                >
                  <option value="merge">
                    合并导入（推荐 · 保留当前资源库内容并合并新增资源与分配清单）
                  </option>
                  <option value="replace">
                    整库覆盖恢复（用迁移包完整替换当前库，原内容自动备份至 .local/bundle-backups/）
                  </option>
                </select>
              </label>

              {importMode === 'merge' && preview.conflicts.length > 0 && (
                <>
                  <details className="issues">
                    <summary>
                      检测到 {preview.conflicts.length} 个与当前资源库同名的条目
                    </summary>
                    <p>{preview.conflicts.slice(0, 40).join('、')}</p>
                  </details>
                  <label>
                    <input
                      type="checkbox"
                      checked={overwriteConflicts}
                      disabled={busy}
                      onChange={(e) => setOverwriteConflicts(e.target.checked)}
                    />
                    同名冲突时用迁移包中的版本覆盖当前条目（不勾选则保留当前库已有版本）
                  </label>
                </>
              )}

              {preview.manifest.includes_secrets && (
                <label>
                  <input
                    type="checkbox"
                    checked={importSecrets}
                    disabled={busy}
                    onChange={(e) => setImportSecrets(e.target.checked)}
                  />
                  同时导入迁移包内的 MCP 私密密钥至本机 .local/mcp-secrets.toml
                </label>
              )}

              <Alert>{error}</Alert>
            </div>
            <DialogButtons
              close={() => setPreview(undefined)}
              busy={busy}
              action={importMode === 'replace' ? '确认整库恢复' : '确认合并导入'}
            />
          </form>
        </Modal>
      )}

      {/* Existing Git Pull / Publish Modal */}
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
            <DialogButtons
              close={close}
              busy={busy}
              action={mode === 'pull' ? '确认拉取' : '确认推送'}
            />
          </form>
        </Modal>
      )}
    </div>
  )
}
