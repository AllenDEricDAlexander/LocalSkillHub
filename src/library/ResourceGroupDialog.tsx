import { useState } from 'react'
import { Folder, GitFork } from 'lucide-react'
import { hub, providerLabels, type Asset } from '../platform/api'
import { autoSyncSubscribedAssets } from '../assignments/assignmentModel'
import { assignments, scopeDetails } from './catalog'
import { useHub } from '../app/state'
import { useT } from '../i18n'
import { Alert, DialogButtons, Modal, ResourceIcon, Select, useTask } from '../components/ui'

type Action = 'local' | 'fork'

function githubRepo(value: string, translate: (s: string) => string) {
  const repo = value
    .trim()
    .replace(/\/+$/, '')
    .replace(/^https:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
  const segment = '[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}'
  if (!new RegExp('^' + segment + '/' + segment + '$').test(repo)) {
    throw new Error(translate('请输入 GitHub 的 owner/repo 或 https://github.com/owner/repo 地址。'))
  }
  return repo
}

function localGroupName(asset: Asset) {
  return asset.group?.trim() || asset.category
}

export function ResourceGroupDialog({ assets, close }: { assets: Asset[]; close: () => void }) {
  const t = useT()
  const { data, refresh, setChecked } = useHub()
  const { busy, error, run, setError } = useTask()
  const [action, setAction] = useState<Action>('local')
  const [localGroup, setLocalGroup] = useState(() => {
    const groups = new Set(assets.map((asset) => asset.group || ''))
    return assets.every((asset) => !asset.upstream) && groups.size === 1 ? assets[0]?.group || '' : ''
  })
  const [forkGroup, setForkGroup] = useState('')
  const [repo, setRepo] = useState('')
  const [ref, setRef] = useState('')
  const selectedIds = new Set(assets.map((asset) => asset.id))
  const sources = assets.map((asset) => asset.upstream || asset.managed_source)
  const firstSource = sources[0]
  const forkSource =
    firstSource?.provider === 'github' &&
    sources.every(
      (source) =>
        source?.provider === 'github' && source.repo.toLowerCase() === firstSource.repo.toLowerCase(),
    )
      ? firstSource
      : undefined
  const tracked = assets.filter((asset) => !!asset.upstream).length
  const localGroups = Array.from(
    new Set(
      data.assets
        .filter((asset) => !asset.upstream)
        .map(localGroupName)
        .filter(Boolean),
    ),
  ).sort((a, b) => a.localeCompare(b, 'zh-CN'))
  const assigned = assignments(assets, data.targets)
  const scopes = new Set(assets.flatMap((asset) => (assigned.get(asset.id) || []).map((scope) => scope.id)))

  if (!assets.length) return null

  function submit() {
    void run(async () => {
      const group = (action === 'local' ? localGroup : forkGroup).trim()
      const payload = {
        assets: assets.map(({ id, updated_at }) => ({ id, updated_at })),
        action,
        group,
      }
      let result: { updated: number }
      if (action === 'fork') {
        if (!forkSource) throw new Error(t('只有同一个 GitHub 来源的资源可以一起改用 Fork。'))
        const fork = githubRepo(repo, t)
        if (fork.toLowerCase() === forkSource.repo.toLowerCase()) {
          throw new Error(t('请填写自己 Fork 后的另一个 GitHub 仓库。'))
        }
        result = await hub<{ updated: number }>('resource_group', { ...payload, repo: fork, ref: ref.trim() })
      } else {
        result = await hub<{ updated: number }>('resource_group', payload)
      }
      const msg = !result.updated
        ? t('所选资源已是该配置')
        : action === 'fork'
          ? t('已为 {count} 项资源设置 Fork 来源', { count: result.updated })
          : t('已保存 {count} 项资源的本地分组', { count: result.updated })
      const latest = await refresh(msg)
      const autoLinked = await autoSyncSubscribedAssets(
        latest,
        assets.map((a) => a.id),
      )
      if (autoLinked > 0) await refresh(t('{msg}，并自动纳入同步 {count} 项链接', { msg, count: autoLinked }))
      setChecked((previous) => new Set([...previous].filter((id) => !selectedIds.has(id))))
      close()
    })
  }

  const selectedList = (
    <ul className="resource-group-members" aria-label={t('所选资源')}>
      {assets.map((asset) => {
        const source = asset.upstream || asset.managed_source
        return (
          <li key={asset.id}>
            <ResourceIcon kind={asset.kind} category={asset.category} />
            <div>
              <strong>{asset.name}</strong>
              <small>
                <code>{asset.id}</code> ·{' '}
                {asset.upstream
                  ? providerLabels[asset.upstream.provider] + ' / ' + asset.upstream.repo
                  : t('本地 / {group}', { group: asset.group?.trim() || t(asset.category) })}
              </small>
              {action === 'fork' && source && (
                <small>
                  {t('上游路径')} · <code>{source.path || '/'}</code>
                </small>
              )}
              <small>{scopeDetails(asset, assigned.get(asset.id) || []).join('、')}</small>
            </div>
          </li>
        )
      })}
    </ul>
  )

  return (
    <Modal title={t('资源分组与维护方式')} close={close} locked={busy}>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          submit()
        }}
      >
        <div className="modal-body resource-group-body">
          <div className="resource-group-selection">
            <div className="resource-group-selection-head">
              <strong>{t('已选择 {count} 项资源', { count: assets.length })}</strong>
              <small>
                {scopes.size
                  ? t('已分配至 {count} 个作用域', { count: scopes.size })
                  : t('暂无资源分配')}
              </small>
            </div>
            {assets.length === 1 ? (
              selectedList
            ) : (
              <details>
                <summary>{t('查看全部所选资源')}</summary>
                {selectedList}
              </details>
            )}
          </div>

          <div className="segments resource-group-actions" role="group" aria-label={t('选择维护方式')}>
            <button
              type="button"
              disabled={busy}
              aria-pressed={action === 'local'}
              onClick={() => {
                setAction('local')
                setError('')
              }}
            >
              <Folder />
              {t('本地维护')}
            </button>
            <button
              type="button"
              disabled={busy || !forkSource}
              aria-pressed={action === 'fork'}
              title={!forkSource ? t('所选资源必须具有相同 GitHub 来源') : undefined}
              onClick={() => {
                setAction('fork')
                setError('')
              }}
            >
              <GitFork />
              {t('跟踪 GitHub Fork')}
            </button>
          </div>
          {!forkSource && (
            <small className="resource-group-eligibility">
              {t('跟踪 Fork 需要所选资源具有同一个 GitHub 来源。')}
            </small>
          )}

          {action === 'local' ? (
            <>
              <div className="resource-group-fields">
                <label>
                  {t('本地分组名称')}
                  <input
                    value={localGroup}
                    maxLength={64}
                    placeholder={t('留空按用途分组')}
                    disabled={busy}
                    onChange={(event) => setLocalGroup(event.target.value)}
                  />
                </label>
                {localGroups.length > 0 && (
                  <label>
                    {t('选择已有分组')}
                    <Select
                      value={localGroups.includes(localGroup) ? localGroup : ''}
                      label={t('选择已有本地分组')}
                      onChange={setLocalGroup}
                      disabled={busy}
                    >
                      <option value="">{t('请选择')}</option>
                      {localGroups.map((group) => (
                        <option key={group} value={group}>
                          {group}
                        </option>
                      ))}
                    </Select>
                  </label>
                )}
              </div>
              <small>{t('可创建新分组或选择现有分组。名称留空时，所选资源将分别按自身用途归组。')}</small>
              <div className="resource-group-impact">
                <strong>{tracked ? t('转为本地维护') : t('保存本地分组')}</strong>
                <p>
                  {tracked
                    ? t('其中 {count} 项将停止跟踪原仓库的更新，转为本地维护后可以编辑原文。', {
                        count: tracked,
                      })
                    : t('变更所选资源的本地分组。')}
                  {t('正文、分配及已建立的安装链接保留。')}
                </p>
              </div>
            </>
          ) : (
            <>
              <div className="resource-group-source">
                <small>{t('当前来源')}</small>
                <strong>{forkSource?.repo}</strong>
              </div>
              <label>
                {t('GitHub Fork 仓库')}
                <input
                  required
                  value={repo}
                  disabled={busy}
                  maxLength={320}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={t('例如 my-account/skills')}
                  onChange={(event) => setRepo(event.target.value)}
                />
              </label>
              <small>{t('请先在 GitHub 创建 Fork，再填写该仓库地址。')}</small>
              <div className="resource-group-fields">
                <label>
                  {t('跟踪分支、标签或提交')}
                  <input
                    value={ref}
                    maxLength={256}
                    disabled={busy}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={t('默认分支')}
                    onChange={(event) => setRef(event.target.value)}
                  />
                </label>
                <label>
                  {t('来源分组')}
                  <input
                    value={forkGroup}
                    maxLength={64}
                    disabled={busy}
                    autoComplete="off"
                    spellCheck={false}
                    pattern={'[A-Za-z0-9][A-Za-z0-9._\\-]*'}
                    title={t('使用字母、数字、点、下划线或短横线')}
                    placeholder="default"
                    onChange={(event) => setForkGroup(event.target.value)}
                  />
                </label>
              </div>
              <div className="resource-group-impact">
                <strong>{t('跟踪新的上游')}</strong>
                <p>
                  {t(
                    '所选 {count} 项资源将跟踪 Fork，保留各自的上游相对路径。今后拉取以该 Fork 为准。',
                    { count: assets.length },
                  )}{' '}
                  {t('此次操作仅设置来源，正文、分配及安装链接保留。')}
                </p>
              </div>
            </>
          )}
          <Alert>{error}</Alert>
        </div>
        <DialogButtons
          close={close}
          busy={busy}
          action={action === 'fork' ? t('保存 Fork 来源') : t('保存本地分组')}
        />
      </form>
    </Modal>
  )
}
