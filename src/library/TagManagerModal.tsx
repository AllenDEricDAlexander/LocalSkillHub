import { useEffect, useMemo, useState } from 'react'
import { Check, Filter, LoaderCircle, Pencil, Plus, Search, Tag, Trash2 } from 'lucide-react'
import { hub, type Asset } from '../platform/api'
import { sourceLabel } from './catalog'
import { useHub } from '../app/state'
import { Alert, Modal, ResourceIcon, SearchBox, useTask } from '../components/ui'

export function allWorkspaceTags(data: { assets: Asset[]; tags?: string[] }): string[] {
  const unique = new Set<string>()
  for (const raw of data.tags || []) {
    const trimmed = raw.trim()
    if (trimmed) unique.add(trimmed)
  }
  for (const asset of data.assets) {
    for (const raw of asset.tags) {
      const trimmed = raw.trim()
      if (trimmed) unique.add(trimmed)
    }
  }
  return [...unique].sort((a, b) => a.localeCompare(b, 'zh'))
}

function validateTagName(raw: string): { name: string; error?: string } {
  const name = raw.trim()
  if (!name) return { name: '', error: '请输入标签名称。' }
  if (/[,，]/.test(name)) return { name, error: '标签名称不能包含逗号。' }
  if (name.length > 64) return { name, error: '标签名称不能超过 64 个字符。' }
  return { name }
}

function sameIdSet(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false
  for (const item of a) if (!b.has(item)) return false
  return true
}

type Props = {
  initialTag?: string
  activeFilterTag?: string
  onFilterTag: (tag: string, closeModal: boolean) => void
  close: () => void
}

export function TagManagerModal({ initialTag = '', activeFilterTag = '', onFilterTag, close }: Props) {
  const { data, refresh } = useHub()
  const { busy, error, run, setError } = useTask()

  const allTags = useMemo(() => allWorkspaceTags(data), [data])
  const tagCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const name of allTags) counts.set(name, 0)
    for (const asset of data.assets) {
      for (const t of asset.tags) {
        counts.set(t, (counts.get(t) || 0) + 1)
      }
    }
    return counts
  }, [allTags, data.assets])

  const [selectedTag, setSelectedTag] = useState(() =>
    initialTag && allTags.includes(initialTag) ? initialTag : allTags[0] || '',
  )
  const [newTagInput, setNewTagInput] = useState('')
  const [tagQuery, setTagQuery] = useState('')

  const [renaming, setRenaming] = useState(false)
  const [renameInput, setRenameInput] = useState('')
  const [confirmDelete, setConfirmDelete] = useState(false)

  const [memberQuery, setMemberQuery] = useState('')
  const [memberTab, setMemberTab] = useState<'bound' | 'all'>(() => {
    const first = initialTag && allTags.includes(initialTag) ? initialTag : allTags[0] || ''
    return first && (tagCounts.get(first) || 0) > 0 ? 'bound' : 'all'
  })

  useEffect(() => {
    if (selectedTag && allTags.includes(selectedTag)) return
    const fallback = allTags[0] || ''
    setSelectedTag(fallback)
    setRenaming(false)
    setConfirmDelete(false)
    if (!fallback || (tagCounts.get(fallback) || 0) === 0) setMemberTab('all')
  }, [allTags, selectedTag, tagCounts])

  const boundIds = useMemo(() => {
    if (!selectedTag) return new Set<string>()
    return new Set(data.assets.filter((a) => a.tags.includes(selectedTag)).map((a) => a.id))
  }, [data.assets, selectedTag])

  const boundSignature = useMemo(() => selectedTag + '::' + [...boundIds].sort().join(','), [selectedTag, boundIds])
  const [draftIds, setDraftIds] = useState<Set<string>>(() => new Set(boundIds))

  useEffect(() => {
    setDraftIds(new Set(boundIds))
  }, [boundSignature])

  const isDirty = useMemo(() => !sameIdSet(boundIds, draftIds), [boundIds, draftIds])

  const visibleTags = useMemo(() => {
    const q = tagQuery.trim().toLowerCase()
    if (!q) return allTags
    return allTags.filter((name) => name.toLowerCase().includes(q))
  }, [allTags, tagQuery])

  const filteredAssets = useMemo(() => {
    const q = memberQuery.trim().toLowerCase()
    return data.assets
      .filter((asset) => {
        if (memberTab === 'bound' && !boundIds.has(asset.id) && !draftIds.has(asset.id)) return false
        if (!q) return true
        const haystack = [
          asset.name,
          asset.id,
          asset.category || '未分类',
          asset.summary,
          asset.description,
          sourceLabel(asset),
          asset.upstream?.repo || asset.group || '',
          ...asset.tags,
        ]
          .join(' ')
          .toLowerCase()
        return q.split(/\s+/).every((part) => haystack.includes(part))
      })
      .sort(
        (a, b) =>
          a.kind.localeCompare(b.kind) ||
          a.name.localeCompare(b.name, 'en') ||
          a.slug.localeCompare(b.slug, 'en'),
      )
  }, [data.assets, memberTab, boundIds, draftIds, memberQuery])

  const checkedVisibleCount = useMemo(
    () => filteredAssets.filter((a) => draftIds.has(a.id)).length,
    [filteredAssets, draftIds],
  )

  function selectTag(next: string) {
    if (busy || next === selectedTag) return
    setSelectedTag(next)
    setRenaming(false)
    setConfirmDelete(false)
    setError('')
    setMemberTab((tagCounts.get(next) || 0) > 0 ? 'bound' : 'all')
  }

  function handleCreate(event: React.FormEvent) {
    event.preventDefault()
    if (busy) return
    const { name, error: validationError } = validateTagName(newTagInput)
    if (validationError) {
      setError(validationError)
      return
    }
    if (allTags.includes(name)) {
      setSelectedTag(name)
      setMemberTab((tagCounts.get(name) || 0) > 0 ? 'bound' : 'all')
      setError(`标签「${name}」已存在，已定位到该标签。`)
      return
    }
    void run(async () => {
      await hub('tag_create', { name })
      await refresh(`已新建标签「${name}」`)
      setNewTagInput('')
      setTagQuery('')
      setSelectedTag(name)
      setRenaming(false)
      setConfirmDelete(false)
      setMemberTab('all')
    })
  }

  function handleRename(event: React.FormEvent) {
    event.preventDefault()
    if (busy || !selectedTag) return
    const { name, error: validationError } = validateTagName(renameInput)
    if (validationError) {
      setError(validationError)
      return
    }
    if (name === selectedTag) {
      setRenaming(false)
      setError('')
      return
    }
    if (allTags.includes(name)) {
      setError(`标签「${name}」已存在，请使用其他名称。`)
      return
    }
    void run(async () => {
      const previous = selectedTag
      await hub('tag_rename', { old_name: previous, new_name: name })
      await refresh(`已将标签「${previous}」重命名为「${name}」`)
      if (activeFilterTag === previous) onFilterTag(name, false)
      setSelectedTag(name)
      setRenaming(false)
    })
  }

  function handleDelete() {
    if (busy || !selectedTag) return
    const target = selectedTag
    const remaining = allTags.filter((item) => item !== target)
    void run(async () => {
      await hub('tag_delete', { name: target })
      await refresh(`已删除标签「${target}」`)
      if (activeFilterTag === target) onFilterTag('', false)
      setConfirmDelete(false)
      setRenaming(false)
      const next = remaining[0] || ''
      setSelectedTag(next)
      setMemberTab(next && (tagCounts.get(next) || 0) > 0 ? 'bound' : 'all')
    })
  }

  function toggleMember(id: string, checked: boolean) {
    setDraftIds((prev) => {
      const next = new Set(prev)
      if (checked) next.add(id)
      else next.delete(id)
      return next
    })
  }

  function toggleAllVisible(checked: boolean) {
    setDraftIds((prev) => {
      const next = new Set(prev)
      for (const asset of filteredAssets) {
        if (checked) next.add(asset.id)
        else next.delete(asset.id)
      }
      return next
    })
  }

  function saveMembers() {
    if (busy || !selectedTag || !isDirty) return
    void run(async () => {
      const assetIds = [...draftIds]
      await hub('tag_set_assets', { name: selectedTag, asset_ids: assetIds })
      await refresh(`已保存标签「${selectedTag}」的关联资源（${assetIds.length} 项）`)
    })
  }

  return (
    <Modal wide title="标签管理" close={close} locked={busy}>
      <div className="tag-manager">
        <aside className="tag-manager-sidebar" aria-label="全部标签列表">
          <form className="tag-create-form" onSubmit={handleCreate}>
            <input
              type="text"
              maxLength={64}
              disabled={busy}
              value={newTagInput}
              onChange={(e) => setNewTagInput(e.target.value)}
              aria-label="新建标签名称"
              placeholder="新建标签名称…"
            />
            <button type="submit" className="primary" disabled={busy || !newTagInput.trim()}>
              <Plus />
              <span>新建</span>
            </button>
          </form>

          {(allTags.length > 6 || tagQuery.trim() !== '') && (
            <div className="tag-sidebar-search">
              <Search />
              <input
                type="search"
                autoComplete="off"
                value={tagQuery}
                onChange={(e) => setTagQuery(e.target.value)}
                aria-label="筛选标签"
                placeholder="筛选标签…"
              />
            </div>
          )}

          <div className="tag-manager-list" role="listbox" aria-label="标签目录">
            {visibleTags.map((name) => {
              const count = tagCounts.get(name) || 0
              const active = name === selectedTag
              return (
                <button
                  type="button"
                  key={name}
                  role="option"
                  aria-selected={active}
                  disabled={busy}
                  className={'tag-manager-item' + (active ? ' is-active' : '')}
                  onClick={() => selectTag(name)}
                >
                  <Tag />
                  <span className="tag-manager-item-name" title={name}>
                    {name}
                  </span>
                  <code className="tag-manager-item-count">{count}</code>
                </button>
              )
            })}
            {!allTags.length && (
              <p className="tag-sidebar-empty">暂无标签，在上方输入名称即可新建第一个标签。</p>
            )}
            {allTags.length > 0 && !visibleTags.length && (
              <p className="tag-sidebar-empty">没有匹配的标签</p>
            )}
          </div>

          <div className="tag-sidebar-footer">
            <span>共 {allTags.length} 个标签</span>
          </div>
        </aside>

        <section className="tag-manager-main" aria-label="标签详情与关联资源">
          {selectedTag ? (
            <>
              <header className="tag-inspector-header">
                {renaming ? (
                  <form className="tag-rename-form" onSubmit={handleRename}>
                    <input
                      type="text"
                      autoFocus
                      maxLength={64}
                      disabled={busy}
                      value={renameInput}
                      onChange={(e) => setRenameInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                          e.preventDefault()
                          e.stopPropagation()
                          setRenaming(false)
                          setError('')
                        }
                      }}
                      aria-label="重命名标签"
                      placeholder="输入新标签名称"
                    />
                    <button
                      type="submit"
                      className="primary"
                      disabled={busy || !renameInput.trim()}
                    >
                      <Check />
                      <span>保存</span>
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setRenaming(false)
                        setError('')
                      }}
                    >
                      取消
                    </button>
                  </form>
                ) : (
                  <div className="tag-inspector-title">
                    <Tag />
                    <strong>{selectedTag}</strong>
                    <code>{boundIds.size} 项已绑定</code>
                    <button
                      type="button"
                      className="tag-inline-btn"
                      disabled={busy}
                      onClick={() => {
                        setConfirmDelete(false)
                        setRenameInput(selectedTag)
                        setRenaming(true)
                        setError('')
                      }}
                    >
                      <Pencil />
                      <span>重命名</span>
                    </button>
                  </div>
                )}

                {!renaming && (
                  <div className="tag-inspector-actions">
                    {confirmDelete ? (
                      <>
                        <button
                          type="button"
                          className="danger"
                          disabled={busy}
                          onClick={handleDelete}
                        >
                          {busy && <LoaderCircle className="spin" />}
                          <span>确认删除（将从 {boundIds.size} 项资源移除）</span>
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setConfirmDelete(false)}
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          disabled={busy}
                          title={`在资源库中按标签「${selectedTag}」筛选`}
                          onClick={() => onFilterTag(selectedTag, true)}
                        >
                          <Filter />
                          <span>在资源库筛选</span>
                        </button>
                        <button
                          type="button"
                          className="tag-delete-trigger"
                          disabled={busy}
                          onClick={() => setConfirmDelete(true)}
                        >
                          <Trash2 />
                          <span>删除标签</span>
                        </button>
                      </>
                    )}
                  </div>
                )}
              </header>

              <div className="tag-members-toolbar">
                <SearchBox
                  value={memberQuery}
                  set={setMemberQuery}
                  placeholder="搜索要绑定/解绑的资源…"
                />
                <div className="segments tag-member-tabs" role="group" aria-label="资源范围">
                  <button
                    type="button"
                    aria-pressed={memberTab === 'bound'}
                    onClick={() => setMemberTab('bound')}
                  >
                    已绑定 <span>{draftIds.size}</span>
                  </button>
                  <button
                    type="button"
                    aria-pressed={memberTab === 'all'}
                    onClick={() => setMemberTab('all')}
                  >
                    全部资源 <span>{data.assets.length}</span>
                  </button>
                </div>
              </div>

              {filteredAssets.length > 0 && (
                <div className="tag-members-batchbar">
                  <label>
                    <input
                      type="checkbox"
                      disabled={busy}
                      checked={checkedVisibleCount === filteredAssets.length}
                      ref={(el) => {
                        if (el) {
                          el.indeterminate =
                            checkedVisibleCount > 0 && checkedVisibleCount < filteredAssets.length
                        }
                      }}
                      onChange={(e) => toggleAllVisible(e.target.checked)}
                    />
                    <span>
                      全选当前列表 ({checkedVisibleCount}/{filteredAssets.length})
                    </span>
                  </label>
                  {isDirty && <span className="tag-dirty-pill">有未保存的关联变更</span>}
                </div>
              )}

              <div className="tag-members-list">
                {filteredAssets.map((asset) => {
                  const isChecked = draftIds.has(asset.id)
                  const originDetail = asset.upstream
                    ? asset.upstream.repo
                    : asset.group || ''
                  return (
                    <label
                      key={asset.id}
                      className={'tag-member-row' + (isChecked ? ' is-checked' : '')}
                    >
                      <input
                        type="checkbox"
                        disabled={busy}
                        checked={isChecked}
                        onChange={(e) => toggleMember(asset.id, e.target.checked)}
                      />
                      <ResourceIcon kind={asset.kind} category={asset.category} />
                      <span className="tag-member-copy">
                        <span className="tag-member-title">
                          <strong>{asset.name}</strong>
                          {asset.kind === 'subagent' && (
                            <span className="resource-kind-tag">Agent</span>
                          )}
                          <code>{asset.category || '未分类'}</code>
                        </span>
                        <small>
                          {sourceLabel(asset)}
                          {originDetail ? ' · ' + originDetail : ''} · {asset.id}
                        </small>
                      </span>
                    </label>
                  )
                })}
                {!filteredAssets.length && (
                  <div className="tag-members-empty">
                    {memberTab === 'bound' && !memberQuery.trim() ? (
                      <>
                        <p>当前标签尚未关联任何资源。</p>
                        <button type="button" onClick={() => setMemberTab('all')}>
                          切换到全部资源进行绑定
                        </button>
                      </>
                    ) : (
                      <p>没有匹配的资源。</p>
                    )}
                  </div>
                )}
              </div>

              {error && (
                <div className="tag-manager-error">
                  <Alert>{error}</Alert>
                </div>
              )}

              <footer className="tag-inspector-footer">
                <span className="tag-footer-summary">
                  {isDirty
                    ? `待保存：已选 ${draftIds.size} 项（原 ${boundIds.size} 项）`
                    : `当前已关联 ${boundIds.size} 项资源`}
                </span>
                <div className="tag-footer-buttons">
                  {isDirty && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setDraftIds(new Set(boundIds))}
                    >
                      还原更改
                    </button>
                  )}
                  <button type="button" disabled={busy} onClick={close}>
                    关闭
                  </button>
                  <button
                    type="button"
                    className="primary"
                    disabled={busy || !isDirty}
                    onClick={saveMembers}
                  >
                    {busy && <LoaderCircle className="spin" />}
                    <span>保存关联资源</span>
                  </button>
                </div>
              </footer>
            </>
          ) : (
            <div className="tag-inspector-blank">
              <div className="tag-inspector-blank-body">
                <Tag />
                <h3>创建或选择标签</h3>
                <p>在左侧新建标签后，可在此重命名、删除或批量勾选要关联的 Skill 与 Subagent。</p>
                {error && <Alert>{error}</Alert>}
              </div>
              <footer className="tag-inspector-footer">
                <span className="tag-footer-summary">尚未创建标签</span>
                <div className="tag-footer-buttons">
                  <button type="button" disabled={busy} onClick={close}>
                    关闭
                  </button>
                </div>
              </footer>
            </div>
          )}
        </section>
      </div>
    </Modal>
  )
}
