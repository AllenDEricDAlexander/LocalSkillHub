import { assignedIds, tools, type Assignment, type Tool } from './api'

export function updateAssignment(value: Assignment, tool: Tool, ids: string[], selected: boolean): Assignment {
  const previous = assignedIds(value, tool)
  return {
    ...value,
    [tool]: selected ? [...new Set([...previous, ...ids])] : previous.filter((id) => !ids.includes(id)),
  }
}

export function sameAssignment(a: Assignment, b: Assignment) {
  return changedTools(a, b).length === 0
}

export function changedTools(a: Assignment, b: Assignment) {
  return tools.filter((tool) => {
    const previous = assignedIds(a, tool)
    const next = assignedIds(b, tool)
    return previous.length !== next.length || previous.some((id) => !next.includes(id))
  })
}
