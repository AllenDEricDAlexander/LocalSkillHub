import { toolNames, tools, type Tool } from './api'
import { Select } from './ui'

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
  return (
    <Select label={label} value={value} onChange={(next) => change(next as Tool)} disabled={disabled}>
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

export function ActiveToolStrip({
  value,
  change,
  available = tools,
  countOf,
  dirtyTools,
  disabled = false,
  selectLabel = '切换分配工具',
}: {
  value: Tool
  change: (tool: Tool) => void
  available?: Tool[]
  countOf: (tool: Tool) => number
  dirtyTools?: ReadonlySet<Tool>
  disabled?: boolean
  selectLabel?: string
}) {
  const quickTools = available.filter(
    (tool) => tool === value || countOf(tool) > 0 || dirtyTools?.has(tool),
  )

  return (
    <div className="wb-tool-switcher">
      {quickTools.length > 0 && (
        <div className="wb-tool-chips" role="group" aria-label="已启用工具快捷切换">
          {quickTools.map((tool) => {
            const count = countOf(tool)
            const isDirty = dirtyTools?.has(tool) ?? false
            const active = value === tool
            return (
              <button
                key={tool}
                type="button"
                className={'wb-tool-chip' + (isDirty ? ' is-dirty' : '')}
                aria-pressed={active}
                disabled={disabled}
                onClick={() => change(tool)}
                title={
                  toolNames[tool] +
                  `（已选 ${count} 项` +
                  (isDirty ? '，有未保存修改' : '') +
                  '）'
                }
              >
                {isDirty && <i className="wb-dirty-dot" aria-hidden="true" />}
                <span className="wb-tool-chip-name">{toolNames[tool]}</span>
                <span className="wb-tool-chip-count">{count}</span>
              </button>
            )
          })}
        </div>
      )}
      <div className="wb-tool-select-wrap">
        <ToolSelect
          value={value}
          change={change}
          available={available}
          label={selectLabel}
          disabled={disabled}
          count={(tool) => `已选 ${countOf(tool)}`}
          dirty={(tool) => dirtyTools?.has(tool) ?? false}
        />
      </div>
    </div>
  )
}
