import { useState } from 'react'
import { ArrowUpDown } from 'lucide-react'
import { assignedIds, moveArrayItem, toolNames, tools, type Assignment, type Tool } from '../platform/api'
import { t, useT } from '../i18n'
import { Select } from './ui'

const PRIORITY_TOOLS: readonly Tool[] = ['codex', 'agy', 'gemini', 'opencode', 'copilot', 'claude']

export function prioritizeDisplayTools(
  toolList: readonly Tool[],
  customToolOrder?: readonly Tool[],
): Tool[] {
  if (customToolOrder?.length) {
    const rank = new Map(customToolOrder.map((t, i) => [t, i]))
    return [...toolList].sort((a, b) => (rank.get(a) ?? 999) - (rank.get(b) ?? 999))
  }
  const set = new Set(toolList)
  const head = PRIORITY_TOOLS.filter((t) => set.has(t))
  const rest = toolList.filter((t) => !head.includes(t))
  return [...head, ...rest]
}

export type ProjectDirectoryGroup = {
  key: string
  /** Normalized display relative directory (e.g. '.agents/skills'), or '' if unconfigured */
  dir: string
  /** Tools belonging to this project directory in canonical `tools` order */
  tools: Tool[]
  /** Tools ordered with Codex & agy prioritized first for display */
  orderedTools: Tool[]
  /** Primary representative tool (prefers 'codex' if present, else first tool) */
  primary: Tool
  /** Alias of `primary` */
  primaryTool: Tool
  /** True when multiple tools share this project directory */
  isShared: boolean
  /** Short label: e.g. '.agents/skills · 通用' or '.claude/skills · Claude Code' */
  label: string
  /** Alias of `label` */
  shortLabel: string
  /** Compact summary for tables: e.g. '含 Codex、agy 等 11 款' */
  shortToolsHint: string
  /** Detailed summary for project detail readout */
  compatSummary: string
  /** Compatibility description: e.g. '通用目录：同时支持 Codex、agy、Gemini CLI、OpenCode、Copilot CLI 等 11 款工具' */
  compatDescription: string
  /** Full list of compatible tools for tooltips */
  fullToolsList: string
}

export type ProjectDirGroup = ProjectDirectoryGroup

function normalizeProjectDirKey(raw: string, platform: string) {
  const trimmed = raw.trim().replace(/[/\\]+$/, '')
  if (!trimmed) return ''
  return platform === 'Windows' ? trimmed.replace(/\\/g, '/').toLowerCase() : trimmed
}

function displayProjectDir(raw: string) {
  return raw.trim().replace(/[/\\]+$/, '').replace(/\\/g, '/')
}

export function projectDirectoryGroups(
  projectDirs: Partial<Record<Tool, string>> | undefined,
  platform: string,
  customToolOrder?: readonly Tool[],
): ProjectDirectoryGroup[] {
  const map = new Map<string, { dir: string; tools: Tool[] }>()
  const unconfigured: Tool[] = []
  const iterTools = customToolOrder?.length ? customToolOrder : tools

  for (const tool of iterTools) {
    const raw = projectDirs?.[tool] ?? ''
    const norm = normalizeProjectDirKey(raw, platform)
    if (!norm) {
      unconfigured.push(tool)
      continue
    }
    const existing = map.get(norm)
    if (existing) {
      existing.tools.push(tool)
    } else {
      map.set(norm, { dir: displayProjectDir(raw), tools: [tool] })
    }
  }

  const groups: ProjectDirectoryGroup[] = []

  for (const [norm, entry] of map.entries()) {
    const ordered = prioritizeDisplayTools(entry.tools, customToolOrder)
    const primary = customToolOrder?.length
      ? entry.tools[0]
      : entry.tools.includes('codex')
        ? 'codex'
        : entry.tools[0]
    const isShared = entry.tools.length > 1
    const fullToolsList = ordered.map((t) => toolNames[t]).join('、')

    let shortToolsHint: string
    if (!isShared) {
      shortToolsHint = toolNames[primary]
    } else if (ordered.length <= 3) {
      shortToolsHint = t('含 {tools}', { tools: ordered.map((item) => toolNames[item]).join('、') })
    } else {
      shortToolsHint = t('含 {first}、{second} 等 {count} 款', {
        first: toolNames[ordered[0]],
        second: toolNames[ordered[1]],
        count: ordered.length,
      })
    }

    let compatSummary: string
    if (!isShared) {
      compatSummary = toolNames[primary]
    } else if (ordered.length <= 5) {
      compatSummary = t('{tools} {count} 款工具', {
        tools: ordered.map((item) => toolNames[item]).join('、'),
        count: ordered.length,
      })
    } else {
      compatSummary = t('{tools} 等 {count} 款工具', {
        tools: ordered
          .slice(0, 5)
          .map((item) => toolNames[item])
          .join('、'),
        count: ordered.length,
      })
    }

    const label = isShared
      ? `${entry.dir} · ${t('通用')}`
      : `${entry.dir} · ${toolNames[primary]}`

    const compatDescription = isShared
      ? t('通用目录：同时支持 {summary}', { summary: compatSummary })
      : t('独立目录：供 {tool} 使用', { tool: toolNames[primary] })

    groups.push({
      key: 'dir:' + norm,
      dir: entry.dir,
      tools: entry.tools,
      orderedTools: ordered,
      primary,
      primaryTool: primary,
      isShared,
      label,
      shortLabel: label,
      shortToolsHint,
      compatSummary,
      compatDescription,
      fullToolsList,
    })
  }

  for (const tool of unconfigured) {
    const name = toolNames[tool]
    const label = `${name} · ${t('待配置目录')}`
    groups.push({
      key: 'unconfigured:' + tool,
      dir: '',
      tools: [tool],
      orderedTools: [tool],
      primary: tool,
      primaryTool: tool,
      isShared: false,
      label,
      shortLabel: label,
      shortToolsHint: name,
      compatSummary: name,
      compatDescription: t('{tool} 尚未配置项目相对目录', { tool: name }),
      fullToolsList: name,
    })
  }

  return groups
}

export const projectDirGroups = projectDirectoryGroups

/**
 * Computes effective assigned asset IDs for a tool or shared project directory group:
 * union of `skill/*` across `groupTools`, plus `subagent/*` on `'codex'` when `'codex'` is in `groupTools`.
 */
export function groupAssignedIds(assignment: Assignment, groupTools: readonly Tool[]): string[] {
  if (groupTools.length === 1) {
    return assignedIds(assignment, groupTools[0])
  }
  const set = new Set<string>()
  for (const tool of groupTools) {
    for (const id of assignedIds(assignment, tool)) {
      if (id.startsWith('subagent/')) {
        if (tool === 'codex') set.add(id)
      } else {
        set.add(id)
      }
    }
  }
  return [...set]
}

export function ToolSelect({
  value,
  change,
  label = '分配工具',
  available = tools,
  count,
  dirty,
  disabled,
}: {
  value: Tool
  change: (tool: Tool) => void
  label?: string
  available?: Tool[]
  count?: (tool: Tool) => number | string
  dirty?: (tool: Tool) => boolean
  disabled?: boolean
}) {
  const tr = useT()
  return (
    <Select label={tr(label)} value={value} onChange={(next) => change(next as Tool)} disabled={disabled}>
      {available.map((tool) => (
        <option key={tool} value={tool}>
          {toolNames[tool]}
          {count ? ' · ' + count(tool) : ''}
          {dirty?.(tool) ? ' *' : ''}
        </option>
      ))}
    </Select>
  )
}

/**
 * Flat 1-click tool bar showing ALL available tools directly without any `<select>` dropdown or radio input.
 * Keeps `value={tool}` on each `<button>` for deterministic tool identification and SSR test assertions.
 */
export function FlatToolBar({
  value,
  change,
  available = tools,
  countOf,
  dirtyTools,
  disabled = false,
  ariaLabel = '分配工具',
  hiddenCount = 0,
  onReorderTools,
  onOpenOrderModal,
}: {
  value: Tool
  change: (tool: Tool) => void
  available?: Tool[]
  countOf: (tool: Tool) => number
  dirtyTools?: ReadonlySet<Tool>
  disabled?: boolean
  ariaLabel?: string
  hiddenCount?: number
  onReorderTools?: (next: Tool[]) => void
  onOpenOrderModal?: () => void
}) {
  const tr = useT()
  const [dragIdx, setDragIdx] = useState<number | null>(null)
  const [overIdx, setOverIdx] = useState<number | null>(null)
  const canDrag = Boolean(onReorderTools) && !disabled && available.length > 1

  return (
    <div className="wb-flat-tool-bar" role="group" aria-label={tr(ariaLabel)}>
      {available.map((tool, idx) => {
        const count = countOf(tool)
        const isDirty = dirtyTools?.has(tool) ?? false
        const active = value === tool
        const hasItems = count > 0 || isDirty
        return (
          <button
            key={tool}
            type="button"
            value={tool}
            draggable={canDrag}
            onDragStart={canDrag ? () => setDragIdx(idx) : undefined}
            onDragOver={
              canDrag
                ? (e) => {
                    e.preventDefault()
                    if (overIdx !== idx) setOverIdx(idx)
                  }
                : undefined
            }
            onDragEnd={
              canDrag
                ? () => {
                    setDragIdx(null)
                    setOverIdx(null)
                  }
                : undefined
            }
            onDrop={
              canDrag
                ? (e) => {
                    e.preventDefault()
                    if (dragIdx !== null && dragIdx !== idx) {
                      onReorderTools?.(moveArrayItem(available, dragIdx, idx))
                    }
                    setDragIdx(null)
                    setOverIdx(null)
                  }
                : undefined
            }
            className={
              'wb-tool-chip' +
              (hasItems ? ' has-items' : ' is-empty') +
              (isDirty ? ' is-dirty' : '') +
              (dragIdx === idx ? ' is-dragging' : '') +
              (overIdx === idx && dragIdx !== idx ? ' is-drag-over' : '')
            }
            data-dirty={isDirty || undefined}
            aria-pressed={active}
            disabled={disabled}
            onClick={() => change(tool)}
            title={
              toolNames[tool] +
              ' · ' +
              tr('已选 {count} 项', { count }) +
              (isDirty ? ' · ' + tr('有未保存修改') : '') +
              (canDrag ? ' · ' + tr('可直接拖拽排序') : '')
            }
          >
            {isDirty && <i className="wb-dirty-dot" aria-hidden="true" />}
            <span className="wb-tool-chip-name">{toolNames[tool]}</span>
            {count > 0 && <span className="wb-tool-chip-count">{count}</span>}
          </button>
        )
      })}
      {onOpenOrderModal && (
        <button
          type="button"
          className="wb-tool-chip wb-tool-sort-trigger"
          disabled={disabled}
          onClick={onOpenOrderModal}
          title={tr('管理全局工具排序与显示/隐藏（全站同步生效）')}
          aria-label={tr('全局工具排序与显示')}
        >
          <ArrowUpDown size={12.5} />
          <span>
            {hiddenCount > 0
              ? tr('工具管理 (已藏 {count})', { count: hiddenCount })
              : tr('工具排序 / 隐藏')}
          </span>
        </button>
      )}
    </div>
  )
}

/**
 * Flat 1-click project directory group tabs for Single-Project Management (e.g. `.agents/skills · 通用 (11 款)`).
 */
export function ProjectDirBar({
  groups,
  activeKey,
  change,
  countOf,
  isDirtyGroup,
  disabled = false,
}: {
  groups: ProjectDirGroup[]
  activeKey: string
  change: (group: ProjectDirGroup) => void
  countOf: (group: ProjectDirGroup) => number
  isDirtyGroup?: (group: ProjectDirGroup) => boolean
  disabled?: boolean
}) {
  const tr = useT()
  return (
    <div className="wb-flat-tool-bar wb-dir-group-bar" role="group" aria-label={tr('项目生效目录')}>
      {groups.map((group) => {
        const count = countOf(group)
        const isDirty = isDirtyGroup?.(group) ?? false
        const active = group.key === activeKey
        const hasItems = count > 0 || isDirty
        const tooltip = group.dir
          ? group.isShared
            ? tr('通用目录 {dir}：同时支持 {tools}', { dir: group.dir, tools: group.fullToolsList }) +
              (group.tools.includes('codex') ? ' (Subagent → .codex/agents)' : '') +
              ` · ${tr('已选 {count} 项', { count })}`
            : `${group.dir}：${group.fullToolsList} · ${tr('已选 {count} 项', { count })}`
          : tr('{tools}：尚未配置项目相对目录', { tools: group.fullToolsList }) +
            ` · ${tr('已选 {count} 项', { count })}`

        return (
          <button
            key={group.key}
            type="button"
            value={group.primary}
            className={
              'wb-tool-chip wb-dir-chip' +
              (hasItems ? ' has-items' : ' is-empty') +
              (isDirty ? ' is-dirty' : '')
            }
            data-dirty={isDirty || undefined}
            aria-pressed={active}
            disabled={disabled}
            onClick={() => change(group)}
            title={tooltip}
          >
            {isDirty && <i className="wb-dirty-dot" aria-hidden="true" />}
            {group.dir ? (
              <>
                <code className="wb-dir-chip-code">{group.dir}</code>
                <span className="wb-dir-chip-sep" aria-hidden="true">
                  ·
                </span>
                <span className="wb-tool-chip-name">
                  {group.isShared
                    ? tr('通用 ({count} 款)', { count: group.tools.length })
                    : toolNames[group.primary]}
                </span>
              </>
            ) : (
              <span className="wb-tool-chip-name">
                {toolNames[group.primary]} · {tr('待配置')}
              </span>
            )}
            {count > 0 && <span className="wb-tool-chip-count">{count}</span>}
          </button>
        )
      })}
    </div>
  )
}

export const ActiveToolStrip = FlatToolBar
