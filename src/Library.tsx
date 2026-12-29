import { useEffect, useId, useRef, useState } from 'react'
import {
  ArrowUpRight,
  Bot,
  Check,
  CodeXml,
  FilePlus2,
  FileText,
  FolderInput,
  FolderOpen,
  Plus,
  X,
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
import { autoSyncSubscribedAssets } from './assignmentModel'
import { assignments, defaults, saveFilters, scopeDetails, sourceLabel, type ResourceGroup } from './catalog'
import { useLibraryUpstream } from './Sources'
import { Alert, DialogButtons, Modal, PathField, ResourceIcon, Select, useTask } from './ui'
import { globalResourcePath } from './toolPaths'
import { CatalogView, readFilters } from './CatalogView'
import { AssignPicker } from './Assignments'
import { allWorkspaceTags } from './TagManagerModal'
import './local-editor.css'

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
  disabled = false,
}: {
  category: string
  setCategory: (s: string) => void
  tags: string
  setTags: (s: string) => void
  disabled?: boolean
}) {
  const { data } = useHub()
  const categories = useId()
  const allTags = allWorkspaceTags(data)
  const currentTags = [...new Set(metadata(tags))]
  const activeSet = new Set(currentTags)
  const pillTags = [...new Set([...allTags, ...currentTags])]

  function toggleTag(target: string) {
    if (disabled) return
    const next = activeSet.has(target)
      ? currentTags.filter((item) => item !== target)
      : [...currentTags, target]
    setTags(next.join('，'))
  }

  return (
    <div className="fields">
      <label>
        用途分类
        <input
          list={categories}
          disabled={disabled}
          maxLength={128}
          placeholder="未分类"
          value={category}
          onChange={(e) => setCategory(e.target.value)}
        />
      </label>
      <datalist id={categories}>
        {[...new Set(data.assets.map((a) => a.category))].map((name) => (
          <option key={name} value={name} />
        ))}
      </datalist>
      <label>
        场景标签
        <input
          placeholder="输入新标签（逗号分隔）或点击下方标签"
          disabled={disabled}
          value={tags}
          onChange={(e) => setTags(e.target.value)}
        />
      </label>
      {pillTags.length > 0 && (
        <div className="tag-picker-group" role="group" aria-label="点击切换已有标签">
          <span className="tag-picker-hint">已有标签（点击切换）：</span>
          <div className="tag-picker-pills">
            {pillTags.map((t) => {
              const active = activeSet.has(t)
              return (
                <button
                  type="button"
                  key={t}
                  disabled={disabled}
                  aria-pressed={active}
                  className={'tag-pill-toggle' + (active ? ' is-active' : '')}
                  onClick={() => toggleTag(t)}
                >
                  {active ? <Check /> : <Plus />}
                  <span>{t}</span>
                </button>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

function GroupField({
  value,
  set,
  required = false,
  disabled = false,
}: {
  value: string
  set: (v: string) => void
  required?: boolean
  disabled?: boolean
}) {
  const { data } = useHub()
  const list = useId()
  const names = new Set(data.assets.flatMap((a) => (!a.upstream && a.group ? [a.group] : [])))
  return (
    <label>
      <span>本地分组{required && <span className="field-required"> *</span>}</span>
      <input
        list={list}
        aria-label="本地分组"
        value={value}
        maxLength={64}
        required={required}
        disabled={disabled}
        onChange={(e) => set(e.target.value)}
        placeholder={required ? '输入新组名或选择已有分组' : '输入或选择分组，留空按用途归组'}
      />
      <datalist id={list}>
        {Array.from(names).map((name) => (
          <option key={name} value={name} />
        ))}
      </datalist>
    </label>
  )
}

type ResourceDraft = {
  key: number
  kind: Kind
  slug: string
  category: string
  tags: string
  contents: Record<Kind, string>
}

function newDraft(key: number, kind: Kind, existing?: Detail): ResourceDraft {
  return {
    key,
    kind,
    slug: existing?.slug || '',
    category: existing?.category || '',
    tags: existing?.tags.join(', ') || '',
    contents: { ...starters, [kind]: existing?.content || starters[kind] },
  }
}

function renameDraft(member: ResourceDraft, slug: string): ResourceDraft {
  // Only rename the generated template line. A manually authored name and
  // the rest of the resource's content belong to the member's draft.
  const contents = { ...member.contents }
  for (const kind of ['skill', 'subagent'] as const) {
    const fallback = kind === 'skill' ? 'my-skill' : 'my-agent'
    const header = (name: string) => (kind === 'skill' ? `---\nname: ${name}\n` : `name = "${name}"\n`)
    const original = header(member.slug || fallback)
    if (contents[kind].startsWith(original)) {
      contents[kind] = header(slug || fallback) + contents[kind].slice(original.length)
    }
  }
  return { ...member, slug, contents }
}

function Editor({
  existing,
  initial,
  initialGroup = '',
  onCreated,
  close,
}: {
  existing?: Detail
  initial: Kind
  initialGroup?: string
  onCreated?: (ids: string[]) => void
  close: () => void
}) {
  const { refresh } = useHub()
  const { busy, error, run, setError } = useTask()
  const [members, setMembers] = useState(() => [newDraft(0, initial, existing)])
  const [activeKey, setActiveKey] = useState(0)
  const [group, setGroup] = useState(existing?.group || initialGroup)
  const nextKey = useRef(1)
  const slugInput = useRef<HTMLInputElement>(null)
  const contentInput = useRef<HTMLTextAreaElement>(null)
  const activeMemberButton = useRef<HTMLButtonElement>(null)
  const pendingFocus = useRef<'slug' | 'content' | null>(null)
  const active = members.find((member) => member.key === activeKey) || members[0]
  const { kind, slug, category, tags } = active
  const batch = members.length > 1

  useEffect(() => {
    activeMemberButton.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    if (pendingFocus.current) {
      const ref = pendingFocus.current === 'slug' ? slugInput : contentInput
      pendingFocus.current = null
      ref.current?.focus()
    }
  }, [activeKey])

  function editActive(change: Partial<ResourceDraft>) {
    setMembers((previous) =>
      previous.map((member) => (member.key === active.key ? { ...member, ...change } : member)),
    )
  }

  function addMember() {
    const member = newDraft(nextKey.current++, active.kind)
    setMembers((previous) => [...previous, member])
    pendingFocus.current = 'slug'
    setActiveKey(member.key)
  }

  function removeMember() {
    const index = members.findIndex((member) => member.key === active.key)
    if (index < 0 || !batch) return
    const remaining = members.filter((member) => member.key !== active.key)
    setMembers(remaining)
    pendingFocus.current = 'slug'
    setActiveKey(remaining[Math.max(0, index - 1)].key)
    setError('')
  }

  function focusMember(member: ResourceDraft, field: 'slug' | 'content' = 'slug') {
    if (member.key === activeKey) {
      const ref = field === 'slug' ? slugInput : contentInput
      ref.current?.focus()
    } else {
      pendingFocus.current = field
      setActiveKey(member.key)
    }
  }

  function save() {
    if (batch && !group.trim()) {
      setError('请填写整组资源的本地分组名称。')
      return
    }
    const ids = new Set<string>()
    for (const [index, member] of members.entries()) {
      const id = `${member.kind}/${member.slug}`.toLowerCase()
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(member.slug) || member.slug.endsWith('.')) {
        focusMember(member)
        setError(`第 ${index + 1} 个成员的资源 ID 无效，请检查后再保存。`)
        return
      }
      if (ids.has(id)) {
        focusMember(member)
        setError(`同一批次包含重复的资源 ID ${id}，请使用不同的 ID。`)
        return
      }
      if (!member.contents[member.kind].trim()) {
        focusMember(member, 'content')
        setError(`第 ${index + 1} 个成员 ${member.slug} 的正文不能为空。`)
        return
      }
      ids.add(id)
    }
    const items = members.map((member) => ({
      kind: member.kind,
      slug: member.slug,
      category: member.category.trim() || '未分类',
      tags: metadata(member.tags),
      content: member.contents[member.kind],
    }))
    void run(async () => {
      let created: Asset[]
      if (batch) {
        try {
          const result = await hub<{ assets: Asset[] }>('asset_create_batch', { group: group.trim(), items })
          created = result.assets
        } catch (err) {
          const message = errorText(err)
          const index = message.match(/^第 (\d+) 个成员 /)?.[1]
          const member = members[Number(index) - 1]
          if (member) setActiveKey(member.key)
          throw err
        }
      } else {
        const result = await hub<Asset>('asset_save', {
          ...items[0],
          group: group.trim(),
          updated_at: existing?.updated_at,
        })
        created = [result]
      }
      const baseMsg = existing
        ? '已更新仓库资源'
        : batch
          ? `已创建 ${members.length} 项本地资源`
          : '已添加到资源库'
      const latest = await refresh(baseMsg)
      if (!existing) {
        const createdIds = created.map((asset) => asset.id)
        const autoLinked = await autoSyncSubscribedAssets(latest, createdIds)
        if (autoLinked > 0) {
          await refresh(`${baseMsg}，并自动纳入同步 ${autoLinked} 项本机链接`)
        }
        onCreated?.(createdIds)
      }
      close()
    })
  }
  return (
    <Modal wide title={existing ? '编辑资源' : batch ? '新建资源组' : '新建资源'} close={close} locked={busy}>
      <form
        className="local-resource-editor"
        data-batch={batch}
        onSubmit={(e) => {
          e.preventDefault()
          if (!busy) save()
        }}
      >
        {!existing && (
          <div className="local-editor-group">
            <GroupField value={group} set={setGroup} required={batch} disabled={busy} />
            <button type="button" onClick={addMember} disabled={busy}>
              <Plus />
              添加成员
            </button>
          </div>
        )}
        <div className="local-editor-workspace">
          {batch && (
            <aside className="local-editor-members" aria-label="资源组成员">
              <header>
                <strong>成员</strong>
                <small>{members.length} 项</small>
              </header>
              <div className="local-member-list" role="group" aria-label="选择要编辑的成员">
                {members.map((member, index) => (
                  <button
                    className="local-member"
                    type="button"
                    key={member.key}
                    ref={member.key === active.key ? activeMemberButton : undefined}
                    disabled={busy}
                    aria-pressed={member.key === active.key}
                    onClick={() => setActiveKey(member.key)}
                    title={member.slug ? `${member.kind}/${member.slug}` : `未命名 ${kindNames[member.kind]}`}
                  >
                    <ResourceIcon kind={member.kind} category={member.category} />
                    <span className="local-member-name">
                      <strong>{member.slug || `未命名成员 ${index + 1}`}</strong>
                      <small>{kindNames[member.kind]}</small>
                    </span>
                  </button>
                ))}
              </div>
              <button type="button" className="local-member-remove" disabled={busy} onClick={removeMember}>
                <X />
                移除当前成员
              </button>
            </aside>
          )}
          <div className="modal-body local-editor-fields">
            <div className="local-editor-identity">
              {!existing && (
                <div className="local-editor-kind">
                  <span>资源类型</span>
                  <div className="segments" role="group" aria-label="资源类型">
                    {(['skill', 'subagent'] as const).map((key) => (
                      <button
                        type="button"
                        key={key}
                        disabled={busy}
                        aria-pressed={key === kind}
                        onClick={() => editActive({ kind: key })}
                      >
                        {kindNames[key]}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              <label>
                <span>资源 ID{!existing && <span className="field-required"> *</span>}</span>
                <div className="prefix-input">
                  <code aria-hidden="true">{kind}/</code>
                  <input
                    ref={slugInput}
                    aria-label="资源 ID"
                    required
                    autoFocus={!existing}
                    maxLength={64}
                    pattern="[a-zA-Z0-9][a-zA-Z0-9._\-]*"
                    title="使用字母、数字、点、下划线或短横线"
                    disabled={!!existing || busy}
                    placeholder={kind === 'skill' ? 'my-skill' : 'my-agent'}
                    value={slug}
                    onChange={(e) => {
                      const next = e.target.value
                      setMembers((previous) =>
                        previous.map((member) =>
                          member.key === active.key ? renameDraft(member, next) : member,
                        ),
                      )
                    }}
                  />
                </div>
              </label>
            </div>
            <MetaFields
              category={category}
              setCategory={(value) => editActive({ category: value })}
              tags={tags}
              setTags={(value) => editActive({ tags: value })}
              disabled={busy}
            />
            <label className="local-editor-content">
              <span>
                {kind === 'skill' ? 'SKILL.md' : 'Subagent TOML'}{' '}
                <span className="field-required" aria-hidden="true">
                  *
                </span>
              </span>
              <textarea
                ref={contentInput}
                required
                spellCheck={false}
                className="editor"
                value={active.contents[kind]}
                disabled={busy}
                onChange={(e) => {
                  const value = e.target.value
                  setMembers((previous) =>
                    previous.map((member) =>
                      member.key === active.key
                        ? { ...member, contents: { ...member.contents, [kind]: value } }
                        : member,
                    ),
                  )
                }}
              />
            </label>
            <span className="form-hint">
              {existing
                ? '保存会更新仓库原文件，已有链接会立即读取新内容。'
                : batch
                  ? '所有成员使用上方本地分组，一次保存到仓库。'
                  : '资源保存到仓库，分配并应用链接后才会启用。'}
            </span>
          </div>
        </div>
        {error && (
          <div className="local-editor-error">
            <Alert>{error}</Alert>
          </div>
        )}
        <DialogButtons
          close={close}
          busy={busy}
          action={existing ? '保存修改' : batch ? `创建 ${members.length} 项资源` : '创建资源'}
        />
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
            const latest = await refresh('已保存用途与标签')
            const autoLinked = await autoSyncSubscribedAssets(latest, [asset.id])
            if (autoLinked > 0) {
              await refresh(`已保存用途与标签，并自动纳入同步 ${autoLinked} 项本机链接`)
            }
            close()
          })
        }}
      >
        <div className="modal-body">
          <div className="identity">
            <ResourceIcon kind={asset.kind} category={asset.category} />
            <div>
              <strong>{asset.name}</strong>
              <small>
                {sourceLabel(asset)} · {asset.id}
              </small>
              <small>
                作用域 ·{' '}
                {scopeDetails(asset, assignments([asset], data.targets).get(asset.id) || []).join('、')}
              </small>
            </div>
          </div>
          <MetaFields {...{ category, setCategory, tags, setTags, disabled: busy }} />
          <label>
            用途简述
            <input
              maxLength={160}
              disabled={busy}
              placeholder="用一句话说明它适合处理什么任务"
              value={summary}
              onChange={(e) => setSummary(e.target.value)}
            />
          </label>
          <small>仅更新 meta.toml，保留原文和来源信息。</small>
          <Alert>{error}</Alert>
        </div>
        <DialogButtons close={close} busy={busy} action="保存标签" />
      </form>
    </Modal>
  )
}

function ImportDialog({ close, initial }: { close: () => void; initial: Kind }) {
  const { data, refresh } = useHub()
  const { busy, error, run, setError } = useTask()
  const [kind, setKind] = useState<Kind>(initial)
  const [shortcut, setShortcut] = useState<Tool>('codex')
  const [folder, setFolder] = useState('')
  const [group, setGroup] = useState('')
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
      const importedIds: string[] = []
      let i = 0
      for (const [path, slug] of Object.entries(selected)) {
        setProgress('正在导入 ' + ++i + ' / ' + amount)
        try {
          const imported = await hub<Asset>('import_asset', {
            path,
            kind,
            slug,
            group: group.trim(),
            category: category.trim() || '未分类',
            tags: metadata(tags),
          })
          importedIds.push(imported.id)
        } catch (err) {
          errors.push(slug + ' · ' + errorText(err))
          failed[path] = slug
        }
      }
      setProgress('')
      const baseMsg = '成功导入 ' + (amount - errors.length) + ' 项资源'
      const latest = await refresh(baseMsg)
      const autoLinked = await autoSyncSubscribedAssets(latest, importedIds)
      if (autoLinked > 0) {
        await refresh(`${baseMsg}，并自动纳入同步 ${autoLinked} 项本机链接`)
      }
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
            placeholder={kind === 'skill' ? '选择 Skill 文件夹或其上级目录' : '选择 TOML 文件或其上级目录'}
          />
          <div className="shortcuts">
            <small>快捷填入</small>
            <Select
              label="选择工具默认导入位置"
              value={shortcut}
              onChange={(tool) => setShortcut(tool as Tool)}
              disabled={busy}
            >
              {tools
                .filter((tool) => supportsKind(tool, kind))
                .map((tool) => (
                  <option key={tool} value={tool}>
                    {toolNames[tool]}
                    {data.homes[tool] ? '' : '（待配置）'}
                  </option>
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
              <GroupField value={group} set={setGroup} />
            </>
          )}
          {items?.length === 0 && <Alert>没有找到 {kindNames[kind]}。请检查路径和所选类型。</Alert>}
          <span className="form-hint">只扫描指定位置。导入后原件保持不变，在全局分配或项目管理中同步时可确认接管。</span>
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
  | { type: 'new'; kind: Kind; existing?: Detail; group?: string }
  | { type: 'labels'; asset: Asset }
  | { type: 'import' }
  | { type: 'assign'; ids: string[]; group?: ResourceGroup }
export function Library() {
  const { data, refresh } = useHub()
  const manager = useLibraryUpstream()
  const [created, setCreated] = useState<string[]>([])
  useEffect(() => {
    // An AI may have updated this checkout while the user was in a terminal.
    const onFocus = () => {
      if (!manager.locked && !document.querySelector('dialog[open]')) void refresh()
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refresh, manager.locked])
  const [filters, setFilters] = useState(readFilters)
  const initial = filters.kind === 'subagent' ? 'subagent' : 'skill'
  const [dialog, setDialog] = useState<Dialog>()
  const close = () => setDialog(undefined)
  const { assets } = data
  const newResource = (kind: Kind, group?: string) => setDialog({ type: 'new', kind, group })
  const onCreated = (ids: string[]) => {
    const local = { ...defaults, origin: '本地' }
    setFilters(local)
    saveFilters(local)
    setCreated(ids)
  }
  const importLocal = () => setDialog({ type: 'import' })
  return (
    <>
      {!assets.length ? (
        <div className="start">
          <div className="page-heading">
            <h1>资源库</h1>
            <div className="buttons">
              <button type="button" onClick={() => manager.add(initial)}>
                从上游导入
              </button>
              <button type="button" className="primary" onClick={() => newResource(initial)}>
                <Plus />
                新建本地
              </button>
            </div>
          </div>
          <section className="welcome">
            <div className="welcome-copy">
              <h2>导入本机已有资源</h2>
              <p>扫描现有的 Skill 文件夹或 Subagent TOML 文件，集中纳入当前工作区管理。</p>
              <button type="button" className="primary" onClick={importLocal}>
                <FolderInput />
                导入资源
              </button>
            </div>
            <img alt="" className="welcome-art" src="/library.svg" />
          </section>
          <h2 className="section-title">新建模板</h2>
          <div className="starter-grid">
            <button type="button" className="starter" onClick={() => newResource('skill')}>
              <span className="starter-icon">
                <CodeXml />
              </span>
              <ArrowUpRight className="arrow" />
              <strong>Skill</strong>
              <p>用 Markdown 定义可复用的工作流程，支持 Codex、Claude Code 等本机工具。</p>
              <span className="filetype">
                <FileText />
                SKILL.md
              </span>
            </button>
            <button type="button" className="starter agent" onClick={() => newResource('subagent')}>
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
          manager={manager}
          created={created}
          current={filters}
          setCurrent={setFilters}
          create={(group) => newResource(initial, group)}
          importLocal={importLocal}
          edit={(a) => setDialog({ type: 'new', kind: a.kind, existing: a })}
          editLabels={(asset) => setDialog({ type: 'labels', asset })}
          assign={(ids, group) => setDialog({ type: 'assign', ids, group })}
        />
      )}
      {dialog?.type === 'labels' && <LabelEditor asset={dialog.asset} close={close} />}
      {dialog?.type === 'new' && (
        <Editor
          close={close}
          initial={dialog.kind}
          existing={dialog.existing}
          initialGroup={dialog.group}
          onCreated={onCreated}
        />
      )}
      {dialog?.type === 'import' && <ImportDialog close={close} initial={initial} />}
      {dialog?.type === 'assign' && (
        <AssignPicker ids={dialog.ids} group={dialog.group} close={close} />
      )}
      {manager.dialogs}
    </>
  )
}
