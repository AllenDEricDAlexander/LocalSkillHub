import { useEffect, useId, useRef, useState } from 'react'
import { Check, Plus, X } from 'lucide-react'
import { hub, errorText, kindNames, type Asset, type Detail, type Kind } from '../platform/api'
import { useHub } from '../app/state'
import { useT } from '../i18n'
import { autoSyncSubscribedAssets } from '../assignments/assignmentModel'
import { assignments, scopeDetails, sourceLabel } from './catalog'
import { Alert, DialogButtons, Modal, ResourceIcon, useTask } from '../components/ui'
import { allWorkspaceTags } from './TagManagerModal'

const subagentMarkdownStarter = (name = 'my-agent') =>
  `---\nname: ${name}\ndescription: 说明这个子代理负责的专业领域与触发时机。\n---\n\n# 角色职责与执行规范\n\n1. 明确输入边界与目标产物。\n2. 在授权范围内执行任务并完成自检验证。\n`

const subagentTomlStarter = (name = 'my-agent') =>
  `name = "${name}"\ndescription = "说明这个子代理负责的任务。"\n\ndeveloper_instructions = """\n说明职责、执行步骤和输出要求。\n"""\n`

const starters = {
  skill:
    '---\nname: my-skill\ndescription: 说明该技能的用途和触发场景。\n---\n\n# 操作步骤\n\n1. 明确输入与目标。\n2. 执行任务并验证输出。\n',
  subagent: subagentMarkdownStarter('my-agent'),
}
export function metadata(tags: string) {
  return tags
    .split(/[,，]/)
    .map((t) => t.trim())
    .filter(Boolean)
}
export function MetaFields({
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
  const t = useT()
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
        {t('用途分类')}
        <input
          list={categories}
          disabled={disabled}
          maxLength={128}
          placeholder={t('未分类')}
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
        {t('场景标签')}
        <input
          placeholder={t('输入新标签（逗号分隔）或点击下方标签')}
          disabled={disabled}
          value={tags}
          onChange={(e) => setTags(e.target.value)}
        />
      </label>
      {pillTags.length > 0 && (
        <div className="tag-picker-group" role="group" aria-label={t('点击切换已有标签')}>
          <span className="tag-picker-hint">{t('已有标签（点击切换）：')}</span>
          <div className="tag-picker-pills">
            {pillTags.map((tagItem) => {
              const active = activeSet.has(tagItem)
              return (
                <button
                  type="button"
                  key={tagItem}
                  disabled={disabled}
                  aria-pressed={active}
                  className={'tag-pill-toggle' + (active ? ' is-active' : '')}
                  onClick={() => toggleTag(tagItem)}
                >
                  {active ? <Check /> : <Plus />}
                  <span>{tagItem}</span>
                </button>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

export function GroupField({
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
  const t = useT()
  const { data } = useHub()
  const list = useId()
  const names = new Set(data.assets.flatMap((a) => (!a.upstream && a.group ? [a.group] : [])))
  return (
    <label>
      <span>
        {t('本地分组')}
        {required && <span className="field-required"> *</span>}
      </span>
      <input
        list={list}
        aria-label={t('本地分组')}
        value={value}
        maxLength={64}
        required={required}
        disabled={disabled}
        onChange={(e) => set(e.target.value)}
        placeholder={required ? t('输入新组名或选择已有分组') : t('输入或选择分组，留空按用途归组')}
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
    const prevName = member.slug || fallback
    const nextName = slug || fallback
    const mdOriginal = `---\nname: ${prevName}\n`
    const tomlOriginal = `name = "${prevName}"\n`
    if (contents[kind].startsWith(mdOriginal)) {
      contents[kind] = `---\nname: ${nextName}\n` + contents[kind].slice(mdOriginal.length)
    } else if (contents[kind].startsWith(tomlOriginal)) {
      contents[kind] = `name = "${nextName}"\n` + contents[kind].slice(tomlOriginal.length)
    }
  }
  return { ...member, slug, contents }
}

export function LocalEditorModal({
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
  const t = useT()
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
      setError(t('请填写整组资源的本地分组名称。'))
      return
    }
    const ids = new Set<string>()
    for (const [index, member] of members.entries()) {
      const id = `${member.kind}/${member.slug}`.toLowerCase()
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(member.slug) || member.slug.endsWith('.')) {
        focusMember(member)
        setError(t('第 {index} 个成员的资源 ID 无效，请检查后再保存。', { index: index + 1 }))
        return
      }
      if (ids.has(id)) {
        focusMember(member)
        setError(t('同一批次包含重复的资源 ID {id}，请使用不同的 ID。', { id }))
        return
      }
      if (!member.contents[member.kind].trim()) {
        focusMember(member, 'content')
        setError(
          t('第 {index} 个成员 {slug} 的正文不能为空。', { index: index + 1, slug: member.slug }),
        )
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
        ? t('已更新仓库资源')
        : batch
          ? t('已创建 {count} 项本地资源', { count: members.length })
          : t('已添加到资源库')
      const latest = await refresh(baseMsg)
      if (!existing) {
        const createdIds = created.map((asset) => asset.id)
        const autoLinked = await autoSyncSubscribedAssets(latest, createdIds)
        if (autoLinked > 0) {
          await refresh(t('{baseMsg}，并自动纳入同步 {count} 项本机链接', { baseMsg, count: autoLinked }))
        }
        onCreated?.(createdIds)
      }
      close()
    })
  }
  return (
    <Modal
      wide
      title={existing ? t('编辑资源') : batch ? t('新建资源组') : t('新建资源')}
      close={close}
      locked={busy}
    >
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
              {t('添加成员')}
            </button>
          </div>
        )}
        <div className="local-editor-workspace">
          {batch && (
            <aside className="local-editor-members" aria-label={t('资源组成员')}>
              <header>
                <strong>{t('成员')}</strong>
                <small>{t('{count} 项', { count: members.length })}</small>
              </header>
              <div className="local-member-list" role="group" aria-label={t('选择要编辑的成员')}>
                {members.map((member, index) => (
                  <button
                    className="local-member"
                    type="button"
                    key={member.key}
                    ref={member.key === active.key ? activeMemberButton : undefined}
                    disabled={busy}
                    aria-pressed={member.key === active.key}
                    onClick={() => setActiveKey(member.key)}
                    title={
                      member.slug
                        ? `${member.kind}/${member.slug}`
                        : t('未命名 {kind}', { kind: kindNames[member.kind] })
                    }
                  >
                    <ResourceIcon kind={member.kind} category={member.category} />
                    <span className="local-member-name">
                      <strong>{member.slug || t('未命名成员 {index}', { index: index + 1 })}</strong>
                      <small>{kindNames[member.kind]}</small>
                    </span>
                  </button>
                ))}
              </div>
              <button type="button" className="local-member-remove" disabled={busy} onClick={removeMember}>
                <X />
                {t('移除当前成员')}
              </button>
            </aside>
          )}
          <div className="modal-body local-editor-fields">
            <div className="local-editor-identity">
              {!existing && (
                <div className="local-editor-kind">
                  <span>{t('资源类型')}</span>
                  <div className="segments" role="group" aria-label={t('资源类型')}>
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
                <span>
                  {t('资源 ID')}
                  {!existing && <span className="field-required"> *</span>}
                </span>
                <div className="prefix-input">
                  <code aria-hidden="true">{kind}/</code>
                  <input
                    ref={slugInput}
                    aria-label={t('资源 ID')}
                    required
                    autoFocus={!existing}
                    maxLength={64}
                    pattern="[a-zA-Z0-9][a-zA-Z0-9._\-]*"
                    title={t('使用字母、数字、点、下划线或短横线')}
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
              <span className="row">
                <span>
                  {kind === 'skill' ? 'SKILL.md' : t('Subagent 定义（.md / .toml）')}{' '}
                  <span className="field-required" aria-hidden="true">
                    *
                  </span>
                </span>
                {kind === 'subagent' && !existing && (
                  <span className="segments">
                    <button
                      type="button"
                      disabled={busy}
                      aria-pressed={active.contents.subagent.trimStart().startsWith('---')}
                      onClick={() =>
                        editActive({
                          contents: {
                            ...active.contents,
                            subagent: subagentMarkdownStarter(slug || 'my-agent'),
                          },
                        })
                      }
                    >
                      {t('Markdown 模板')}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      aria-pressed={!active.contents.subagent.trimStart().startsWith('---')}
                      onClick={() =>
                        editActive({
                          contents: {
                            ...active.contents,
                            subagent: subagentTomlStarter(slug || 'my-agent'),
                          },
                        })
                      }
                    >
                      {t('Codex TOML 模板')}
                    </button>
                  </span>
                )}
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
                ? t('保存会更新仓库原文件，已有链接会立即读取新内容。')
                : batch
                  ? t('所有成员使用上方本地分组，一次保存到仓库。')
                  : t('资源保存到仓库，分配并应用链接后才会启用。')}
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
          action={
            existing
              ? t('保存修改')
              : batch
                ? t('创建 {count} 项资源', { count: members.length })
                : t('创建资源')
          }
        />
      </form>
    </Modal>
  )
}

export function LabelEditor({ asset, close }: { asset: Asset; close: () => void }) {
  const t = useT()
  const { data, refresh } = useHub()
  const { busy, error, run } = useTask()
  const [category, setCategory] = useState(asset.category)
  const [tags, setTags] = useState(asset.tags.join('，'))
  const [summary, setSummary] = useState(asset.summary || '')
  return (
    <Modal title={t('编辑用途与标签')} close={close} locked={busy}>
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
            const latest = await refresh(t('已保存用途与标签'))
            const autoLinked = await autoSyncSubscribedAssets(latest, [asset.id])
            if (autoLinked > 0) {
              await refresh(
                t('已保存用途与标签，并自动纳入同步 {count} 项本机链接', { count: autoLinked }),
              )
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
                {t(sourceLabel(asset))} · {asset.id}
              </small>
              <small>
                {t('作用域')} ·{' '}
                {scopeDetails(asset, assignments([asset], data.targets).get(asset.id) || []).join('、')}
              </small>
            </div>
          </div>
          <MetaFields {...{ category, setCategory, tags, setTags, disabled: busy }} />
          <label>
            {t('用途简述')}
            <input
              maxLength={160}
              disabled={busy}
              placeholder={t('用一句话说明它适合处理什么任务')}
              value={summary}
              onChange={(e) => setSummary(e.target.value)}
            />
          </label>
          <small>{t('仅更新 meta.toml，保留原文和来源信息。')}</small>
          <Alert>{error}</Alert>
        </div>
        <DialogButtons close={close} busy={busy} action={t('保存标签')} />
      </form>
    </Modal>
  )
}

