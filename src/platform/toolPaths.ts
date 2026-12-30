import { tools, type Kind, type Tool } from './api'

export type ToolPaths = Record<Tool, string>

export function allToolPaths(paths: Partial<ToolPaths> = {}): ToolPaths {
  return Object.fromEntries(tools.map((tool) => [tool, paths[tool] ?? ''])) as ToolPaths
}

export function effectivePath(path: string, fallback: string) {
  return path.trim() || fallback
}

export function projectAgentPath(tool: Tool): string {
  switch (tool) {
    case 'codex':
      return '.codex/agents'
    case 'claude':
      return '.claude/agents'
    case 'agy':
      return '.agents/plugins/localskillhub-agents/agents'
    case 'gemini':
      return '.gemini/agents'
    case 'opencode':
      return '.opencode/agents'
    case 'copilot':
      return '.github/agents'
    case 'workbuddy':
      return '.codebuddy/agents'
    case 'kimi':
      return '.kimi/agents'
    case 'grok':
      return '.grok/agents'
    case 'openclaw':
      return '.openclaw/agents'
    case 'hermes':
      return '.hermes/agents'
    case 'pi':
      return '.pi/agents'
    case 'omp':
      return '.omp/agents'
    case 'minimax':
      return '.minimax/agents'
    case 'deepseek':
      return '.dsh/agents'
  }
}

export function globalResourcePath(root: string, kind: Kind, platform: string, tool?: Tool) {
  if (!root) return ''
  const sep = platform === 'Windows' ? '\\' : '/'
  const rel =
    kind === 'skill'
      ? 'skills'
      : tool === 'agy'
        ? ['plugins', 'localskillhub-agents', 'agents'].join(sep)
        : 'agents'
  return root.replace(/[/\\]+$/, '') + sep + rel
}

export function sharedDirectory(paths: ToolPaths, tool: Tool, platform: string) {
  const normalize = (path: string) => {
    const value = path.trim().replace(/[/\\]+$/, '')
    return platform === 'Windows' ? value.replace(/\\/g, '/').toLowerCase() : value
  }
  const path = normalize(paths[tool])
  return path ? tools.filter((other) => other !== tool && normalize(paths[other]) === path) : []
}
