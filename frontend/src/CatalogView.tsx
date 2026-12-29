import { useMemo, useState } from 'react'
import {
  Bot,
  Box,
  Braces,
  Clapperboard,
  CodeXml,
  Cpu,
  FileCode2,
  Filter,
  FlaskConical,
  LayoutGrid,
  Link2,
  List,
  Paintbrush,
  SearchX,
  Server,
  SlidersHorizontal,
  Spline,
  Tag,
  Tags,
  Wrench,
  X,
  type LucideIcon,
} from 'lucide-react'
import { type Asset } from './api'
import {
  assignments,
  categories,
  defaults,
  matchesScope,
  matchesUpstream,
  results,
  saveFilters,
  scopeDetails,
  scopeNames,
  scopeOptions,
  sourceLabel,
  sourceLabels,
  tagOptions,
  toggleVisible,
  upstreamOptions,
  type Filters,
} from './catalog'
import { Empty, SearchBox, Select } from './ui'
import { useHub } from './state'
import { UpstreamFilter } from './UpstreamFilter'

const topics: Record<string, LucideIcon> = {
  前端: CodeXml,
  后端: Server,
  设计: Paintbrush,
  硬件: Cpu,
  动效: Spline,
  视频: Clapperboard,
  工程制造: Box,
  机器人: Bot,
  测试: FlaskConical,
  研发工具: Wrench,
}
export function readFilters(): Filters {
  try {
    const fields = JSON.parse(sessionStorage.getItem('lsh-search') || '{}')
    const saved = { ...defaults, ...fields }
    return { ...saved, origin: sourceLabels.includes(saved.origin) ? saved.origin : '' }
  } catch {
    return defaults
  }
}

type Props = {
  current: Filters
  setCurrent: (filters: Filters) => void
  open: (a: Asset) => void
  editLabels: (a: Asset) => void
  assign: (ids: string[]) => void
}

export function CatalogView({ current, setCurrent, open, editLabels, assign }: Props) {
  const {
    data: { assets, targets },
    checked,
    setChecked,
  } = useHub()
  const [list, setList] = useState(() => localStorage.getItem('lsh-view') !== 'grid')
  const [toggle, setToggle] = useState(false)
  const [review, setReview] = useState(false)
  const assigned = useMemo(() => assignments(assets, targets), [assets, targets])
  const typed = useMemo(
    () => assets.filter((a) => current.kind === 'all' || a.kind === current.kind),
    [assets, current.kind],
  )
  const topicsAvailable = useMemo(() => categories(typed), [typed])
  const scopes = useMemo(() => scopeOptions(assets, targets), [assets, targets])
  const scoped = useMemo(
    () => typed.filter((a) => !current.category || a.category === current.category),
    [typed, current.category],
  )
  const choices = useMemo(() => tagOptions(scoped), [scoped])
  const filtered = useMemo(
    () => results(assets, current, assigned, targets),
    [assets, current, assigned, targets],
  )
  const selected = assets.filter((a) => checked.has(a.id))
  const reviewing = review && !!selected.length
  const visible = reviewing ? selected : filtered
  const checkedHere = visible.filter((a) => checked.has(a.id)).length
  const { kind, category, query, tag, scope, origin, upstream } = current
  const repos = useMemo(
    () => upstreamOptions(typed.filter((a) => !origin || sourceLabel(a) === origin)),
    [typed, origin],
  )
  const repo = repos.find((item) => item.key === upstream)
  const markers = [category, tag, origin, scope, upstream].filter(Boolean)
  const active = markers.length > 0 || query !== ''
  function update(change: Partial<Filters>) {
    setReview(false)
    const value = { ...current, ...change }
    setCurrent(value)
    saveFilters(value)
  }
  function chooseTopic(name: string) {
    update({ category: category === name ? '' : name, tag: '' })
    window.scrollTo(0, 0)
  }
  function switchType(next: Filters['kind']) {
    const items = assets.filter((a) => next === 'all' || a.kind === next)
    update({
      kind: next,
      category: items.some((a) => a.category === category) ? category : '',
      origin: items.some((a) => sourceLabel(a) === origin) ? origin : '',
      upstream: items.some((a) => matchesUpstream(a, upstream)) ? upstream : '',
      tag: items.some((a) => a.tags.includes(tag)) ? tag : '',
      scope: items.some((a) => matchesScope(a, assigned.get(a.id) || [], scope, targets)) ? scope : '',
    })
  }
  function changeOne(id: string) {
    setChecked(toggleVisible(checked, [id], !checked.has(id)))
    if (selected.length === 1 && checked.has(id)) setReview(false)
  }
  function clear() {
    update({ ...defaults, kind })
  }
  const selectAll = (
    <input
      type="checkbox"
      aria-label="全选当前结果"
      disabled={!visible.length}
      checked={!!visible.length && checkedHere === visible.length}
      ref={(box) => {
        if (box) box.indeterminate = checkedHere > 0 && checkedHere < visible.length
      }}
      onChange={(e) => {
        setChecked(
          toggleVisible(
            checked,
            visible.map((a) => a.id),
            e.target.checked,
          ),
        )
        setReview(false)
      }}
    />
  )
  return (
    <>
      <div className="catalog-controls" hidden={reviewing}>
        <div className="catalog-switch">
          <div className="type-tabs" aria-label="资源类型">
            {(['all', 'skill', 'subagent'] as const).map((v) => (
              <button key={v} aria-pressed={kind === v} onClick={() => switchType(v)}>
                {v === 'all' ? '全部资源' : v === 'skill' ? 'Skill' : 'Subagent'}
                <span>{v === 'all' ? assets.length : assets.filter((a) => a.kind === v).length}</span>
              </button>
            ))}
          </div>
          <div className="segments icons view-button">
            {[true, false].map((v) => (
              <button
                key={String(v)}
                aria-pressed={v === list}
                aria-label={v ? '列表视图' : '网格视图'}
                title={v ? '列表视图' : '网格视图'}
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
        <div className="catalog-query">
          <SearchBox
            value={query}
            set={(q) => update({ query: q })}
            placeholder="搜索名称、用途、来源或作用域"
          />
          {(repos.length > 0 || upstream) && (
            <UpstreamFilter value={upstream} options={repos} onChange={(v) => update({ upstream: v })} />
          )}
          <button
            className={'filter-toggle' + (toggle || markers.length ? ' is-on' : '')}
            aria-pressed={toggle}
            onClick={() => setToggle(!toggle)}
            aria-controls="facet-panel"
          >
            <SlidersHorizontal />
            筛选{markers.length ? ' ' + markers.length : ''}
          </button>
          <div className={'facet-panel' + (toggle ? ' expanded' : '')} id="facet-panel">
            <div className="mobile-topic">
              <Select label="按用途筛选" value={category} onChange={chooseTopic}>
                <option value="">全部用途</option>
                {topicsAvailable.map((c) => (
                  <option key={c}>{c}</option>
                ))}
              </Select>
            </div>
            <Select label="按标签筛选" value={tag} onChange={(v) => update({ tag: v })}>
              <option value="">全部标签</option>
              {choices.map(([name, count]) => (
                <option key={name} value={name}>
                  {name} ({count})
                </option>
              ))}
            </Select>
            <Select
              label="按来源筛选"
              value={origin}
              onChange={(v) =>
                update({
                  origin: v,
                  upstream:
                    !v || typed.some((a) => matchesUpstream(a, upstream) && sourceLabel(a) === v)
                      ? upstream
                      : '',
                })
              }
            >
              <option value="">全部来源</option>
              {sourceLabels.map((name) => (
                <option key={name}>{name}</option>
              ))}
            </Select>
            <Select label="按作用域筛选" value={scope} onChange={(v) => update({ scope: v })}>
              <option value="">全部作用域</option>
              {scopes.map(({ value, label }) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </Select>
          </div>
        </div>
        {topicsAvailable.length > 1 && (
          <div className="topic-strip" role="group" aria-label="用途分类">
            <button aria-pressed={!category} onClick={() => chooseTopic('')}>
              全部用途
            </button>
            {topicsAvailable.map((c) => (
              <button key={c} aria-pressed={category === c} onClick={() => chooseTopic(c)}>
                {c}
              </button>
            ))}
          </div>
        )}
        {active && (
          <div className="applied-filters">
            <Filter />
            <span>找到 {visible.length} 项</span>
            {(['upstream', 'category', 'tag', 'origin', 'scope'] as const).map(
              (field) =>
                current[field] && (
                  <button
                    className="picked"
                    key={field}
                    onClick={() => (field === 'category' ? chooseTopic('') : update({ [field]: '' }))}
                  >
                    {field === 'scope'
                      ? scopes.find((option) => option.value === scope)?.label || scope
                      : field === 'upstream'
                        ? repo?.repo || '上游已移除'
                        : current[field]}{' '}
                    <X />
                  </button>
                ),
            )}
            <button className="link" onClick={clear}>
              清除筛选
            </button>
          </div>
        )}
      </div>

      {(visible.length > 0 || selected.length > 0) && (
        <div className={'catalog-results ' + (list ? 'is-list' : 'is-grid')}>
          <div className="result-heading">
            <div className="all-results">
              {selectAll}
              {selected.length ? (
                <>
                  <strong>
                    已选 {selected.length} 项
                    {!reviewing && checkedHere < selected.length && ' · 当前可见 ' + checkedHere}
                  </strong>
                  <button
                    className="link"
                    onClick={() => {
                      setReview(!reviewing)
                      window.scrollTo(0, 0)
                    }}
                  >
                    {reviewing ? '返回筛选' : '查看已选'}
                  </button>
                  <button className="link" onClick={() => assign(selected.map((a) => a.id))}>
                    <Link2 />
                    批量分配
                  </button>
                  <button
                    className="link muted"
                    onClick={() => {
                      setChecked(new Set())
                      setReview(false)
                    }}
                  >
                    取消选择
                  </button>
                </>
              ) : (
                <span>
                  {list ? '资源名称与用途' : '全选当前结果'} <b>{visible.length}</b>
                </span>
              )}
            </div>
            {list && !selected.length && (
              <>
                <span className="field-title topic-title">分类</span>
                <span className="field-title tags-title">标签</span>
                <span className="field-title">来源</span>
                <span className="field-title">作用域</span>
                <span className="field-title">操作</span>
              </>
            )}
          </div>
          <div className="catalog-items">
            {visible.map((a) => {
              const CategoryIcon = a.kind === 'subagent' ? Bot : topics[a.category] || Braces
              const source = sourceLabel(a)
              const refs = assigned.get(a.id) || []
              const scopes = scopeNames(a, refs)
              const location = scopeDetails(a, refs).join('；')
              const chosen = checked.has(a.id)
              const info = [a.name, source, location, a.id].join(' · ')
              return (
                <article
                  className={'resource' + (chosen ? ' selected' : '')}
                  key={a.id}
                  aria-label={info}
                  data-topic={a.category}
                >
                  <div className="resource-summary">
                    <input
                      aria-label={'选择 ' + info}
                      type="checkbox"
                      checked={chosen}
                      onChange={() => changeOne(a.id)}
                    />
                    <button
                      className="open-resource"
                      onClick={() => open(a)}
                      title={info + ' · ' + (a.summary || a.description)}
                    >
                      <span className="resource-name">
                        {a.kind === 'skill' ? <FileCode2 /> : <Bot />}
                        <strong>{a.name}</strong>
                      </span>
                      <span className="resource-description">{a.summary || a.description}</span>
                    </button>
                  </div>
                  <div className="resource-classification">
                    <button
                      className="topic-label"
                      aria-pressed={category === a.category}
                      onClick={() => chooseTopic(a.category)}
                    >
                      <CategoryIcon />
                      {a.category}
                    </button>
                    <div className="tag-line">
                      {a.tags.map((t) => (
                        <button
                          key={t}
                          aria-pressed={t === tag}
                          className="usage-tag"
                          title={'筛选标签 ' + t}
                          onClick={() => {
                            update({ tag: t === tag ? '' : t })
                            window.scrollTo(0, 0)
                          }}
                        >
                          {t}
                        </button>
                      ))}
                      {!a.tags.length && (
                        <button className="add-tags" onClick={() => editLabels(a)}>
                          <Tag />
                          添加标签
                        </button>
                      )}
                    </div>
                  </div>
                  <div
                    className="resource-source"
                    title={[source, a.upstream?.repo].filter(Boolean).join(' · ')}
                  >
                    <small className="resource-meta-label">来源</small>
                    <span>{source}</span>
                    {reviewing && a.upstream && <small>{a.upstream.repo}</small>}
                  </div>
                  <div className="resource-scope" title={location} aria-label={location}>
                    <small className="resource-meta-label">作用域</small>
                    {scopes.length > 0 && <span className="scope-name">{scopes[0]}</span>}
                    {scopes.length > 1 && <small className="scope-more">+{scopes.length - 1} 个作用域</small>}
                    {!refs.length && <small className="not-assigned">未分配</small>}
                  </div>
                  <div className="row-actions">
                    <button
                      className="icon-btn"
                      title="编辑用途与标签"
                      aria-label={'编辑标签 ' + info}
                      onClick={() => editLabels(a)}
                    >
                      <Tags />
                    </button>
                    <button
                      className="assign-link"
                      title="分配资源"
                      aria-label={'分配 ' + info}
                      onClick={() => assign([a.id])}
                    >
                      <Link2 />
                      分配
                    </button>
                  </div>
                </article>
              )
            })}
          </div>
        </div>
      )}
      {!visible.length && (
        <Empty icon={<SearchX />} title="没有匹配的资源" description="试试其他关键词，或清除当前筛选条件。">
          <button onClick={() => update(defaults)}>查看全部资源</button>
        </Empty>
      )}
    </>
  )
}
