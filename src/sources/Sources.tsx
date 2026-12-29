import { useMemo, useState } from 'react'
import {
  AlertTriangle,
  ArrowDownToLine,
  CheckCircle2,
  CloudDownload,
  FolderGit2,
  FolderInput,
  LoaderCircle,
  Plus,
  RefreshCw,
} from 'lucide-react'
import { hub, errorText, providerLabels, type Asset, type Provider, type Kind, kindNames } from '../platform/api'
import { autoSyncSubscribedAssets } from '../assignments/assignmentModel'
import { assignments, repoKey, scopeDetails, sourceLabel } from '../library/catalog'
import { Alert, DialogButtons, Modal, SearchBox, useTask } from '../components/ui'
import { useHub } from '../app/state'

import {
  type Coordinate,
  type Preview,
  type Group,
  canPull,
  type Candidate,
  upstreamGroups,
  fingerprint,
} from './upstream'
import { useUpstream } from './useUpstream'

const labels = {
  new: '可导入',
  update: '可更新',
  missing: '上游已移除',
  same: '内容一致',
  conflict: '冲突',
}
const platforms = providerLabels
const shortVersion = (v: string) => (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(v) ? v.slice(0, 9) : v)
const groupTitle = (v: string) => (v === 'default' ? '默认组' : v === 'stellar' ? 'Stellar-Enclosure' : v)
function byRepo(groups: Group[]) {
  const all = new Map<string, Group[]>()
  for (const g of groups) {
    const key = repoKey(g.source)
    const channels = all.get(key) || []
    channels.push(g)
    all.set(key, channels)
  }
  return [...all]
    .map(([key, channels]) => ({
      key,
      channels,
      source: channels[0].source,
      count: channels.reduce((n, g) => n + g.assets.length, 0),
    }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))
}

function parseCoordinate(
  kind: Kind,
  provider: Provider,
  input: string,
  ref: string,
  channel: string,
): Coordinate {
  let repo = input.trim().replace(/\/+$/, '')
  if (provider === 'github') {
    repo = repo.replace(/^https:\/\/github\.com\//i, '').replace(/\.git$/i, '')
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('请输入 owner/repo 或完整的 GitHub 仓库地址。')
  } else {
    repo = repo.replace(/^https:\/\/skillhub\.cn\/skills\//i, '')
    if (!/^(?:@[\w.-]+\/)?[\w.-]+$/.test(repo)) throw new Error('请输入 SkillHub 包名或 @命名空间/包名。')
  }
  return { kind, provider, repo, channel: channel.trim() || 'default', ref: ref.trim() }
}

function Compare({
  preview,
  onClose,
  record,
}: {
  preview: Preview
  onClose: () => void
  record: ReturnType<typeof useUpstream>['recordPreview']
}) {
  const { refresh } = useHub()
  const { busy, error, run } = useTask()
  const [checked, setChecked] = useState<string[]>([])
  const [confirm, setConfirm] = useState(false)
  const resourceName = kindNames[preview.kind]
  const [search, setSearch] = useState('')
  const selected = preview.items.filter((a) => checked.includes(a.key))
  const records = selected.filter((a) => a.sync_metadata).length
  const visible = preview.items.filter((a) =>
    [a.name, a.path].join(' ').toLowerCase().includes(search.trim().toLowerCase()),
  )
  const safe = visible.filter(canPull)
  const pickedAll = !!safe.length && safe.every((a) => checked.includes(a.key))
  function close() {
    if (busy) return
    void hub('upstream_discard', { token: preview.token }).catch(() => {})
    onClose()
  }
  function apply() {
    void run(async () => {
      const result = await hub<{ applied: number; synced: number; backup: string }>('upstream_apply', {
        token: preview.token,
        keys: checked,
      })
      const baseMsg = [
        result.applied && '已写入 ' + result.applied + ' 项',
        result.synced && '已对齐 ' + result.synced + ' 条版本记录',
      ]
        .filter(Boolean)
        .join('，')
      let latest = await refresh(baseMsg)
      const autoLinked = await autoSyncSubscribedAssets(latest)
      if (autoLinked > 0) {
        latest = await refresh(`${baseMsg || '已更新上游资源'}，并自动纳入同步 ${autoLinked} 项本机链接`)
      }
      if (latest) record(preview, latest, checked)
      onClose()
    })
  }
  return (
    <Modal wide title={confirm ? '确认写入资源库' : '上游差异预览'} locked={busy} close={close}>
      <div className="modal-body">
        <div className="identity">
          <FolderGit2 />
          <div>
            <strong>{preview.repo}</strong>
            <small>
              {platforms[preview.provider]} · {kindNames[preview.kind]} ·{' '}
              <code>{shortVersion(preview.revision)}</code>
            </small>
          </div>
        </div>
        {!confirm && preview.items.length > 0 && (
          <>
            <SearchBox value={search} set={setSearch} placeholder={'搜索 ' + resourceName + ' 或上游路径'} />
            <div className="row row-wrap">
              <label>
                <input
                  type="checkbox"
                  ref={(el) => {
                    if (el) el.indeterminate = !pickedAll && safe.some((a) => checked.includes(a.key))
                  }}
                  checked={pickedAll}
                  disabled={!safe.length}
                  onChange={() => {
                    const ids = safe.map((a) => a.key)
                    setChecked(
                      pickedAll
                        ? checked.filter((id) => !ids.includes(id))
                        : [...new Set([...checked, ...ids])],
                    )
                  }}
                />
                全选可拉取项 ({safe.length})
              </label>
              <small>按上游内容覆盖，未选项保持原样</small>
            </div>
          </>
        )}
        <div className="candidate-list upstream-list">
          {(confirm ? selected : visible).map((item) => (
            <div className="candidate" key={item.key}>
              <label>
                {!confirm && (
                  <input
                    type="checkbox"
                    checked={checked.includes(item.key)}
                    disabled={!canPull(item)}
                    onChange={(e) =>
                      setChecked(
                        e.target.checked ? [...checked, item.key] : checked.filter((k) => k !== item.key),
                      )
                    }
                  />
                )}
                <span>
                  {item.name}
                  <small>
                    <code>{item.path || '/'}</code> · {item.reason}
                  </small>
                  {item.added + item.changed + item.removed > 0 && (
                    <small className="tabular">
                      新增 {item.added} · 修改 {item.changed} · 移除 {item.removed} 个文件
                    </small>
                  )}
                </span>
              </label>
              <span className={'chip ' + item.status}>
                {item.sync_metadata ? '仅同步版本' : labels[item.status]}
              </span>
            </div>
          ))}
          {!visible.length && !confirm && (
            <p className="pad">
              {preview.items.length ? '没有匹配项' : '没有发现有效的 ' + resourceName + ' 资源。'}
            </p>
          )}
        </div>
        {confirm && (
          <>
            <p>已有文件会先备份，再用上游内容覆盖。保留用途、分组和分配，已链接的工具会立即读到新内容。</p>
            {records > 0 && <small>其中 {records} 项内容一致，只校正版本记录。</small>}
          </>
        )}
        <Alert>{error}</Alert>
      </div>
      <footer className="actions">
        <button
          disabled={busy}
          onClick={
            confirm
              ? () => {
                  setConfirm(false)
                }
              : close
          }
        >
          {confirm ? '返回预览' : '关闭'}
        </button>
        {!confirm ? (
          <button className="primary" disabled={!selected.length} onClick={() => setConfirm(true)}>
            下一步 ({selected.length})
          </button>
        ) : (
          <button className="primary" disabled={busy || !selected.length} onClick={apply}>
            {busy && <LoaderCircle className="spin" />}确认写入 {selected.length} 项
          </button>
        )}
      </footer>
    </Modal>
  )
}

function SourceForm({
  kind: initialKind,
  asset,
  onClose,
  onPreview,
}: {
  kind: Kind
  asset?: Asset
  onClose: () => void
  onPreview: (p: Preview) => void
}) {
  const { data, refresh } = useHub()
  const [kind, setKind] = useState(initialKind)
  const [provider, setProvider] = useState<Provider>('github')
  const [repo, setRepo] = useState('')
  const [ref, setRef] = useState('')
  const [path, setPath] = useState('')
  const { busy, error, run, setError } = useTask()
  return (
    <Modal
      title={asset ? '关联已有 ' + kindNames[kind] : '从上游导入 ' + kindNames[kind]}
      close={onClose}
      locked={busy}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void run(async () => {
            const source = parseCoordinate(kind, provider, repo, ref, 'default')
            const existing = data.assets.find(
              (a) =>
                a.kind === kind &&
                a.upstream &&
                repoKey(a.upstream) === repoKey(source) &&
                a.upstream.ref === source.ref,
            )
            if (existing?.upstream) source.channel = existing.upstream.channel
            if (asset) {
              await hub('upstream_bind', {
                ...source,
                asset_id: asset.id,
                updated_at: asset.updated_at,
                path: path.trim(),
              })
              onClose()
              const latest = await refresh('已关联上游，保留本地内容')
              const autoLinked = await autoSyncSubscribedAssets(latest, [asset.id])
              if (autoLinked > 0) {
                await refresh(`已关联上游，并自动纳入同步 ${autoLinked} 项本机链接`)
              }
            } else onPreview(await hub<Preview>('upstream_preview', source))
          })
        }}
      >
        <div className="modal-body">
          {asset && (
            <div className="assignment-identities">
              <div>
                <strong>{asset.name}</strong>
                <small>{sourceLabel(asset)}</small>
                <small>
                  作用域 ·{' '}
                  {scopeDetails(asset, assignments([asset], data.targets).get(asset.id) || []).join('、')}
                </small>
              </div>
            </div>
          )}
          {!asset && (
            <div className="segments" role="group" aria-label="导入资源类型">
              {(['skill', 'subagent'] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  disabled={busy}
                  aria-pressed={kind === value}
                  onClick={() => {
                    setKind(value)
                    setError('')
                    if (value === 'subagent' && provider !== 'github') {
                      setProvider('github')
                      setRepo('')
                      setRef('')
                    }
                  }}
                >
                  {kindNames[value]}
                </button>
              ))}
            </div>
          )}
          <div className="segments" role="group" aria-label="上游平台">
            {(['github', 'skillhub'] as const)
              .filter((v) => kind === 'skill' || v === 'github')
              .map((v) => (
                <button
                  key={v}
                  disabled={busy}
                  type="button"
                  aria-pressed={v === provider}
                  onClick={() => {
                    setProvider(v)
                    setError('')
                    setRepo('')
                    setRef('')
                  }}
                >
                  {platforms[v]}
                </button>
              ))}
          </div>
          <label>
            {provider === 'github' ? '公开仓库地址' : 'SkillHub 包名'}
            <input
              required
              value={repo}
              disabled={busy}
              placeholder={
                provider === 'github'
                  ? 'owner/repo 或 https://github.com/owner/repo'
                  : 'slug 或 @namespace/slug'
              }
              onChange={(e) => setRepo(e.target.value)}
            />
          </label>
          {asset && (
            <label>
              {kind === 'skill' ? '上游相对目录' : '仓库内 TOML 文件路径'}
              <input
                value={path}
                spellCheck={false}
                disabled={busy}
                required={kind === 'subagent'}
                placeholder={
                  kind === 'skill'
                    ? '例如 skills/example，根目录留空'
                    : '例如 categories/core/api-designer.toml'
                }
                onChange={(e) => setPath(e.target.value)}
              />
            </label>
          )}
          <label>
            {provider === 'github' ? '跟踪分支或标签' : '指定版本'}
            <input
              value={ref}
              disabled={busy}
              placeholder={provider === 'github' ? '默认分支' : '留空跟踪最新版'}
              onChange={(e) => setRef(e.target.value)}
            />
          </label>
          <small>
            {asset
              ? '关联时保留正文。以后主动拉取时，上游文件会覆盖本地内容。'
              : '预览会从上游下载并比对文件。只写入你选中的资源，不创建链接。'}
          </small>
          <Alert>{error}</Alert>
        </div>
        <DialogButtons
          close={onClose}
          action={asset ? '确认关联' : busy ? '正在读取上游' : '预览 ' + kindNames[kind]}
          disabled={!repo.trim()}
          busy={busy}
        />
      </form>
    </Modal>
  )
}

type Check = { item?: Candidate; error?: string; checking?: boolean }
export const hasDifference = (check?: Check) =>
  !!check && (!!check.error || (!!check.item && (check.item.status !== 'same' || check.item.sync_metadata)))

export function UpdateBadge({ check }: { check?: Check }) {
  if (!check) return null
  if (check.checking)
    return (
      <span className="update-badge">
        <LoaderCircle className="spin" />
        比对中
      </span>
    )
  const { item, error } = check
  if (!item && !error) return null
  const label = error ? '检查失败' : item?.sync_metadata ? '待对齐' : labels[item!.status]
  const blocked = error || item?.status === 'conflict' || item?.status === 'missing'
  const diff = hasDifference(check)
  return (
    <span
      className={'update-badge ' + (blocked ? 'blocked' : diff ? 'different' : 'same')}
      title={error || item?.reason}
    >
      {blocked ? <AlertTriangle /> : !diff ? <CheckCircle2 /> : null}
      {label}
    </span>
  )
}

export function useLibraryUpstream() {
  const { data } = useHub()
  const sync = useUpstream()
  const [editing, setEditing] = useState<{ kind: Kind; asset?: Asset }>()
  const [preview, setPreview] = useState<Preview>()
  const [choices, setChoices] = useState<Group[]>()
  const [pending, setPending] = useState('')
  const [error, setError] = useState('')
  const [pull, setPull] = useState<{ assets: Asset[]; title: string }>()
  const locked = sync.running || !!pending
  const checks = useMemo(() => {
    const map = new Map<string, Check>()
    for (const g of upstreamGroups(data.assets)) {
      const info = sync.checks[g.id]
      const checking = sync.active.includes(g.id) || pending === g.id
      if (checking || (info && info.fingerprint === fingerprint(g))) {
        const items = new Map(info?.items.map((i) => [i.asset_id, i]))
        for (const a of g.assets) map.set(a.id, { checking, error: info?.error, item: items.get(a.id) })
      }
    }
    return map
  }, [data.assets, sync.checks, sync.active, pending])

  function showPreview(next: Preview) {
    sync.recordPreview(next, data)
    setPreview(next)
    setEditing(undefined)
  }
  async function compare(group: Group, registeredOnly = true) {
    setPending(group.id)
    setChoices(undefined)
    setError('')
    try {
      showPreview(
        await hub<Preview>('upstream_preview', { ...group.source, registered_only: registeredOnly }),
      )
    } catch (e) {
      setError(group.source.repo + ' · ' + errorText(e))
    } finally {
      setPending('')
    }
  }
  function previewGroup(assets: Asset[], discover = false) {
    const groups = upstreamGroups(assets)
    if (groups.length > 1) setChoices(groups)
    else if (groups.length) void compare(groups[0], !discover)
  }

  return {
    sync,
    locked,
    checks,
    error,
    setError,
    previewGroup,
    add: (kind: Kind, asset?: Asset) => setEditing({ kind, asset }),
    check: (assets: Asset[]) => {
      setError('')
      void sync.run(upstreamGroups(assets), false)
    },
    pull: (assets: Asset[], title: string) => {
      sync.clear()
      setError('')
      setPull({ assets, title })
    },
    dialogs: (
      <>
        {choices && (
          <Modal title="选择要预览的上游" close={() => setChoices(undefined)}>
            <div className="modal-body">
              {choices.map((g) => (
                <button key={g.id} onClick={() => void compare(g)}>
                  {kindNames[g.source.kind]} · {groupTitle(g.source.channel)} · {g.source.ref || '默认版本'} ·{' '}
                  {g.assets.length} 项
                </button>
              ))}
            </div>
          </Modal>
        )}
        {editing && <SourceForm {...editing} onClose={() => setEditing(undefined)} onPreview={showPreview} />}
        {preview && (
          <Compare preview={preview} record={sync.recordPreview} onClose={() => setPreview(undefined)} />
        )}
        {pull && (
          <PullDialog
            {...pull}
            sync={sync}
            close={() => {
              sync.clear()
              setPull(undefined)
            }}
          />
        )}
      </>
    ),
  }
}
export type LibraryUpstream = ReturnType<typeof useLibraryUpstream>

export function LibraryBar({
  manager,
  scope,
  selected,
  filtered,
  kind,
  changedOnly,
  toggleChanges,
  query,
  onQueryChange,
  shortcut,
  visibleCount,
  importLocal,
  create,
}: {
  manager: LibraryUpstream
  scope: Asset[]
  selected: boolean
  filtered: boolean
  kind: Kind | 'all'
  changedOnly: boolean
  toggleChanges: () => void
  query: string
  onQueryChange: (q: string) => void
  shortcut?: string
  visibleCount: number
  importLocal: () => void
  create: () => void
}) {
  const { data } = useHub()
  const { sync, locked, checks, error } = manager
  const progress = sync.progress
  const tracked = scope.filter((a) => a.upstream)
  const totalCount = data.assets.length
  const skillCount = data.assets.filter((a) => a.kind === 'skill').length
  const subagentCount = totalCount - skillCount
  const changes = tracked.filter((a) => hasDifference(checks.get(a.id))).length
  const limited = selected || filtered || changedOnly
  const checkTitle = sync.running && !progress?.apply ? '检查中…' : selected ? '检查所选' : '检查更新'
  const showCheck = progress && !progress.apply
  const pullTitle = selected ? '拉取所选' : filtered || changedOnly ? '拉取筛选项' : '全部拉取'
  const countTooltip = `${skillCount} Skill` + (subagentCount > 0 ? ` · ${subagentCount} Subagent` : '')
  return (
    <>
      <header className="library-bar">
        <div className="library-bar-title">
          <h1>资源库</h1>
          <code className="library-bar-meta" title={countTooltip}>
            {filtered || changedOnly ? `${visibleCount} / ${totalCount}` : totalCount}
          </code>
        </div>
        <SearchBox
          value={query}
          set={onQueryChange}
          placeholder="搜索名称、用途、标签、仓库或项目"
          shortcut={shortcut}
        />
        <div className="library-actions">
          <button
            type="button"
            disabled={locked || !tracked.length}
            onClick={() => manager.check(tracked)}
            aria-label={checkTitle}
            title={'检查 ' + tracked.length + ' 项已关联上游资源'}
          >
            <RefreshCw className={sync.running && !progress?.apply ? 'spin' : ''} />
            <span>{checkTitle}</span>
            {!limited && !!tracked.length && <code>{tracked.length}</code>}
          </button>
          <button
            type="button"
            aria-label={pullTitle}
            disabled={locked || !tracked.length}
            onClick={() => manager.pull(tracked, pullTitle)}
          >
            <ArrowDownToLine />
            <span>{pullTitle}</span>
            {limited && !!tracked.length && <code>{tracked.length}</code>}
          </button>
          <span className="action-divider" aria-hidden="true" />
          <button
            type="button"
            disabled={locked}
            onClick={() => manager.add(kind === 'subagent' ? 'subagent' : 'skill')}
          >
            <CloudDownload />
            <span>从上游导入</span>
          </button>
          <button type="button" aria-label="导入本地资源" onClick={importLocal}>
            <FolderInput />
            <span>导入资源</span>
          </button>
          <button type="button" className="primary" aria-label="新建本地资源" onClick={create}>
            <Plus />
            <span>新建本地</span>
          </button>
        </div>
      </header>
      {error && (
        <div className="library-alert-strip">
          <Alert>
            {error}{' '}
            <button type="button" className="link" onClick={() => manager.setError('')}>
              关闭
            </button>
          </Alert>
        </div>
      )}
      {(showCheck || changes > 0 || changedOnly) && (
        <div className="sync-progress" role="status">
          {showCheck && (
            <>
              <span className="tabular">
                {progress.finished ? (progress.stopping ? '检查已停止' : '检查完成') : '正在比对上游文件'} ·{' '}
                <code>
                  {progress.done} / {progress.total}
                </code>{' '}
                组
              </span>
              {!progress.finished && <progress max={progress.total} value={progress.done} />}
              {!!progress.errors.length && (
                <details className="check-errors">
                  <summary>{progress.errors.length} 组检查失败</summary>
                  {progress.errors.map((message, index) => (
                    <p key={index}>{message}</p>
                  ))}
                </details>
              )}
            </>
          )}
          {(changes > 0 || changedOnly) && !sync.running && (
            <>
              <span className="sync-diff-summary">
                <code>{changes}</code> 项有差异或需处理
              </span>
              <button type="button" className="link" aria-pressed={changedOnly} onClick={toggleChanges}>
                {changedOnly ? '显示全部资源' : '只看差异'}
              </button>
            </>
          )}
          {showCheck && !changes && !changedOnly && progress.finished && !!progress.same && (
            <span className="tabular">上次检查 {progress.same} 项内容一致</span>
          )}
          {showCheck &&
            (progress.finished ? (
              <button type="button" className="link" onClick={sync.clear}>
                收起
              </button>
            ) : (
              <button type="button" className="link" disabled={progress.stopping} onClick={sync.cancel}>
                {progress.stopping ? '等待当前请求结束' : '停止检查'}
              </button>
            ))}
        </div>
      )}
    </>
  )
}

function PullDialog({
  assets,
  title,
  sync,
  close,
}: {
  assets: Asset[]
  title: string
  sync: ReturnType<typeof useUpstream>
  close: () => void
}) {
  const skills = assets.filter((a) => a.kind === 'skill').length
  const agents = assets.length - skills
  const [includeSkills, setSkills] = useState(skills > 0)
  const [includeAgents, setAgents] = useState(!skills && agents > 0)
  const pull = upstreamGroups(assets.filter((a) => (a.kind === 'skill' ? includeSkills : includeAgents)))
  const scopedRepos = byRepo(pull)
  const inScope = pull.reduce((sum, g) => sum + g.assets.length, 0)
  const { progress, running } = sync
  const finishPull = () => {
    if (!running) close()
  }
  return (
    <Modal
      wide
      title={progress?.finished ? (progress.stopping ? '拉取已停止' : '拉取结果') : title}
      locked={running}
      close={finishPull}
    >
      <div className="modal-body">
        {!progress ? (
          <>
            {skills > 0 && agents > 0 && (
              <div className="pull-types">
                <label>
                  <input
                    type="checkbox"
                    checked={includeSkills}
                    onChange={(e) => setSkills(e.target.checked)}
                  />
                  Skill · <code>{skills}</code>
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={includeAgents}
                    onChange={(e) => setAgents(e.target.checked)}
                  />
                  Subagent · <code>{agents}</code>
                </label>
              </div>
            )}
            <p className="tabular">
              将检查 {scopedRepos.length} 个来源的 {inScope}{' '}
              项已关联资源，自动拉取全部差异。本地维护项不受影响。
            </p>
            <div className="pull-warning">
              <strong>以上游为准，覆盖本地文件</strong>
              <p>
                更新前会备份。分类、标签和分配保留，已链接的工具会立即使用新内容。跳过缺失或冲突项，不导入新资源。
              </p>
              {includeAgents && (
                <p>
                  代理指令、模型和权限配置也会被替换。要保留自定义版本，请先转为本地维护或跟踪自己的 Fork。
                </p>
              )}
            </div>
            <div className="confirm-list pull-list">
              {scopedRepos.map((r) => (
                <div key={r.key}>
                  <strong>{r.source.repo}</strong>
                  <code>{r.count} 项</code>
                </div>
              ))}
            </div>
          </>
        ) : (
          <>
            <div className="pull-state" role="status">
              <strong className="tabular">
                {progress.finished ? '已处理' : progress.stopping ? '正在完成已开始的请求' : '正在检查并拉取'}{' '}
                {progress.done} / {progress.total} 组
              </strong>
              <progress max={progress.total} value={progress.done} />
              <p className="tabular">
                更新 {progress.applied} 项 · 对齐版本 {progress.synced} 项 · 已一致 {progress.same} 项 · 跳过{' '}
                {progress.blocked} 项 · 失败 {progress.errors.length} 组
              </p>
              {progress.finished && progress.done < progress.total && (
                <p className="tabular">未开始的 {progress.total - progress.done} 组保持原样。</p>
              )}
              {sync.active.length > 0 && (
                <small>
                  {pull
                    .filter((g) => sync.active.includes(g.id))
                    .map((g) => g.source.repo)
                    .join('、')}
                </small>
              )}
            </div>
            {progress.blocked > 0 && <p>已跳过上游缺失或冲突的资源。可在相应来源的预览中查看具体原因。</p>}
            <Alert>{progress.errors.join('\n')}</Alert>
          </>
        )}
      </div>
      <footer className="actions">
        {!progress && <button onClick={finishPull}>取消</button>}
        {!progress && (
          <button
            className="primary"
            disabled={!inScope}
            onClick={() => {
              void sync.run(pull, true)
            }}
          >
            确认拉取 {inScope} 项
          </button>
        )}
        {running && (
          <button disabled={progress?.stopping} onClick={sync.cancel}>
            停止后续拉取
          </button>
        )}
        {progress?.finished && (
          <button className="primary" onClick={finishPull}>
            完成
          </button>
        )}
      </footer>
    </Modal>
  )
}
