import { toolNames, tools, type Tool } from './api'
import { Select } from './ui'

export function ToolSelect({
  value,
  change,
  label = '分配工具',
  available = tools,
  count,
  disabled,
}: {
  value: Tool
  change: (tool: Tool) => void
  label?: string
  available?: Tool[]
  count?: (tool: Tool) => number | string
  disabled?: boolean
}) {
  return (
    <Select label={label} value={value} onChange={(next) => change(next as Tool)} disabled={disabled}>
      {available.map((tool) => (
        <option key={tool} value={tool}>
          {toolNames[tool]}{count ? ' · ' + count(tool) : ''}
        </option>
      ))}
    </Select>
  )
}
