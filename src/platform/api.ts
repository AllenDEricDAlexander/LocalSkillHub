import { invoke } from '@tauri-apps/api/core'

export type Provider = 'github' | 'skillhub'
export const providerLabels: Record<Provider, string> = { github: 'GitHub', skillhub: 'SkillHub' }
export interface Upstream {
  provider: Provider
  repo: string
  channel: string
  path: string
  revision: string
  ref: string
  digest: string
  modified: boolean
}
export type Kind = 'skill' | 'subagent'
export const toolNames = {
  codex: 'Codex',
  claude: 'Claude Code',
  gemini: 'Gemini CLI',
  grok: 'Grok',
  opencode: 'OpenCode',
  openclaw: 'OpenClaw',
  hermes: 'Hermes',
  pi: 'Pi',
  minimax: 'MiniMax Code',
  kimi: 'Kimi Code',
  deepseek: 'DeepSeek Harness',
  agy: 'Antigravity',
  omp: 'omp',
  copilot: 'Copilot CLI',
  workbuddy: 'WorkBuddy',
} as const
export type Tool = keyof typeof toolNames
export const tools = Object.keys(toolNames) as Tool[]
export const usageTools = ['codex', 'claude'] as const
export type UsageTool = (typeof usageTools)[number]
export type Assignment = Partial<Record<Tool, string[]>>
export type Project = {
  id: string
  name: string
  path: string | null
  assignments: Assignment
  direct_assignments?: Assignment
  group_assignments?: Assignment
}
export type Asset = {
  id: string
  kind: Kind
  slug: string
  name: string
  category: string
  origin: string
  origin_tags: string[]
  imported_scope?: string
  summary: string
  group?: string
  managed_source?: Upstream | null
  upstream?: Upstream | null
  tags: string[]
  description: string
  updated_at: string
  files: number
  source: string
}
export type Detail = Asset & { content: string; tree: string[] }
export type Candidate = Pick<Asset, 'kind' | 'name' | 'description'> & { path: string; error: string }
export const actionLabels = {
  create: '创建链接',
  remove: '移除链接',
  keep: '已链接',
  conflict: '冲突',
  unbound: '待绑定',
  inherited: '继承全局',
  relink: '重建链接',
  adopt: '接管原件',
}
export type LinkRow = {
  key: string
  action: keyof typeof actionLabels
  asset_id: string
  name: string
  target_id: string
  target_name: string
  tool: Tool
  tools?: Tool[]
  source: string
  destination: string
  reason: string
}
export type DeviceProfile = {
  id: string
  name: string
  mac: string
  macs: string[]
  platform: string
  projects: Record<string, string>
  tools?: Partial<Record<Tool, string>>
  project_dirs?: Partial<Record<Tool, string>>
  updated_at?: string
  is_current?: boolean
}
export interface Workspace {
  root: string
  platform: string
  current_device?: DeviceProfile
  devices?: DeviceProfile[]
  homes: Record<Tool, string>
  defaults: Record<Tool, string>
  project_dirs: Record<Tool, string>
  default_project_dirs: Record<Tool, string>
  targets: Project[]
  assets: Asset[]
  tags?: string[]
  issues: string[]
  plan: LinkRow[]
  revision: string
}
export type ActionResult = { applied: number; failed: number; errors: string[] }
export type HistoryRow = {
  id: number
  created_at: string
  action: string
  asset_id: string
  target_id: string
  tool: Tool
  tools?: Tool[]
  source?: string
  before_source?: string
  backup_path?: string
  destination: string
  status: 'success' | 'error'
  message: string
  can_rollback: boolean
}
export type HistoryFacets = {
  total: number
  actions: Record<string, number>
  targets: Record<string, number>
  tools: Record<string, number>
  statuses: Record<string, number>
}
export type HistoryPageResponse = {
  items: HistoryRow[]
  total: number
  page: number
  page_size: number
  facets: HistoryFacets
}
export type UsageDailyRow = {
  date: string
  asset_id: string
  tool: Tool
  target_id: string
  calls: number
  reads: number
  last_used: string
}
export type UsageReport = {
  daily: UsageDailyRow[]
  /** One deduplicated observation per row, covering both today and the trailing 24 hours. */
  recent: UsageDailyRow[]
  updated_at: string | null
  files: number
  skipped: number
  unmatched: number
  warnings: string[]
  hook_enabled?: boolean
  scan_logs?: boolean
  hook_events?: number
  bound_tools?: Tool[]
}
export type HookToolState = 'bound' | 'outdated' | 'unbound' | 'conflict' | 'manual'
export type HookToolStatus = {
  tool: Tool
  name: string
  auto_supported: boolean
  state: HookToolState
  message: string
  config_path: string
  format: string
  events: string[]
  note: string
  preview: string
  manual_command: string
}
export type HooksStatus = {
  enabled: boolean
  scan_logs: boolean
  updated_at: string | null
  exe_path: string
  root: string
  events_file: string
  backups_dir: string
  event_count: number
  event_bytes: number
  auto_total: number
  bound_count: number
  outdated_count: number
  tools: HookToolStatus[]
}
export type GitInfo = {
  branch: string
  remote: string
  upstream: string
  head: string
  ahead: number
  behind: number
  changes: { path: string; status: string }[]
  other_changes: number
  can_push: boolean
  can_pull: boolean
  message: string
}
export const kindNames = { skill: 'Skill', subagent: 'Subagent' }
export function assignedIds(assignment: Assignment, tool: Tool) {
  return assignment[tool] ?? []
}

export function normalizeAssignment(assignment: Assignment): Record<Tool, string[]> {
  return Object.fromEntries(tools.map((tool) => [tool, assignedIds(assignment, tool)])) as Record<
    Tool,
    string[]
  >
}

export function supportsKind(tool: Tool, kind: Kind) {
  return kind === 'skill' || tool === 'codex'
}

export function linkTools(row: { tool: Tool; tools?: Tool[] }) {
  return row.tools?.length ? row.tools : [row.tool]
}

export function linkedToolNames(row: { tool: Tool; tools?: Tool[] }) {
  return linkTools(row)
    .map((tool) => toolNames[tool])
    .join('、')
}
export function actionable(row: LinkRow) {
  return ['create', 'remove', 'adopt', 'relink'].includes(row.action)
}
export function time(iso: string) {
  return new Date(iso).toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}
export function errorText(err: unknown) {
  if (typeof err === 'string' && err.trim()) return err
  if (err instanceof Error && err.message) return err.message
  return '操作失败，请重试'
}

type HubOperation =
  | 'workspace'
  | 'scan'
  | 'import_asset'
  | 'asset_detail'
  | 'asset_save'
  | 'asset_create_batch'
  | 'asset_labels'
  | 'asset_remove'
  | 'project_create'
  | 'project_edit'
  | 'project_remove'
  | 'assign'
  | 'settings'
  | 'apply'
  | 'history'
  | 'usage'
  | 'hooks_status'
  | 'hooks_bind'
  | 'hooks_unbind'
  | 'hooks_unbind_all'
  | 'hooks_settings'
  | 'hooks_clear_events'
  | 'rollback'
  | 'git_status'
  | 'git_fetch'
  | 'git_pull'
  | 'git_publish'
  | 'resource_group'
  | 'upstream_batch'
  | 'upstream_check'
  | 'upstream_preview'
  | 'upstream_apply'
  | 'upstream_bind'
  | 'upstream_discard'
  | 'tag_create'
  | 'tag_rename'
  | 'tag_delete'
  | 'tag_set_assets'
  | 'device_save'
  | 'device_remove'
  | 'device_scan_projects'

export function hub<T>(operation: HubOperation, data: Record<string, unknown> = {}): Promise<T> {
  return invoke<T>('hub', { operation, data })
}

export function pickPath(kind: 'folder' | 'toml') {
  return invoke<string | null>('pick_path', { kind })
}

export function showFolder(path: string) {
  return invoke<void>('show_folder', { path })
}

export function openSource(url: string) {
  return invoke<void>('open_source', { url })
}

export function copyText(text: string) {
  return invoke<void>('copy_text', { text })
}

export async function selectWorkspace() {
  const root = await invoke<string | null>('choose_workspace')
  if (root === null) return
  sessionStorage.removeItem('lsh-search')
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      for (const key of Object.keys(window.localStorage)) {
        if (key.startsWith('lsh-collapsed:')) window.localStorage.removeItem(key)
      }
    }
  } catch {
    // Ignore storage access errors
  }
  // The worker now serves a different repository. Discard all former selections,
  // in-flight React state and workspace-specific filters before rendering it.
  window.history.replaceState(null, '', '#/library')
  window.location.reload()
}
