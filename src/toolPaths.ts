import { tools, type Kind, type Tool } from './api'

export type ToolPaths = Record<Tool, string>

export function allToolPaths(paths: Partial<ToolPaths> = {}): ToolPaths {
  return Object.fromEntries(tools.map((tool) => [tool, paths[tool] ?? ''])) as ToolPaths
}

export function effectivePath(path: string, fallback: string) {
  return path.trim() || fallback
}

export function globalResourcePath(root: string, kind: Kind, platform: string) {
  if (!root) return ''
  const sep = platform === 'Windows' ? '\\' : '/'
  return root.replace(/[/\\]+$/, '') + sep + (kind === 'skill' ? 'skills' : 'agents')
}

export function sharedDirectory(paths: ToolPaths, tool: Tool, platform: string) {
  const normalize = (path: string) => {
    const value = path.trim().replace(/[/\\]+$/, '')
    return platform === 'Windows' ? value.replace(/\\/g, '/').toLowerCase() : value
  }
  const path = normalize(paths[tool])
  return path ? tools.filter((other) => other !== tool && normalize(paths[other]) === path) : []
}
