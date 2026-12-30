import { useMemo, useState } from 'react'
import {
  ArrowDown,
  ArrowUp,
  ArrowUpToLine,
  Eye,
  EyeOff,
  GripVertical,
  RotateCcw,
  Sparkles,
} from 'lucide-react'
import {
  assignedIds,
  errorText,
  hiddenToolsSet,
  hub,
  kindNames,
  moveArrayItem,
  orderedTools,
  toolNames,
  tools as defaultTools,
  type Asset,
  type Tool,
} from '../platform/api'
import { groupResources, type ResourceGroup } from '../library/catalog'
import { useHub } from '../app/state'
import { useT } from '../i18n'
import { Alert, DialogButtons, Modal, ResourceIcon, SearchBox } from './ui'

export function ToolOrderModal({
  close,
  onSaved,
}: {
  close: () => void
  onSaved?: () => void | Promise<void>
}) {
  const { data, refresh, notify } = useHub()
  const t = useT()
  const [draft, setDraft] = useState<Tool[]>(() => orderedTools(data.order))
  const [hidden, setHidden] = useState<Set<Tool>>(() => hiddenToolsSet(data.order))
  const [dragIdx, setDragIdx] = useState<number | null>(null)
  const [overIdx, setOverIdx] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const usageCounts = useMemo(() => {
    const counts = {} as Record<Tool, number>
    for (const t of defaultTools) {
      const unique = new Set<string>()
      for (const target of data.targets) {
        for (const id of assignedIds(target.assignments, t)) unique.add(id)
      }
      counts[t] = unique.size
    }
    return counts
  }, [data.targets])

  const visibleCount = draft.length - hidden.size

  function toggleHidden(tool: Tool) {
    setHidden((cur) => {
      const next = new Set(cur)
      if (next.has(tool)) {
        next.delete(tool)
      } else if (draft.length - next.size > 1) {
        next.add(tool)
      }
      return next
    })
  }

  function keepUsedOnly() {
    const active = draft.filter((t) => usageCounts[t] > 0)
    const keepSet = new Set<Tool>(
      active.length > 0 ? active : (['codex', 'claude', 'agy', 'gemini'] as Tool[]),
    )
    const nextHidden = new Set<Tool>(draft.filter((t) => !keepSet.has(t)))
    const nextDraft = [
      ...draft.filter((t) => keepSet.has(t)),
      ...draft.filter((t) => !keepSet.has(t)),
    ]
    setDraft(nextDraft)
    setHidden(nextHidden)
  }

  function sortActiveFirst() {
    const next = [...draft].sort(
      (a, b) =>
        Number(hidden.has(a)) - Number(hidden.has(b)) ||
        usageCounts[b] - usageCounts[a] ||
        draft.indexOf(a) - draft.indexOf(b),
    )
    setDraft(next)
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError('')
    try {
      const hiddenList = draft.filter((t) => hidden.has(t))
      await hub('order_save', {
        tools: draft,
        hidden_tools: hiddenList,
      })
      await refresh()
      await onSaved?.()
      notify(
        hiddenList.length > 0
          ? t('已更新全局工具设置（显示 {visible} 款，隐藏 {hidden} 款）', {
              visible: draft.length - hiddenList.length,
              hidden: hiddenList.length,
            })
          : t('全局工具顺序与显示设置已生效'),
      )
      close()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  let visibleRank = 0

  return (
    <Modal wide title={t('全局工具排序与显示管理（全站生效）')} close={close} locked={busy}>
      <form onSubmit={submit}>
        <div className="modal-body">
          <div className="row-wrap" style={{ justifyContent: 'space-between' }}>
            <small>
              {t('当前显示 {visible} 款工具，已隐藏 {hidden} 款。隐藏不会删除已有配置或软链接，可随时恢复显示。', {
                visible: visibleCount,
                hidden: hidden.size,
              })}
            </small>
            <div className="buttons">
              <button
                type="button"
                className="mgmt-compact-btn"
                disabled={busy}
                onClick={keepUsedOnly}
                title={t('一键隐藏当前未分配任何 Skill 的工具，只保留在用工具')}
              >
                <Eye size={13} />
                <span>{t('仅显示已用工具')}</span>
              </button>
              {hidden.size > 0 && (
                <button
                  type="button"
                  className="mgmt-compact-btn"
                  disabled={busy}
                  onClick={() => setHidden(new Set())}
                >
                  {t('全部显示')}
                </button>
              )}
              <button
                type="button"
                className="mgmt-compact-btn"
                disabled={busy}
                onClick={sortActiveFirst}
                title={t('按显示状态与已分配的 Skill 数量从高到低自动排列')}
              >
                <Sparkles size={13} />
                <span>{t('常用置前')}</span>
              </button>
              <button
                type="button"
                className="mgmt-compact-btn"
                disabled={busy}
                onClick={() => {
                  setDraft([...defaultTools])
                  setHidden(new Set())
                }}
              >
                <RotateCcw size={13} />
                <span>{t('恢复默认')}</span>
              </button>
            </div>
          </div>

          <div className="sortable-list" role="list" aria-label={t('工具顺序与显示列表')}>
            {draft.map((tool, idx) => {
              const count = usageCounts[tool]
              const isHidden = hidden.has(tool)
              if (!isHidden) visibleRank += 1
              return (
                <div
                  key={tool}
                  role="listitem"
                  draggable={!busy}
                  onDragStart={() => setDragIdx(idx)}
                  onDragOver={(e) => {
                    e.preventDefault()
                    if (overIdx !== idx) setOverIdx(idx)
                  }}
                  onDragEnd={() => {
                    setDragIdx(null)
                    setOverIdx(null)
                  }}
                  onDrop={(e) => {
                    e.preventDefault()
                    if (dragIdx !== null && dragIdx !== idx) {
                      setDraft((cur) => moveArrayItem(cur, dragIdx, idx))
                    }
                    setDragIdx(null)
                    setOverIdx(null)
                  }}
                  className={
                    'sortable-row' +
                    (isHidden ? ' is-hidden-tool' : '') +
                    (dragIdx === idx ? ' is-dragging' : '') +
                    (overIdx === idx && dragIdx !== idx ? ' is-drag-over' : '')
                  }
                >
                  <div className="sortable-row-left">
                    <span className="sortable-grip" aria-hidden="true">
                      <GripVertical size={14} />
                    </span>
                    <code className="sortable-rank">{isHidden ? t('隐藏') : `#${visibleRank}`}</code>
                    <strong>{toolNames[tool]}</strong>
                    {count > 0 && (
                      <span className="chip blue">{t('已分配 {count}', { count })}</span>
                    )}
                  </div>
                  <div className="sortable-row-actions">
                    <button
                      type="button"
                      className="mgmt-compact-btn"
                      style={{ minHeight: 24, padding: '0 8px', fontSize: 11.5, marginRight: 4 }}
                      disabled={busy || (!isHidden && visibleCount <= 1)}
                      onClick={() => toggleHidden(tool)}
                      title={
                        isHidden
                          ? t('恢复显示 {tool}', { tool: toolNames[tool] })
                          : visibleCount <= 1
                            ? t('至少保留 1 个可见工具')
                            : t('在全站界面隐藏 {tool}', { tool: toolNames[tool] })
                      }
                    >
                      {isHidden ? <EyeOff size={12.5} /> : <Eye size={12.5} />}
                      <span>{isHidden ? t('已隐藏') : t('显示中')}</span>
                    </button>
                    <button
                      type="button"
                      className="icon-btn small"
                      title={t('置顶')}
                      aria-label={t('置顶 {name}', { name: toolNames[tool] })}
                      disabled={busy || idx === 0}
                      onClick={() => setDraft((cur) => moveArrayItem(cur, idx, 0))}
                    >
                      <ArrowUpToLine size={13} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn small"
                      title={t('上移')}
                      aria-label={t('上移 {name}', { name: toolNames[tool] })}
                      disabled={busy || idx === 0}
                      onClick={() => setDraft((cur) => moveArrayItem(cur, idx, idx - 1))}
                    >
                      <ArrowUp size={13} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn small"
                      title={t('下移')}
                      aria-label={t('下移 {name}', { name: toolNames[tool] })}
                      disabled={busy || idx === draft.length - 1}
                      onClick={() => setDraft((cur) => moveArrayItem(cur, idx, idx + 1))}
                    >
                      <ArrowDown size={13} />
                    </button>
                  </div>
                </div>
              )
            })}
          </div>

          <Alert>{error}</Alert>
        </div>
        <DialogButtons close={close} busy={busy} action={t('保存工具排序与显示设置')} />
      </form>
    </Modal>
  )
}

export function AssetOrderModal({
  close,
  onSaved,
}: {
  close: () => void
  onSaved?: () => void
}) {
  const { data, refresh, notify } = useHub()
  const t = useT()
  const [tab, setTab] = useState<'assets' | 'groups'>('assets')
  const [query, setQuery] = useState('')
  const [assetDraft, setAssetDraft] = useState<Asset[]>(() => [...data.assets])
  const [groupDraft, setGroupDraft] = useState<ResourceGroup[]>(() =>
    groupResources(data.assets, data.order?.groups),
  )
  const [dragIdx, setDragIdx] = useState<number | null>(null)
  const [overIdx, setOverIdx] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const filteredAssets = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return assetDraft.map((item, idx) => ({ item, idx }))
    return assetDraft
      .map((item, idx) => ({ item, idx }))
      .filter(
        ({ item }) =>
          item.name.toLowerCase().includes(q) ||
          item.id.toLowerCase().includes(q) ||
          (item.category || '').toLowerCase().includes(q),
      )
  }, [assetDraft, query])

  function sortAssetsByName() {
    setAssetDraft((cur) =>
      [...cur].sort(
        (a, b) =>
          a.kind.localeCompare(b.kind) ||
          a.name.localeCompare(b.name, 'en') ||
          a.slug.localeCompare(b.slug, 'en'),
      ),
    )
  }

  async function resetCurrentTab() {
    setBusy(true)
    setError('')
    try {
      await hub('order_save', { reset: tab })
      await refresh()
      onSaved?.()
      notify(tab === 'assets' ? t('已恢复默认资源顺序') : t('已恢复默认分组顺序'))
      close()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError('')
    try {
      await hub('order_save', {
        assets: assetDraft.map((a) => a.id),
        groups: groupDraft.map((g) => g.key),
      })
      await refresh()
      onSaved?.()
      notify(t('全局资源与分组排序已保存生效'))
      close()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  const searching = tab === 'assets' && query.trim() !== ''

  return (
    <Modal wide title={t('全局资源与分组排序（全站生效）')} close={close} locked={busy}>
      <form onSubmit={submit}>
        <div className="modal-body">
          <div className="row-wrap" style={{ justifyContent: 'space-between' }}>
            <div className="segments" role="tablist">
              <button
                type="button"
                aria-pressed={tab === 'assets'}
                onClick={() => {
                  setTab('assets')
                  setDragIdx(null)
                  setOverIdx(null)
                }}
              >
                Skill & Subagent ({assetDraft.length})
              </button>
              <button
                type="button"
                aria-pressed={tab === 'groups'}
                onClick={() => {
                  setTab('groups')
                  setDragIdx(null)
                  setOverIdx(null)
                }}
              >
                {t('资源分组')} ({groupDraft.length})
              </button>
            </div>

            <div className="buttons">
              {tab === 'assets' && (
                <button
                  type="button"
                  className="mgmt-compact-btn"
                  disabled={busy}
                  onClick={sortAssetsByName}
                >
                  {t('按名称 A–Z 重排')}
                </button>
              )}
              <button
                type="button"
                className="mgmt-compact-btn"
                disabled={busy}
                onClick={() => void resetCurrentTab()}
              >
                <RotateCcw size={13} />
                <span>{t('重置当前项默认')}</span>
              </button>
            </div>
          </div>

          {tab === 'assets' && (
            <SearchBox
              value={query}
              set={setQuery}
              placeholder={t('搜索资源名称或 ID（搜索时可直接点击「置顶」快速提权）')}
            />
          )}

          {tab === 'assets' ? (
            <div className="sortable-list" role="list" aria-label={t('资源排序列表')}>
              {filteredAssets.map(({ item, idx }) => (
                <div
                  key={item.id}
                  role="listitem"
                  draggable={!busy && !searching}
                  onDragStart={() => setDragIdx(idx)}
                  onDragOver={(e) => {
                    if (searching) return
                    e.preventDefault()
                    if (overIdx !== idx) setOverIdx(idx)
                  }}
                  onDragEnd={() => {
                    setDragIdx(null)
                    setOverIdx(null)
                  }}
                  onDrop={(e) => {
                    if (searching) return
                    e.preventDefault()
                    if (dragIdx !== null && dragIdx !== idx) {
                      setAssetDraft((cur) => moveArrayItem(cur, dragIdx, idx))
                    }
                    setDragIdx(null)
                    setOverIdx(null)
                  }}
                  className={
                    'sortable-row' +
                    (dragIdx === idx ? ' is-dragging' : '') +
                    (overIdx === idx && dragIdx !== idx ? ' is-drag-over' : '')
                  }
                >
                  <div className="sortable-row-left">
                    {!searching && (
                      <span className="sortable-grip" aria-hidden="true">
                        <GripVertical size={14} />
                      </span>
                    )}
                    <code className="sortable-rank">#{idx + 1}</code>
                    <ResourceIcon kind={item.kind} category={item.category} />
                    <strong>{item.name}</strong>
                    {item.kind === 'subagent' && (
                      <span className="chip">{kindNames[item.kind]}</span>
                    )}
                    <small>{t(item.category || '未分类')}</small>
                  </div>
                  <div className="sortable-row-actions">
                    <button
                      type="button"
                      className="icon-btn small"
                      title={t('置顶到第 1 位')}
                      disabled={busy || idx === 0}
                      onClick={() => setAssetDraft((cur) => moveArrayItem(cur, idx, 0))}
                    >
                      <ArrowUpToLine size={13} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn small"
                      title={t('上移')}
                      disabled={busy || idx === 0}
                      onClick={() => setAssetDraft((cur) => moveArrayItem(cur, idx, idx - 1))}
                    >
                      <ArrowUp size={13} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn small"
                      title={t('下移')}
                      disabled={busy || idx === assetDraft.length - 1}
                      onClick={() => setAssetDraft((cur) => moveArrayItem(cur, idx, idx + 1))}
                    >
                      <ArrowDown size={13} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="sortable-list" role="list" aria-label={t('分组排序列表')}>
              {groupDraft.map((group, idx) => (
                <div
                  key={group.key}
                  role="listitem"
                  draggable={!busy}
                  onDragStart={() => setDragIdx(idx)}
                  onDragOver={(e) => {
                    e.preventDefault()
                    if (overIdx !== idx) setOverIdx(idx)
                  }}
                  onDragEnd={() => {
                    setDragIdx(null)
                    setOverIdx(null)
                  }}
                  onDrop={(e) => {
                    e.preventDefault()
                    if (dragIdx !== null && dragIdx !== idx) {
                      setGroupDraft((cur) => moveArrayItem(cur, dragIdx, idx))
                    }
                    setDragIdx(null)
                    setOverIdx(null)
                  }}
                  className={
                    'sortable-row' +
                    (dragIdx === idx ? ' is-dragging' : '') +
                    (overIdx === idx && dragIdx !== idx ? ' is-drag-over' : '')
                  }
                >
                  <div className="sortable-row-left">
                    <span className="sortable-grip" aria-hidden="true">
                      <GripVertical size={14} />
                    </span>
                    <code className="sortable-rank">#{idx + 1}</code>
                    <strong>{group.title}</strong>
                    <span className="chip">{group.custom ? t('本地分组') : t(group.source)}</span>
                    <small>{t('{count} 项', { count: group.assets.length })}</small>
                  </div>
                  <div className="sortable-row-actions">
                    <button
                      type="button"
                      className="icon-btn small"
                      title={t('置顶')}
                      disabled={busy || idx === 0}
                      onClick={() => setGroupDraft((cur) => moveArrayItem(cur, idx, 0))}
                    >
                      <ArrowUpToLine size={13} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn small"
                      title={t('上移')}
                      disabled={busy || idx === 0}
                      onClick={() => setGroupDraft((cur) => moveArrayItem(cur, idx, idx - 1))}
                    >
                      <ArrowUp size={13} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn small"
                      title={t('下移')}
                      disabled={busy || idx === groupDraft.length - 1}
                      onClick={() => setGroupDraft((cur) => moveArrayItem(cur, idx, idx + 1))}
                    >
                      <ArrowDown size={13} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          <Alert>{error}</Alert>
        </div>
        <DialogButtons close={close} busy={busy} action={t('保存全局排序')} />
      </form>
    </Modal>
  )
}
