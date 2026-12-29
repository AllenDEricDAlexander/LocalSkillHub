import { useEffect, useRef, useState } from 'react'
import {
  ChevronRight,
  CloudDownload,
  ExternalLink,
  File,
  FileCode2,
  Folder,
  FolderCog,
  FolderGit2,
  Globe2,
  Link2,
  Package,
  Pencil,
  Tags,
  Trash2,
} from 'lucide-react'
import {
  assignedIds,
  hub,
  kindNames,
  openSource,
  time,
  toolNames,
  tools,
  type Asset,
  type Detail,
  type Project,
} from '../platform/api'
import { importedScope, sourceLabel, type Filters } from './catalog'
import { useHub } from '../app/state'
import { Alert, CopyPath, DialogButtons, Loading, Modal, ResourceIcon, useTask } from '../components/ui'
import { ResourceGroupDialog } from './ResourceGroupDialog'
import { UpdateBadge, type LibraryUpstream } from '../sources/Sources'

type Props = {
  asset: Asset
  manager: LibraryUpstream
  multi: boolean
  assigned: Map<string, Project[]>
  edit: (detail: Detail) => void
  editLabels: () => void
  assign: () => void
  removed: () => void
  filter: (filters: Partial<Filters>) => void
}

function Overview({
  asset,
  assigned,
  manager,
  editLabels,
  filter,
}: Pick<Props, 'asset' | 'assigned' | 'manager' | 'editLabels' | 'filter'>) {
  const refs = assigned.get(asset.id) || []
  const from = importedScope(asset)
  const upstream = asset.upstream
  const directory =
    asset.kind === 'skill' ? asset.source : asset.source.slice(0, asset.source.lastIndexOf('/'))
  return (
    <div className="resource-overview">
      <section className="distribution">
        <h3>
          分配位置 <code>{refs.length}</code>
        </h3>
        {refs.length ? (
          <div className="location-list">
            {refs.map((ref) => (
              <div key={ref.id} className="location">
                {ref.id === 'global' ? <Globe2 /> : <Folder />}
                <strong>{ref.name}</strong>
                <ChevronRight />
                <span>
                  {tools
                    .filter((tool) => assignedIds(ref.assignments, tool).includes(asset.id))
                    .map((tool) => toolNames[tool])
                    .join('、')}
                </span>
                {ref.id !== 'global' && !ref.path && (
                  <small title="应用链接前需在项目管理绑定本机目录">待绑定目录</small>
                )}
              </div>
            ))}
          </div>
        ) : (
          <p className="location-empty">未分配{from && ' · 导入自 ' + from}</p>
        )}
      </section>
      <section className="resource-facts">
        <h3>资源信息</h3>
        <dl>
          <div>
            <dt>来源</dt>
            <dd>
              {upstream ? <FolderGit2 /> : <Package />}
              <span>{sourceLabel(asset)}</span>
              {upstream ? <code>{upstream.repo}</code> : asset.group && <span>{asset.group}</span>}
              {upstream ? (
                <button
                  type="button"
                  className="link"
                  disabled={manager.locked}
                  onClick={() => manager.previewGroup([asset], true)}
                >
                  查找上游新增资源
                </button>
              ) : (
                <button
                  type="button"
                  className="link"
                  disabled={manager.locked}
                  onClick={() => manager.add(asset.kind, asset)}
                >
                  关联来源
                </button>
              )}
            </dd>
          </div>
          {upstream && (
            <div>
              <dt>上游版本</dt>
              <dd>
                {upstream.ref && <code>{upstream.ref}</code>}
                <code title={upstream.revision}>{upstream.revision?.slice(0, 12) || '尚未拉取'}</code>
                <UpdateBadge check={manager.checks.get(asset.id)} />
              </dd>
            </div>
          )}
          {upstream && (
            <div>
              <dt>上游路径</dt>
              <dd>
                <code>{upstream.path || '/'}</code>
              </dd>
            </div>
          )}
          <div>
            <dt>场景标签</dt>
            <dd>
              {asset.tags.length > 0 ? (
                <div className="sheet-fact-tags">
                  {asset.tags.map((tag) => (
                    <button
                      type="button"
                      key={tag}
                      className="sheet-tag-pill"
                      onClick={() => filter({ tag })}
                      title={'在资源库筛选标签「' + tag + '」'}
                    >
                      {tag}
                    </button>
                  ))}
                </div>
              ) : (
                <span className="sheet-tag-empty">未设置标签</span>
              )}
              <button type="button" className="link" onClick={editLabels}>
                {asset.tags.length > 0 ? '编辑标签' : '添加标签'}
              </button>
            </dd>
          </div>
          <div>
            <dt>资源 ID</dt>
            <dd>
              <code>{asset.id}</code>
            </dd>
          </div>
          <div>
            <dt>仓库路径</dt>
            <dd>
              <CopyPath text={asset.source} directory={directory} />
            </dd>
          </div>
          {asset.updated_at && (
            <div>
              <dt>更新时间</dt>
              <dd className="tabular">{time(asset.updated_at)}</dd>
            </div>
          )}
        </dl>
      </section>
    </div>
  )
}

export function ResourceSheet(props: Props) {
  const { asset, multi, edit, editLabels, assign, removed, filter } = props
  const { refresh } = useHub()
  const intro = useRef<HTMLDivElement>(null)
  const [tab, setTab] = useState<'info' | 'source' | 'files'>('info')
  const [detail, setDetail] = useState<Detail>()
  const [confirm, setConfirm] = useState(false)
  const [manage, setManage] = useState(false)
  const { busy, error, run } = useTask()
  const load = useTask()
  const external = useTask()
  const upstream = asset.upstream
  function visitSource() {
    if (!upstream) return
    const path = upstream.path.split('/').map(encodeURIComponent).join('/')
    const url =
      upstream.provider === 'github'
        ? 'https://github.com/' +
          upstream.repo +
          (path ? (asset.kind === 'skill' ? '/tree/' : '/blob/') + (upstream.ref || 'HEAD') + '/' + path : '')
        : 'https://skillhub.cn/skills/' + upstream.repo
    void external.run(() => openSource(url))
  }
  function changeTab(next: typeof tab) {
    const heading = intro.current
    const pane = heading?.parentElement
    if (heading && pane && pane.scrollTop > heading.offsetHeight) pane.scrollTop = heading.offsetHeight
    setTab(next)
  }
  useEffect(() => {
    let current = true
    const timer = window.setTimeout(
      () =>
        void load.run(async () => {
          const value = await hub<Detail>('asset_detail', { asset_id: asset.id })
          if (current) setDetail(value)
        }),
      110,
    )
    return () => {
      current = false
      window.clearTimeout(timer)
    }
  }, [asset.id])

  return (
    <article className="resource-sheet" aria-label="资源详情">
      <div className="sheet-intro" ref={intro}>
        <div className="sheet-heading">
          <div className="sheet-breadcrumb">
            <code className="sheet-kind">{kindNames[asset.kind]}</code>
            <ChevronRight />
            <button
              type="button"
              onClick={() => filter({ category: asset.category, tag: '' })}
              title={'筛选分类 ' + asset.category}
            >
              {asset.category || '未分类'}
            </button>
            {asset.tags.map((tag) => (
              <button
                type="button"
                key={tag}
                className="sheet-tag"
                onClick={() => filter({ tag })}
                title={'筛选标签 ' + tag}
              >
                {tag}
              </button>
            ))}
            <span className="sheet-breadcrumb-end">
              <UpdateBadge check={props.manager.checks.get(asset.id)} />
              <code>{asset.id}</code>
            </span>
          </div>
          <div className="sheet-title-row">
            <ResourceIcon kind={asset.kind} category={asset.category} />
            <h2>{asset.name}</h2>
          </div>
          {(asset.summary || asset.description) && (
            <p title={asset.summary || asset.description}>{asset.summary || asset.description}</p>
          )}
          <div className="sheet-actions">
            <button type="button" className={multi ? undefined : 'primary'} onClick={assign}>
              <Link2 />
              {multi ? '分配此项' : '分配资源'}
            </button>
            {upstream ? (
              <>
                <button
                  type="button"
                  onClick={() => props.manager.previewGroup([asset])}
                  disabled={props.manager.locked}
                  title="查看上游分组的差异并选择要拉取的资源"
                >
                  <CloudDownload />
                  预览更新
                </button>
                <button
                  type="button"
                  onClick={visitSource}
                  disabled={external.busy}
                  title={
                    upstream.provider === 'github'
                      ? '在 GitHub 查看源文件，修改请向上游提交 PR'
                      : '查看上游技能包'
                  }
                >
                  <ExternalLink />
                  前往上游
                </button>
              </>
            ) : (
              <button type="button" onClick={() => detail && edit(detail)} disabled={!detail}>
                <Pencil />
                编辑原文
              </button>
            )}
            <button
              type="button"
              onClick={editLabels}
              title="编辑用途与标签"
              aria-label="编辑用途与标签"
            >
              <Tags />
              标签
            </button>
            <button
              type="button"
              onClick={() => setManage(true)}
              title="管理分组与来源"
              aria-label="管理分组与来源"
            >
              <FolderCog />
              分组
            </button>
            <button
              type="button"
              className="icon-btn remove-resource"
              onClick={() => setConfirm(true)}
              title="删除资源"
              aria-label="删除资源"
            >
              <Trash2 />
            </button>
          </div>
        </div>
      </div>
      <div className="sheet-tabs" role="group" aria-label="资源内容">
        <button type="button" aria-pressed={tab === 'info'} onClick={() => changeTab('info')}>
          概览
        </button>
        <button type="button" aria-pressed={tab === 'source'} onClick={() => changeTab('source')}>
          <FileCode2 />
          {asset.kind === 'skill' ? 'SKILL.md' : 'Subagent TOML'}
        </button>
        <button type="button" aria-pressed={tab === 'files'} onClick={() => changeTab('files')}>
          文件清单 <code>{asset.files}</code>
        </button>
      </div>
      <div className="sheet-body">
        <Alert>{external.error}</Alert>
        {load.error && (
          <Alert>
            {load.error}{' '}
            <button
              type="button"
              className="link"
              disabled={load.busy}
              onClick={() =>
                load.run(async () => setDetail(await hub<Detail>('asset_detail', { asset_id: asset.id })))
              }
            >
              重试
            </button>
          </Alert>
        )}
        {tab === 'info' ? (
          <Overview {...props} />
        ) : detail ? (
          tab === 'source' ? (
            <pre className="source-content">{detail.content}</pre>
          ) : (
            <ul className="file-tree">
              {detail.tree.map((path) => (
                <li key={path}>
                  <File />
                  <code>{path}</code>
                </li>
              ))}
            </ul>
          )
        ) : (
          !load.error && <Loading />
        )}
      </div>
      {manage && <ResourceGroupDialog assets={[asset]} close={() => setManage(false)} />}
      {confirm && (
        <Modal title="删除资源" close={() => setConfirm(false)} locked={busy}>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void run(async () => {
                await hub('asset_remove', { asset_id: asset.id })
                await refresh('已移至本机回收目录')
                removed()
              })
            }}
          >
            <div className="modal-body">
              <strong>{asset.name}</strong>
              <code>{asset.id}</code>
              <p>资源会移入本机 .local/trash。发布后其他设备也会看到删除变更。</p>
              <Alert>{error}</Alert>
            </div>
            <DialogButtons close={() => setConfirm(false)} busy={busy} action="确认移除" danger />
          </form>
        </Modal>
      )}
    </article>
  )
}
