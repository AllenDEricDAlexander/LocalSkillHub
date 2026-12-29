import { useEffect, useState } from 'react'
import {
  ArrowRight,
  ArrowUpRight,
  Bot,
  Check,
  CodeXml,
  FilePlus2,
  FileText,
  FolderInput,
  FolderOpen,
  LayoutGrid,
  Link2,
  List,
  Pencil,
  Plus,
  SearchX,
  Trash2,
} from 'lucide-react'
import {
  api,
  errorText,
  kindNames,
  toolNames,
  tools,
  type Asset,
  type Candidate,
  type Detail,
  type Kind,
} from './api'
import { useHub } from './state'
import {
  Alert,
  CopyPath,
  DialogButtons,
  Empty,
  Loading,
  Modal,
  ResourceIcon,
  SearchBox,
  Select,
  useTask,
} from './ui'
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
        分类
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
        标签
        <input placeholder="多个标签用逗号分隔" value={tags} onChange={(e) => setTags(e.target.value)} />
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
            await api('/assets', 'POST', {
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

function AssetDetails({
  asset,
  close,
  edit,
  assign,
}: {
  asset: Asset
  close: () => void
  edit: (a: Detail) => void
  assign: () => void
}) {
  const { data, refresh } = useHub()
  const { busy, error, run, setError } = useTask()
  const [detail, setDetail] = useState<Detail>()
  const [confirm, setConfirm] = useState(false)
  useEffect(() => {
    api<Detail>('/assets/' + asset.id)
      .then(setDetail)
      .catch((err) => setError(errorText(err)))
  }, [asset.id])
  const references = data.targets.flatMap((t) =>
    tools
      .filter((tool) => t.assignments[tool].includes(asset.id))
      .map((tool) => t.name + ' · ' + toolNames[tool]),
  )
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
        <CopyPath text={asset.source} />
        <div className="chips">
          {references.length ? (
            references.map((label, i) => (
              <span className="chip blue" key={i}>
                {label}
              </span>
            ))
          ) : (
            <small>暂未分配</small>
          )}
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
                  await api('/assets/' + asset.id, 'DELETE')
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
              编辑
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

function ImportDialog({ close }: { close: () => void }) {
  const { data, refresh } = useHub()
  const { busy, error, run, setError } = useTask()
  const [kind, setKind] = useState<Kind>('skill')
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
  const defaultPath = (folder: string) =>
    folder + (data.platform === 'Windows' ? '\\' : '/') + (kind === 'skill' ? 'skills' : 'agents')
  function change(path: string) {
    clear()
    setFolder(path)
  }
  function scan() {
    clear()
    return run(async () => {
      const found = await api<Candidate[]>('/scan', 'POST', { path: folder, kind })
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
          await api('/import', 'POST', {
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
                  change('')
                }}
              >
                {kindNames[k]}
              </button>
            ))}
          </div>
          <label>
            本机路径
            <input
              required
              disabled={busy}
              value={folder}
              onChange={(e) => change(e.target.value)}
              autoFocus
              placeholder={
                kind === 'skill'
                  ? '输入 Skill 文件夹或其上级目录的绝对路径'
                  : '输入 TOML 文件或其上级目录的绝对路径'
              }
            />
          </label>
          <div className="shortcuts">
            <small>快捷填入</small>
            {tools
              .filter((tool) => kind === 'skill' || tool === 'codex')
              .map((tool) => (
                <button
                  type="button"
                  disabled={busy}
                  key={tool}
                  onClick={() => change(defaultPath(data.homes[tool]))}
                >
                  <FolderOpen />
                  {toolNames[tool]}
                </button>
              ))}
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
  | { type: 'import' }
  | { type: 'assign'; ids: string[] }
export function Library() {
  const { data } = useHub()
  const [dialog, setDialog] = useState<Dialog>()
  const close = () => setDialog(undefined)
  const [search, setSearch] = useState('')
  const [kind, setKind] = useState<Kind | 'all'>('all')
  const [category, setCategory] = useState('')
  const [scope, setScope] = useState('')
  const [list, setList] = useState(localStorage.getItem('lsh-view') === 'list')
  const [selection, setSelection] = useState<string[]>([])
  const { assets, targets } = data
  const refs = (a: Asset) => targets.filter((t) => tools.some((k) => t.assignments[k].includes(a.id)))
  const visible = assets.filter(
    (a) =>
      (kind === 'all' || a.kind === kind) &&
      (!category || a.category === category) &&
      (!scope || (scope === '-none' ? refs(a).length === 0 : refs(a).some((t) => t.id === scope))) &&
      [a.name, a.id, a.category, a.description, ...a.tags]
        .join(' ')
        .toLowerCase()
        .includes(search.toLowerCase().trim()),
  )
  const checked = visible.filter((a) => selection.includes(a.id)).map((a) => a.id)
  const newResource = (kind: Kind) => setDialog({ type: 'new', kind })
  const importLocal = () => setDialog({ type: 'import' })
  return (
    <>
      <div className="page-heading">
        <div>
          <h1>资源库</h1>
          <p>管理仓库中的 Skill 和 Subagent，按需链接到全局或项目。</p>
        </div>
        <div className="buttons">
          {assets.length > 0 && (
            <button onClick={importLocal}>
              <FolderInput />
              导入资源
            </button>
          )}
          <button className="primary" onClick={() => newResource(kind === 'subagent' ? 'subagent' : 'skill')}>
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
        <>
          <div className="tabs">
            {(['all', 'skill', 'subagent'] as const).map((k) => (
              <button key={k} aria-pressed={kind === k} onClick={() => setKind(k)}>
                {k === 'all' ? '全部资源' : kindNames[k]}
                <span>{k === 'all' ? assets.length : assets.filter((a) => a.kind === k).length}</span>
              </button>
            ))}
          </div>
          <div className="toolbar">
            <SearchBox value={search} set={setSearch} />
            <Select label="按分类筛选" value={category} onChange={setCategory}>
              <option value="">全部分类</option>
              {[...new Set(assets.map((a) => a.category))].map((c) => (
                <option key={c}>{c}</option>
              ))}
            </Select>
            <Select label="按作用域筛选" value={scope} onChange={setScope}>
              <option value="">全部作用域</option>
              <option value="-none">未分配</option>
              {targets.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </Select>
            <div className="segments icons">
              {[false, true].map((v) => (
                <button
                  key={String(v)}
                  aria-pressed={v === list}
                  aria-label={v ? '列表视图' : '网格视图'}
                  onClick={() => {
                    setList(v)
                    localStorage.setItem('lsh-view', v ? 'list' : 'grid')
                  }}
                >
                  {v ? <List /> : <LayoutGrid />}
                </button>
              ))}
            </div>
          </div>
          {visible.length > 0 ? (
            <>
              <div className="asset-bulk">
                <label>
                  <input
                    type="checkbox"
                    aria-label="全选当前结果"
                    checked={checked.length === visible.length}
                    onChange={() =>
                      setSelection(checked.length === visible.length ? [] : visible.map((a) => a.id))
                    }
                  />
                  {checked.length ? '已选 ' + checked.length + ' 项' : '全选当前结果'}
                </label>
                {!!checked.length && (
                  <button className="link" onClick={() => setDialog({ type: 'assign', ids: checked })}>
                    批量分配 <ArrowRight />
                  </button>
                )}
              </div>
              <div className={list ? 'asset-list' : 'asset-grid'}>
                {visible.map((asset) => (
                  <article
                    key={asset.id}
                    className={'asset' + (checked.includes(asset.id) ? ' checked' : '')}
                  >
                    <input
                      type="checkbox"
                      aria-label={'选择 ' + asset.name}
                      checked={checked.includes(asset.id)}
                      onChange={(e) =>
                        setSelection(
                          e.target.checked
                            ? [...selection, asset.id]
                            : selection.filter((id) => id !== asset.id),
                        )
                      }
                    />
                    <button className="asset-open" onClick={() => setDialog({ type: 'view', asset })}>
                      <ResourceIcon kind={asset.kind} />
                      <div className="asset-name">
                        <strong>{asset.name}</strong>
                        <small>
                          {kindNames[asset.kind]} · {asset.category}
                        </small>
                      </div>
                      <p>{asset.description}</p>
                      <div className="chips">
                        {asset.tags.slice(0, 3).map((t) => (
                          <span className="chip" key={t}>
                            {t}
                          </span>
                        ))}
                      </div>
                    </button>
                    <div className="asset-meta">
                      <span
                        title={refs(asset)
                          .map((t) => t.name)
                          .join(', ')}
                      >
                        {refs(asset).length ? '已分配至 ' + refs(asset).length + ' 个作用域' : '未分配'}
                      </span>
                      <button className="link" onClick={() => setDialog({ type: 'assign', ids: [asset.id] })}>
                        分配
                        <Link2 />
                      </button>
                    </div>
                  </article>
                ))}
              </div>
            </>
          ) : (
            <Empty icon={<SearchX />} title="未找到匹配资源" description="请调整搜索词或筛选条件。">
              <button
                onClick={() => {
                  setSearch('')
                  setKind('all')
                  setScope('')
                  setCategory('')
                }}
              >
                清除筛选
              </button>
            </Empty>
          )}
        </>
      )}
      {dialog?.type === 'new' && <Editor close={close} initial={dialog.kind} existing={dialog.existing} />}
      {dialog?.type === 'import' && <ImportDialog close={close} />}
      {dialog?.type === 'view' && (
        <AssetDetails
          asset={dialog.asset}
          close={close}
          edit={(a) => setDialog({ type: 'new', kind: a.kind, existing: a })}
          assign={() => setDialog({ type: 'assign', ids: [dialog.asset.id] })}
        />
      )}
      {dialog?.type === 'assign' && (
        <AssignPicker
          ids={dialog.ids}
          close={() => {
            setSelection([])
            close()
          }}
        />
      )}
    </>
  )
}
