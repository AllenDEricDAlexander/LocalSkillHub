import { useMemo, useState } from 'react'
import {
  Box,
  ChevronRight,
  Download,
  ExternalLink,
  FolderGit2,
  LoaderCircle,
  Plus,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react'
import { hub, errorText, openSource, providerLabels, type Asset, type Provider, type Upstream } from './api'
import { assignments, defaults, repoKey, saveFilters, scopeDetails, sourceLabel, textMatch } from './catalog'
import { Alert, DialogButtons, Empty, Modal, SearchBox, useTask } from './ui'
import { useHub } from './state'

type Coordinate = Pick<Upstream, 'provider' | 'repo' | 'channel' | 'ref'>
type Group = { id: string; source: Coordinate; assets: Asset[]; revisions: string[] }
type Candidate = {
  key: string
  name: string
  path: string
  asset_id: string
  status: keyof typeof labels
  reason: string
  added: number
  removed: number
  changed: number
}
type Preview = Coordinate & { token: string; revision: string; items: Candidate[] }
type Check = { revision?: string; error?: string; busy?: boolean }
const labels = {
  new: '可导入',
  update: '可更新',
  modified: '本地有修改',
  missing: '上游已移除',
  same: '内容一致',
  conflict: '冲突',
}
const platforms = providerLabels
const shortVersion = (v: string) => (v.match(/^[a-f0-9]{40}$/i) ? v.slice(0, 9) : v)
const identifier = (s: Coordinate) => [s.provider, s.repo, s.channel, s.ref].join(':')
const groupTitle = (v: string) => (v === 'default' ? '默认组' : v === 'stellar' ? 'Stellar-Enclosure' : v)
const releaseKey = (s: Coordinate) => [repoKey(s), s.ref].join(':')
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

function upstreamGroups(assets: Asset[]) {
  const list = new Map<string, Group>()
  for (const a of assets) {
    if (!a.upstream) continue
    const { provider, repo, channel, ref, revision } = a.upstream
    const source = { provider, repo, channel, ref }
    const id = identifier(source)
    const group: Group = list.get(id) ?? { id, source, assets: [], revisions: [] }
    group.assets.push(a)
    if (!group.revisions.includes(revision)) group.revisions.push(revision)
    list.set(id, group)
  }
  return Array.from(list.values()).sort(
    (a, b) => b.assets.length - a.assets.length || a.source.repo.localeCompare(b.source.repo),
  )
}

function parseCoordinate(provider: Provider, input: string, ref: string, channel: string): Coordinate {
  let repo = input.trim().replace(/\/+$/, '')
  if (provider === 'github') {
    repo = repo.replace(/^https:\/\/github\.com\//i, '').replace(/\.git$/i, '')
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('请输入 owner/repo 或完整的 GitHub 仓库地址。')
  } else {
    repo = repo.replace(/^https:\/\/skillhub\.cn\/skills\//i, '')
    if (!/^(?:@[\w.-]+\/)?[\w.-]+$/.test(repo)) throw new Error('请输入 SkillHub 包名或 @命名空间/包名。')
  }
  return { provider, repo, channel: channel.trim() || 'default', ref: ref.trim() }
}
function statusText(group: Group, info?: Check) {
  if (!info) return '未检查'
  if (info.busy) return '检查中…'
  if (info.error) return '检查失败'
  if (group.revisions.every((r) => !r)) return '待比对内容'
  return group.revisions.every((r) => r === info.revision) ? '版本一致' : '版本有差异'
}

function Compare({ preview, onClose }: { preview: Preview; onClose: () => void }) {
  const { refresh } = useHub()
  const { busy, error, run } = useTask()
  const [checked, setChecked] = useState<string[]>([])
  const [confirm, setConfirm] = useState(false)
  const [approve, setApprove] = useState(false)
  const [search, setSearch] = useState('')
  const selected = preview.items.filter((a) => checked.includes(a.key))
  const modified = selected.some((a) => a.status === 'modified')
  const visible = preview.items.filter((a) =>
    [a.name, a.path].join(' ').toLowerCase().includes(search.trim().toLowerCase()),
  )
  const safe = visible.filter((a) => a.status === 'new' || a.status === 'update')
  const pickedAll = !!safe.length && safe.every((a) => checked.includes(a.key))
  function close() {
    if (busy) return
    void hub('upstream_discard', { token: preview.token }).catch(() => {})
    onClose()
  }
  function apply() {
    void run(async () => {
      const result = await hub<{ applied: number; backup: string }>('upstream_apply', {
        token: preview.token,
        keys: checked,
        allow_modified: modified && approve,
      })
      onClose()
      await refresh(
        '已写入 ' +
          result.applied +
          ' 个 Skill' +
          (selected.some((a) => a.status !== 'new') ? '，原版本已备份' : ''),
      )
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
              {platforms[preview.provider]} · {groupTitle(preview.channel)} · {shortVersion(preview.revision)}
            </small>
          </div>
        </div>
        {!confirm && preview.items.length > 0 && (
          <>
            <SearchBox value={search} set={setSearch} placeholder="搜索 Skill 或上游路径" />
            <div className="row row-wrap">
              <label>
                <input
                  type="checkbox"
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
                全选当前可导入、可更新项 ({safe.length})
              </label>
              <small>本地定制需单独选择</small>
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
                    disabled={!['new', 'update', 'modified'].includes(item.status)}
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
                    {item.path || '仓库根目录'} · {item.reason}
                  </small>
                  {item.added + item.changed + item.removed > 0 && (
                    <small>
                      新增 {item.added} · 修改 {item.changed} · 移除 {item.removed} 个文件
                    </small>
                  )}
                </span>
              </label>
              <span className={'chip ' + item.status}>{labels[item.status]}</span>
            </div>
          ))}
          {!visible.length && !confirm && (
            <p className="pad">
              {preview.items.length ? '没有符合条件的 Skill' : '没有发现包含 SKILL.md 的有效目录。'}
            </p>
          )}
        </div>
        {confirm && (
          <>
            <p>将备份现有版本，保留本地分类和标签。已关联的软链接会立即读取更新后的内容。</p>
            {modified && (
              <label className="risk">
                <input type="checkbox" checked={approve} onChange={(e) => setApprove(e.target.checked)} />
                我已核对所选的本地修改，同意用上游版本替换。
              </label>
            )}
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
                  setApprove(false)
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
          <button
            className={modified ? 'danger' : 'primary'}
            disabled={busy || !selected.length || (modified && !approve)}
            onClick={apply}
          >
            {busy && <LoaderCircle className="spin" />}确认写入 {selected.length} 项
          </button>
        )}
      </footer>
    </Modal>
  )
}

function SourceForm({
  asset,
  onClose,
  onPreview,
}: {
  asset?: Asset
  onClose: () => void
  onPreview: (p: Preview) => void
}) {
  const { data, refresh } = useHub()
  const [provider, setProvider] = useState<Provider>('github')
  const [repo, setRepo] = useState('')
  const [channel, setChannel] = useState('default')
  const [ref, setRef] = useState('')
  const [path, setPath] = useState('')
  const { busy, error, run } = useTask()
  return (
    <Modal title={asset ? '关联已有 Skill' : '从上游导入'} close={onClose} locked={busy}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void run(async () => {
            const source = parseCoordinate(provider, repo, ref, channel)
            if (asset) {
              await hub('upstream_bind', {
                ...source,
                asset_id: asset.id,
                updated_at: asset.updated_at,
                path: path.trim(),
              })
              onClose()
              await refresh('已关联上游，保留本地内容')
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
          <div className="segments">
            {(['github', 'skillhub'] as const).map((v) => (
              <button
                key={v}
                disabled={busy}
                type="button"
                aria-pressed={v === provider}
                onClick={() => {
                  setProvider(v)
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
              上游相对目录
              <input
                value={path}
                spellCheck={false}
                disabled={busy}
                placeholder="例如 skills/example，根目录留空"
                onChange={(e) => setPath(e.target.value)}
              />
            </label>
          )}
          <div className="fields">
            <label>
              {provider === 'github' ? '跟踪分支或标签' : '指定版本'}
              <input
                value={ref}
                disabled={busy}
                placeholder={provider === 'github' ? '默认分支' : '留空跟踪最新版'}
                onChange={(e) => setRef(e.target.value)}
              />
            </label>
            <label>
              组别
              <input
                disabled={busy}
                maxLength={64}
                value={channel}
                placeholder="default"
                onChange={(e) => setChannel(e.target.value)}
              />
            </label>
          </div>
          <small>
            {asset
              ? '将库内目录移至指定来源分组，不下载或替换正文。首次更新时按本地定制保护。请核对仓库与相对目录。'
              : '同一仓库的不同组别可独立维护。预览仅将文件下载到本机缓存，不会创建链接。'}
          </small>
          <Alert>{error}</Alert>
        </div>
        <DialogButtons
          close={onClose}
          action={asset ? '移动并关联' : busy ? '正在读取上游' : '预览 Skill'}
          disabled={!repo.trim()}
          busy={busy}
        />
      </form>
    </Modal>
  )
}

export function Sources() {
  const {
    data: { assets, targets },
    go,
  } = useHub()
  const groups = useMemo(() => upstreamGroups(assets), [assets])
  const assigned = useMemo(() => assignments(assets, targets), [assets, targets])
  const local = assets.filter((a) => a.kind === 'skill' && !a.upstream)
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [filter, setFilter] = useState('')
  const [unbound, setUnbound] = useState(false)
  const [editing, setEditing] = useState<{ asset?: Asset }>()
  const [preview, setPreview] = useState<Preview>()
  const [pending, setPending] = useState('')
  const [checks, setChecks] = useState<Record<string, Check>>({})
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [checking, setChecking] = useState(false)
  const external = useTask()
  const search = filter.trim().toLowerCase()
  const repositories = byRepo(groups)
  const shown = repositories.filter((r) =>
    r.channels.some((g) =>
      [g.source.repo, g.source.channel, g.source.provider, ...g.assets.map((a) => a.name)]
        .join(' ')
        .toLowerCase()
        .includes(search),
    ),
  )
  const filtered = shown.flatMap((r) => r.channels)
  const untracked = local.filter((a) => textMatch(a, search, assigned.get(a.id)))
  async function check(group: Group) {
    setChecks((c) => ({ ...c, [releaseKey(group.source)]: { busy: true } }))
    let result: Check
    try {
      result = await hub<Check>('upstream_check', group.source)
    } catch (e) {
      result = { error: errorText(e) }
    }
    setChecks((c) => ({ ...c, [releaseKey(group.source)]: result }))
  }
  async function checkAll() {
    setChecking(true)
    try {
      const queue = [...new Map(filtered.map((g) => [releaseKey(g.source), g])).values()]
      const worker = async () => {
        while (queue.length) {
          const group = queue.shift()
          if (group) await check(group)
        }
      }
      await Promise.all([worker(), worker(), worker()])
    } finally {
      setChecking(false)
    }
  }
  async function compare(group: Group, only = true) {
    setPending(group.id)
    setErrors((err) => ({ ...err, [group.id]: '' }))
    try {
      const next = await hub<Preview>('upstream_preview', {
        ...group.source,
        registered_only: only,
      })
      setPreview(next)
      setChecks((current) => ({ ...current, [releaseKey(group.source)]: { revision: next.revision } }))
    } catch (e) {
      setErrors((err) => ({ ...err, [group.id]: errorText(e) }))
    } finally {
      setPending('')
    }
  }
  const count = groups.reduce((n, g) => n + g.assets.length, 0)
  return (
    <div className="sources">
      <div className="page-heading">
        <div>
          <h1>上游更新</h1>
          <p>
            {repositories.length} 个来源 · {groups.length} 组 · {count} 个已关联 Skill
          </p>
        </div>
        <div className="buttons">
          {!unbound && (
            <button disabled={checking || !!pending || !filtered.length} onClick={checkAll}>
              <RefreshCw className={checking ? 'spin' : ''} />
              {checking ? '检查中…' : search ? '检查筛选结果' : '检查更新'}
            </button>
          )}
          <button disabled={!!pending} className="primary" onClick={() => setEditing({})}>
            <Plus />
            从上游导入
          </button>
        </div>
      </div>
      <Alert>{external.error}</Alert>
      <div className="catalog-switch">
        <div className="type-tabs">
          <button
            aria-pressed={!unbound}
            onClick={() => {
              setUnbound(false)
              setFilter('')
            }}
          >
            上游来源<span>{repositories.length}</span>
          </button>
          <button
            aria-pressed={unbound}
            onClick={() => {
              setUnbound(true)
              setFilter('')
            }}
          >
            未关联<span>{local.length}</span>
          </button>
        </div>
        <SearchBox
          value={filter}
          set={setFilter}
          placeholder={unbound ? '搜索本地 Skill' : '搜索仓库、包名或 Skill'}
        />
      </div>
      {!unbound ? (
        <>
          {!filtered.length && (
            <Empty
              title={filter ? '未找到来源' : '还没有关联的来源'}
              icon={<FolderGit2 />}
              description="支持公开 GitHub 仓库和 SkillHub 技能包。"
            />
          )}
          {shown.length > 0 && (
            <div className="source-columns">
              <span>上游仓库 / 包名</span>
              <span>本地分组</span>
              <span>版本状态</span>
              <span>操作</span>
            </div>
          )}
          {shown.map(({ source, channels, key, count }) => {
            const github = source.provider === 'github'
            const addr = (github ? 'https://github.com/' : 'https://skillhub.cn/skills/') + source.repo
            return (
              <section className="source-group" key={key}>
                <div className="group-name">
                  {github ? <FolderGit2 /> : <Box />}
                  <div>
                    <button
                      className="source-link"
                      type="button"
                      title={'在浏览器中打开 ' + source.repo}
                      disabled={external.busy}
                      onClick={() => external.run(() => openSource(addr))}
                    >
                      <strong>{source.repo}</strong>
                      <ExternalLink />
                    </button>
                    <small>
                      {platforms[source.provider]} · {channels.length} 组 ·{' '}
                      <button
                        className="link repo-shortcut"
                        type="button"
                        aria-label={'在资源库查看 ' + source.repo + ' 的 ' + count + ' 个 Skill'}
                        onClick={() => {
                          saveFilters({ ...defaults, kind: 'skill', upstream: key })
                          go('library')
                        }}
                      >
                        查看 {count} 个 Skill <ChevronRight />
                      </button>
                    </small>
                  </div>
                </div>
                <div className="channel-stack">
                  {channels.map((g) => {
                    const info = checks[releaseKey(g.source)]
                    const busy = pending === g.id
                    const custom = g.assets.filter((a) => a.upstream?.modified).length
                    const open = expanded.has(g.id)
                    return (
                      <div className="source-channel" key={g.id}>
                        <div className="group-row">
                          <button
                            aria-expanded={open}
                            className="channel-label"
                            onClick={() => {
                              const next = new Set(expanded)
                              if (open) next.delete(g.id)
                              else next.add(g.id)
                              setExpanded(next)
                            }}
                          >
                            <ChevronRight />
                            <span>
                              {groupTitle(g.source.channel)} · {g.assets.length}
                              {custom > 0 && (
                                <small>
                                  <ShieldCheck />
                                  {custom} 项受保护
                                </small>
                              )}
                            </span>
                          </button>
                          <div className="group-status">
                            <strong>{busy ? '正在获取上游文件…' : statusText(g, info)}</strong>
                            <small>
                              {g.revisions.length > 1
                                ? '多个本地版本'
                                : g.revisions[0]
                                  ? shortVersion(g.revisions[0])
                                  : '未记录版本'}
                              {info?.revision ? ' → ' + shortVersion(info.revision) : ''}
                              {g.source.ref ? ' · ' + g.source.ref : ''}
                            </small>
                          </div>
                          <div className="buttons">
                            <button
                              className="icon-btn"
                              title="检查仓库版本"
                              aria-label={'检查 ' + g.id}
                              disabled={!!pending || checking || info?.busy}
                              onClick={() => check(g)}
                            >
                              <RefreshCw className={info?.busy ? 'spin' : ''} />
                            </button>
                            <button
                              title={g.source.repo + ' · ' + groupTitle(g.source.channel)}
                              disabled={!!pending || checking}
                              onClick={() => compare(g)}
                            >
                              {busy ? <LoaderCircle className="spin" /> : <Download />}预览更新
                            </button>
                          </div>
                        </div>
                        {open && (
                          <div className="group-files">
                            <div className="row row-wrap">
                              <small>Skill 和上游原始目录</small>
                              <button
                                className="link"
                                disabled={!!pending || checking}
                                onClick={() => compare(g, false)}
                              >
                                查找上游新增资源
                              </button>
                            </div>
                            {g.assets.map((a) => (
                              <div className="group-member" key={a.id}>
                                <strong>{a.name}</strong>
                                <code>{a.upstream?.path || '/'}</code>
                                <small>
                                  {a.upstream?.modified ? '本地定制 · ' : ''}
                                  {shortVersion(a.upstream?.revision || '') || '未记录版本'}
                                </small>
                              </div>
                            ))}
                          </div>
                        )}
                        <Alert>{errors[g.id] || info?.error}</Alert>
                      </div>
                    )
                  })}
                </div>
              </section>
            )
          })}
        </>
      ) : (
        <>
          {!untracked.length && (
            <Empty
              icon={<FolderGit2 />}
              title="没有符合条件的资源"
              description="已关联上游的资源显示在来源分组中。"
            />
          )}
          {untracked.map((a) => (
            <div className="unbound-item" key={a.id}>
              <div className="flex">
                <strong>{a.name}</strong>
                <small>
                  {sourceLabel(a)} · {a.category}
                </small>
                <small>作用域 · {scopeDetails(a, assigned.get(a.id) || []).join('、')}</small>
              </div>
              <button onClick={() => setEditing({ asset: a })}>关联来源</button>
            </div>
          ))}
        </>
      )}
      {editing && (
        <SourceForm
          asset={editing.asset}
          onClose={() => setEditing(undefined)}
          onPreview={(p) => {
            setPreview(p)
            setEditing(undefined)
          }}
        />
      )}
      {preview && <Compare preview={preview} onClose={() => setPreview(undefined)} />}
    </div>
  )
}
