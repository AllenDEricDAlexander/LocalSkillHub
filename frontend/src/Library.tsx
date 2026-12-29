import { useEffect, useState } from 'react'
import {
  ArrowUpRight,
  Bot,
  Check,
  CodeXml,
  FilePlus2,
  FileText,
  FolderInput,
  FolderOpen,
  Link2,
  Pencil,
  Plus,
  Tags,
  Trash2,
} from 'lucide-react'
import {
  hub,
  errorText,
  kindNames,
  toolNames,
  tools,
  supportsKind,
  type Asset,
  type Candidate,
  type Detail,
  type Kind,
  type Tool,
} from './api'
import { useHub } from './state'
import { assignments, scopeDetails, sourceLabel } from './catalog'
import { Alert, CopyPath, DialogButtons, Loading, Modal, PathField, ResourceIcon, Select, useTask } from './ui'
import { globalResourcePath } from './toolPaths'
import { CatalogView, readFilters } from './CatalogView'
import { AssignPicker } from './Assignments'

const starters = {
  skill:
    '---\nname: my-skill\ndescription: 说明该技能的用途和触发场景。\n---\n\n# 操作步骤\n\n1. 明确输入与目标。\n2. 执行任务并验证输出。\n',
  subagent:
    'name = "my-agent"\ndescription = "说明这个子代理负责的任务。"\n\ndeveloper_instructions = """\n说明职责、执行步骤和输出要求。\n"""\n',
}
function metadata(tags: string) {
  return tags
    .split(/[,，]/)
    .map((t) => t.trim())
    .filter(Boolean)
}
function MetaFields({
  category,
  setCategory,
  tags,
  setTags,
}: {
  category: string
  setCategory: (s: string) => void
  tags: string
  setTags: (s: string) => void
}) {
  const { data } = useHub()
  return (
    <div className="fields">
      <label>
        用途分类
        <input
          list="categories"
          maxLength={128}
          placeholder="未分类"
          value={category}
          onChange={(e) => setCategory(e.target.value)}
        />
      </label>
      <datalist id="categories">
        {[...new Set(data.assets.map((a) => a.category))].map((name) => (
          <option key={name} value={name} />
        ))}
      </datalist>
      <label>
        场景标签
        <input placeholder="例如 React，必要时用逗号分隔" value={tags} onChange={(e) => setTags(e.target.value)} />
      </label>
    </div>
  )
}

function Editor({ existing, initial, close }: { existing?: Detail; initial: Kind; close: () => void }) {
  const { refresh } = useHub()
  const { busy, error, run } = useTask()
  const [kind, setKind] = useState(initial)
  const [slug, setSlug] = useState(existing?.slug || '')
  const [category, setCategory] = useState(existing?.category || '')
  const [tags, setTags] = useState(existing?.tags.join(', ') || '')
  const [drafts, setDrafts] = useState({ ...starters, [initial]: existing?.content || starters[initial] })
  const setSlugName = (next: string) => {
    const changed = { ...drafts }
    for (const k of ['skill', 'subagent'] as const) {
      const name = k === 'skill' ? 'my-skill' : 'my-agent'
      const prefix = k === 'skill' ? 'name: ' : 'name = "'
      changed[k] = changed[k].replace(prefix + (slug || name), () => prefix + (next || name))
    }
    setDrafts(changed)
    setSlug(next)
  }
  return (
    <Modal wide title={existing ? '编辑资源' : '新建资源'} close={close} locked={busy}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void run(async () => {
            await hub('asset_save', {
              kind,
              slug,
              category: category.trim() || '未分类',
              tags: metadata(tags),
              content: drafts[kind],
              updated_at: existing?.updated_at,
            })
            await refresh(existing ? '已更新仓库资源' : '已添加到资源库')
            close()
          })
        }}
      >
        <div className="modal-body">
          {!existing && (
            <div className="choice">
              {(['skill', 'subagent'] as const).map((key) => (
                <button type="button" key={key} aria-pressed={key === kind} onClick={() => setKind(key)}>
                  <ResourceIcon kind={key} />
                  <span>
                    {kindNames[key]}
                    <small>{key === 'skill' ? 'SKILL.md' : 'Codex TOML'}</small>
                  </span>
                  {kind === key && <Check />}
                </button>
              ))}
            </div>
          )}
          <label>
            资源 ID
            <div className="prefix-input">
              <code>{kind}/</code>
              <input
                required
                autoFocus={!existing}
                maxLength={64}
                pattern="[a-zA-Z0-9][a-zA-Z0-9._\-]*"
                title="使用字母、数字、点、下划线或短横线"
                disabled={!!existing}
                placeholder={kind === 'skill' ? 'my-skill' : 'my-agent'}
                value={slug}
                onChange={(e) => setSlugName(e.target.value)}
              />
            </div>
          </label>
          <MetaFields {...{ category, setCategory, tags, setTags }} />
          <label>
            {kind === 'skill' ? 'SKILL.md' : 'Subagent TOML'}
            <textarea
              required
              spellCheck={false}
              className="editor"
              value={drafts[kind]}
              onChange={(e) => setDrafts({ ...drafts, [kind]: e.target.value })}
            />
          </label>
          <span className="form-hint">
            {existing
              ? '保存会更新仓库原文件，已有链接会立即读取新内容。'
              : '资源保存到仓库，分配并应用链接后才会启用。'}
          </span>
          <Alert>{error}</Alert>
        </div>
        <DialogButtons close={close} busy={busy} action={existing ? '保存修改' : '创建资源'} />
      </form>
    </Modal>
  )
}

function LabelEditor({ asset, close }: { asset: Asset; close: () => void }) {
  const { data, refresh } = useHub()
  const { busy, error, run } = useTask()
  const [category, setCategory] = useState(asset.category)
  const [tags, setTags] = useState(asset.tags.join('，'))
  const [summary, setSummary] = useState(asset.summary || '')
  return (
    <Modal title="编辑用途与标签" close={close} locked={busy}>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          void run(async () => {
            await hub('asset_labels', {
              asset_id: asset.id,
              category: category.trim() || '未分类',
              tags: metadata(tags),
              summary: summary.trim(),
              updated_at: asset.updated_at,
            })
            await refresh('已保存用途与标签')
            close()
          })
        }}
      >
        <div className="modal-body">
          <div className="identity">
            <ResourceIcon kind={asset.kind} />
            <div>
              <strong>{asset.name}</strong>
              <small>
                {sourceLabel(asset)} · {asset.id}
              </small>
              <small>
                作用域 · {scopeDetails(asset, assignments([asset], data.targets).get(asset.id) || []).join('、')}
              </small>
            </div>
          </div>
          <MetaFields {...{ category, setCategory, tags, setTags }} />
          <label>
            用途简述
            <input
              maxLength={160}
              placeholder="用一句话说明它适合处理什么任务"
              value={summary}
              onChange={(e) => setSummary(e.target.value)}
            />
          </label>
          {metadata(tags).length > 0 && (
            <div className="chips">
              {[...new Set(metadata(tags))].map((t) => (
                <span className="chip" key={t}>
                  {t}
                </span>
              ))}
            </div>
          )}
          <small>仅更新 meta.toml，保留原文和来源信息。</small>
          <Alert>{error}</Alert>
        </div>
        <DialogButtons close={close} busy={busy} action="保存标签" />
      </form>
    </Modal>
  )
}

function AssetDetails({
  asset,
  close,
  edit,
  label,
  assign,
}: {
  asset: Asset
  close: () => void
  label: () => void
  edit: (a: Detail) => void
  assign: () => void
}) {
  const { data, refresh } = useHub()
  const { busy, error, run, setError } = useTask()
  const [detail, setDetail] = useState<Detail>()
  const [confirm, setConfirm] = useState(false)
  useEffect(() => {
    hub<Detail>('asset_detail', { asset_id: asset.id })
      .then(setDetail)
      .catch((err) => setError(errorText(err)))
  }, [asset.id])
  const references = scopeDetails(asset, assignments([asset], data.targets).get(asset.id) || [])
  return (
    <Modal wide title="资源详情" close={close} locked={busy}>
      <div className="modal-body">
        <div className="identity">
          <ResourceIcon kind={asset.kind} />
          <div>
            <h3>{asset.name}</h3>
            <small>
              {kindNames[asset.kind]} · {asset.category} · {asset.files} 个文件
            </small>
          </div>
        </div>
        {asset.summary && <p>{asset.summary}</p>}
        <div className="chips">
          {asset.tags.map((t) => (
            <span key={t} className="chip">
              {t}
            </span>
          ))}
          <button className="link" onClick={label}>
            <Tags />
            编辑标签
          </button>
        </div>
        <div className="asset-facts">
          <div>
            <small>来源</small>
            <span>{sourceLabel(asset)}</span>
          </div>
          {asset.upstream && (
            <div>
              <small>上游</small>
              <span>
                {asset.upstream.repo} · {asset.upstream.channel} ·{' '}
                {asset.upstream.revision?.slice(0, 12) || '未记录版本'}
              </span>
            </div>
          )}
          <div>
            <small>作用域</small>
            <div className="asset-scope-list">
              {references.map((reference) => (
                <span key={reference}>{reference}</span>
              ))}
            </div>
          </div>
          <div>
            <small>仓库路径</small>
            <CopyPath
              text={asset.source}
              directory={
                asset.kind === 'skill' ? asset.source : asset.source.slice(0, asset.source.lastIndexOf('/'))
              }
            />
          </div>
        </div>
        {detail ? (
          <>
            <pre className="code-preview">{detail.content}</pre>
            {detail.tree.length > 1 && (
              <details>
                <summary>文件清单 ({detail.files})</summary>
                <pre className="code-preview">{detail.tree.join('\n')}</pre>
              </details>
            )}
          </>
        ) : (
          !error && <Loading />
        )}
        {confirm && <Alert>资源会移入本机 .local/trash。发布后其他设备也会看到删除变更。</Alert>}
        <Alert>{error}</Alert>
      </div>
      <footer className="actions">
        {confirm ? (
          <>
            <button onClick={() => setConfirm(false)}>取消</button>
            <button
              className="danger"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  await hub('asset_remove', { asset_id: asset.id })
                  await refresh('已移至本机回收目录')
                  close()
                })
              }
            >
              确认移除
            </button>
          </>
        ) : (
          <>
            <button
              className="icon-btn danger-text left"
              disabled={busy}
              onClick={() => setConfirm(true)}
              title="删除资源"
              aria-label="删除资源"
            >
              <Trash2 />
            </button>
            <button disabled={!detail} onClick={() => detail && edit(detail)}>
              <Pencil />
              编辑原文
            </button>
            <button className="primary" onClick={assign}>
              <Link2 />
              分配资源
            </button>
          </>
        )}
      </footer>
    </Modal>
  )
}

function ImportDialog({ close, initial }: { close: () => void; initial: Kind }) {
  const { data, refresh } = useHub()
  const { busy, error, run, setError } = useTask()
  const [kind, setKind] = useState<Kind>(initial)
  const [shortcut, setShortcut] = useState<Tool>('codex')
  const [folder, setFolder] = useState('')
  const [category, setCategory] = useState('')
  const [tags, setTags] = useState('')
  const [items, setItems] = useState<Candidate[]>()
  const [selected, setSelected] = useState<Record<string, string>>({})
  const [progress, setProgress] = useState('')
  const clear = () => {
    setItems(undefined)
    setError('')
    setSelected({})
  }
  const defaultPath = globalResourcePath(data.homes[shortcut] ?? '', kind, data.platform)
  function change(path: string) {
    clear()
    setFolder(path)
  }
  function scan() {
    clear()
    return run(async () => {
      const found = await hub<Candidate[]>('scan', { path: folder, kind })
      setItems(found)
      if (found.length === 1 && !found[0].error) setSelected({ [found[0].path]: found[0].name })
    })
  }
  const amount = Object.keys(selected).length
  const submit = () =>
    run(async () => {
      const errors: string[] = [],
        failed: Record<string, string> = {}
      let i = 0
      for (const [path, slug] of Object.entries(selected)) {
        setProgress('正在导入 ' + ++i + ' / ' + amount)
        try {
          await hub('import_asset', {
            path,
            kind,
            slug,
            category: category.trim() || '未分类',
            tags: metadata(tags),
          })
        } catch (err) {
          errors.push(slug + ' · ' + errorText(err))
          failed[path] = slug
        }
      }
      setProgress('')
      await refresh('成功导入 ' + (amount - errors.length) + ' 项资源')
      if (errors.length) {
        setError(errors.join('\n'))
        setItems(items?.filter((item) => item.path in failed))
        setSelected(failed)
      } else close()
    })
  const available = items?.filter((i) => !i.error) || []
  return (
    <Modal wide title="导入本地资源" close={close} locked={busy}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void (items ? submit() : scan())
        }}
      >
        <div className="modal-body">
          <div className="segments">
            {(['skill', 'subagent'] as const).map((k) => (
              <button
                type="button"
                disabled={busy}
                key={k}
                aria-pressed={kind === k}
                onClick={() => {
                  setKind(k)
                  if (!supportsKind(shortcut, k)) setShortcut('codex')
                  change('')
                }}
              >
                {kindNames[k]}
              </button>
            ))}
          </div>
          <PathField
            label="本机路径"
            required
            disabled={busy}
            value={folder}
            onChange={change}
            autoFocus
            allowToml={kind === 'subagent'}
            placeholder={
              kind === 'skill' ? '选择 Skill 文件夹或其上级目录' : '选择 TOML 文件或其上级目录'
            }
          />
          <div className="shortcuts">
            <small>快捷填入</small>
            <Select label="选择工具默认导入位置" value={shortcut} onChange={(tool) => setShortcut(tool as Tool)} disabled={busy}>
              {tools.filter((tool) => supportsKind(tool, kind)).map((tool) => (
                <option key={tool} value={tool}>{toolNames[tool]}{data.homes[tool] ? '' : '（待配置）'}</option>
              ))}
            </Select>
            <button type="button" disabled={busy || !defaultPath} onClick={() => change(defaultPath)}>
              <FolderOpen />
              填入全局目录
            </button>
          </div>
          {items && items.length > 0 && (
            <>
              <div className="row">
                <strong>找到 {items.length} 项</strong>
                <button
                  type="button"
                  className="link"
                  disabled={busy}
                  onClick={() =>
                    setSelected(
                      amount === available.length
                        ? {}
                        : Object.fromEntries(available.map((a) => [a.path, a.name])),
                    )
                  }
                >
                  {amount === available.length ? '取消全选' : '全选可导入项'}
                </button>
              </div>
              <div className="candidate-list">
                {items.map((item) => (
                  <div className="candidate" key={item.path}>
                    <label>
                      <input
                        type="checkbox"
                        disabled={busy || !!item.error}
                        checked={item.path in selected}
                        onChange={() => {
                          const next = { ...selected }
                          if (item.path in next) delete next[item.path]
                          else next[item.path] = item.name
                          setSelected(next)
                        }}
                      />
                      <span>
                        {item.name}
                        <small title={item.path}>{item.error || item.path}</small>
                      </span>
                    </label>
                    {item.path in selected && (
                      <input
                        aria-label={item.name + ' 资源 ID'}
                        required
                        maxLength={64}
                        disabled={busy}
                        value={selected[item.path]}
                        onChange={(e) => setSelected({ ...selected, [item.path]: e.target.value })}
                      />
                    )}
                  </div>
                ))}
              </div>
              <MetaFields {...{ category, setCategory, tags, setTags }} />
            </>
          )}
          {items?.length === 0 && <Alert>没有找到 {kindNames[kind]}。请检查路径和所选类型。</Alert>}
          <span className="form-hint">只扫描指定位置。导入后原件保持不变，需在链接计划中单独确认接管。</span>
          <Alert>{error}</Alert>
        </div>
        <DialogButtons
          close={close}
          busy={busy}
          disabled={items ? !amount : !folder.trim()}
          action={progress || (items ? '导入所选 (' + amount + ')' : '扫描资源')}
        />
      </form>
    </Modal>
  )
}

type Dialog =
  | { type: 'new'; kind: Kind; existing?: Detail }
  | { type: 'view'; asset: Asset }
  | { type: 'labels'; asset: Asset }
  | { type: 'import' }
  | { type: 'assign'; ids: string[] }
export function Library() {
  const { data } = useHub()
  const [filters, setFilters] = useState(readFilters)
  const initial = filters.kind === 'subagent' ? 'subagent' : 'skill'
  const [dialog, setDialog] = useState<Dialog>()
  const close = () => setDialog(undefined)
  const { assets } = data
  const newResource = (kind: Kind) => setDialog({ type: 'new', kind })
  const importLocal = () => setDialog({ type: 'import' })
  return (
    <div className="catalog">
      <div className="page-heading">
        <h1>资源库</h1>
        <div className="buttons">
          {assets.length > 0 && (
            <button onClick={importLocal}>
              <FolderInput />
              导入资源
            </button>
          )}
          <button className="primary" onClick={() => newResource(initial)}>
            <Plus />
            新建资源
          </button>
        </div>
      </div>
      {!assets.length ? (
        <div className="start">
          <section className="welcome">
            <div className="welcome-copy">
              <h2>从本机导入资源</h2>
              <p>选择已有的 Skill 文件夹或 Subagent TOML 文件，将它们集中存放在当前仓库。</p>
              <button className="primary" onClick={importLocal}>
                <FolderInput />
                导入资源
              </button>
            </div>
            <img alt="" className="welcome-art" src="/library.svg" />
          </section>
          <h2 className="section-title">从模板创建</h2>
          <div className="starter-grid">
            <button className="starter" onClick={() => newResource('skill')}>
              <span className="starter-icon">
                <CodeXml />
              </span>
              <ArrowUpRight className="arrow" />
              <strong>Skill</strong>
              <p>用 Markdown 定义可复用的工作流程，支持 Codex 和 Claude Code。</p>
              <span className="filetype">
                <FileText />
                SKILL.md
              </span>
            </button>
            <button className="starter agent" onClick={() => newResource('subagent')}>
              <span className="starter-icon">
                <Bot />
              </span>
              <ArrowUpRight className="arrow" />
              <strong>Subagent</strong>
              <p>为 Codex 定义专用子代理，配置职责、模型与执行指令。</p>
              <span className="filetype">
                <FilePlus2 />
                TOML
              </span>
            </button>
          </div>
        </div>
      ) : (
        <CatalogView
          current={filters}
          setCurrent={setFilters}
          open={(asset) => setDialog({ type: 'view', asset })}
          editLabels={(asset) => setDialog({ type: 'labels', asset })}
          assign={(ids) => setDialog({ type: 'assign', ids })}
        />
      )}
      {dialog?.type === 'labels' && <LabelEditor asset={dialog.asset} close={close} />}
      {dialog?.type === 'new' && <Editor close={close} initial={dialog.kind} existing={dialog.existing} />}
      {dialog?.type === 'import' && <ImportDialog close={close} initial={initial} />}
      {dialog?.type === 'view' && (
        <AssetDetails
          asset={dialog.asset}
          close={close}
          label={() => setDialog({ type: 'labels', asset: dialog.asset })}
          edit={(a) => setDialog({ type: 'new', kind: a.kind, existing: a })}
          assign={() => setDialog({ type: 'assign', ids: [dialog.asset.id] })}
        />
      )}
      {dialog?.type === 'assign' && <AssignPicker ids={dialog.ids} close={close} />}
    </div>
  )
}
