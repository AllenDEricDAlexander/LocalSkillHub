import { invoke } from '@tauri-apps/api/core'
import { intlLocale, t } from '../i18n'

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
export type SubagentDialectPreview = {
  dialect: string
  label: string
  file_name: string
  content: string
}
export type SubagentRenderedPreviews = {
  source_format: 'toml' | 'markdown'
  read_only: boolean
  subagent_tools?: boolean
  formats: Record<string, SubagentDialectPreview>
}
export type Detail = Asset & {
  content: string
  tree: string[]
  rendered_formats?: SubagentRenderedPreviews
}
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
export type GlobalOrder = {
  tools: Tool[]
  hidden_tools?: Tool[]
  groups: string[]
  assets: string[]
  mcp: string[]
  plugins: string[]
  customized: boolean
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
  order?: GlobalOrder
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

export type ScopedTargetOption = {
  id: string
  name: string
  path: string | null
  bound: boolean
}

export type PromptToolState =
  | 'synced'
  | 'outdated'
  | 'hub_only'
  | 'disk_only'
  | 'unbound'
  | 'empty'
  | 'conflict'

export type PromptToolItem = {
  tool: Tool
  name: string
  file_name: string
  hub_path: string
  target_path: string
  shared_with: Tool[]
  state: PromptToolState
  is_linked: boolean
  hub_exists: boolean
  disk_exists: boolean
  hub_content: string
  disk_content: string
  hub_updated_at: string | null
  disk_updated_at: string | null
  note: string
}

export type PromptsStatus = {
  target_id: string
  target_name: string
  target_path: string | null
  bound: boolean
  targets: ScopedTargetOption[]
  managed_count: number
  synced_count: number
  outdated_count: number
  disk_only_count: number
  tools: PromptToolItem[]
  imported?: number
  synced?: number
}

export type McpTransport = 'stdio' | 'http' | 'sse'

export type McpServerView = {
  slug: string
  name: string
  description: string
  transport: McpTransport
  command: string
  args: string[]
  cwd: string | null
  url: string
  env: Record<string, string>
  headers: Record<string, string>
  secret_env: string[]
  secret_headers: string[]
  tags: string[]
  updated_at: string
  secret_env_status: Record<string, boolean>
  secret_header_status: Record<string, boolean>
  missing_secrets: string[]
}

export type McpToolRow = {
  tool: Tool
  name: string
  config_path: string
  assigned: string[]
  unmanaged_count: number
  state: 'synced' | 'pending' | 'missing_secret' | 'unbound' | 'idle' | 'error'
  error: string | null
}

export type McpStatus = {
  target_id: string
  target_name: string
  target_path: string | null
  bound: boolean
  targets: ScopedTargetOption[]
  servers: McpServerView[]
  assignments: Record<Tool, string[]>
  pending_tools: number
  tools: McpToolRow[]
  synced_tools?: number
  sync_errors?: string[]
  imported?: string[]
}

export type McpDiscoveredItem = {
  source_tool: Tool
  source_tool_name: string
  config_path: string
  name: string
  suggested_slug: string
  transport: McpTransport
  command: string
  args: string[]
  cwd: string | null
  url: string
  env_keys: string[]
  header_keys: string[]
  secret_keys: string[]
  already_managed: boolean
}

export type PluginFormat =
  | 'agy'
  | 'claude'
  | 'codex'
  | 'gemini'
  | 'opencode'
  | 'openclaw'
  | 'hermes'
  | 'pi'
  | 'generic'

export type PluginItem = {
  slug: string
  name: string
  description: string
  payload_kind: 'dir' | 'file'
  format: PluginFormat
  tags: string[]
  source_tool: Tool | null
  files: number
  tree: string[]
  source: string
  updated_at: string
}

export type PluginToolRow = {
  tool: Tool
  name: string
  plugin_dir: string
  assigned: string[]
  state: 'synced' | 'pending' | 'adopt' | 'unbound' | 'idle'
}

export type PluginPlanRow = {
  tool: Tool
  tool_name: string
  slug: string
  name: string
  destination: string
  action: 'create' | 'keep' | 'relink' | 'adopt' | 'remove' | 'unbound'
  reason: string
}

export type PluginsStatus = {
  target_id: string
  target_name: string
  target_path: string | null
  bound: boolean
  targets: ScopedTargetOption[]
  plugins: PluginItem[]
  assignments: Record<Tool, string[]>
  pending_count: number
  tools: PluginToolRow[]
  plan: PluginPlanRow[]
  applied?: number
  sync_errors?: string[]
}

export type PluginCandidate = {
  source_tool: Tool | null
  source_tool_name: string
  path: string
  name: string
  suggested_slug: string
  payload_kind: 'dir' | 'file'
  format: PluginFormat
  description: string
  files: number
  already_managed: boolean
}

export type BundleCounts = {
  skills: number
  subagents: number
  mcp_servers: number
  plugins: number
  prompts: number
  projects: number
}

export type BundleManifest = {
  format: string
  version: number
  exported_at: string
  platform: string
  includes_secrets: boolean
  includes_devices: boolean
  counts: BundleCounts
}

export type BundleExportResult = {
  path: string
  bytes: number
  files: number
  manifest: BundleManifest
}

export type BundlePreviewResult = {
  path: string
  files: number
  bytes: number
  manifest: BundleManifest
  conflicts: string[]
}

export type BundleImportResult = {
  mode: 'merge' | 'replace'
  imported: number
  skipped: string[]
  backup_dir: string
  manifest: BundleManifest
}
export const kindNames = { skill: 'Skill', subagent: 'Subagent' }
export function assignedIds(assignment: Assignment, tool: Tool) {
  return assignment[tool] ?? []
}

export function orderedTools(order?: GlobalOrder | null): Tool[] {
  if (!order?.tools?.length) return [...tools]
  const seen = new Set<Tool>()
  const out: Tool[] = []
  for (const t of order.tools) {
    if (Object.hasOwn(toolNames, t) && !seen.has(t)) {
      seen.add(t)
      out.push(t)
    }
  }
  for (const t of tools) {
    if (!seen.has(t)) {
      seen.add(t)
      out.push(t)
    }
  }
  return out
}

export function hiddenToolsSet(order?: GlobalOrder | null): Set<Tool> {
  const out = new Set<Tool>()
  for (const t of order?.hidden_tools ?? []) {
    if (Object.hasOwn(toolNames, t)) out.add(t)
  }
  if (out.size >= tools.length) {
    const first = orderedTools(order)[0]
    if (first) out.delete(first)
  }
  return out
}

export function visibleTools(order?: GlobalOrder | null): Tool[] {
  const all = orderedTools(order)
  const hidden = hiddenToolsSet(order)
  if (!hidden.size) return all
  const visible = all.filter((t) => !hidden.has(t))
  return visible.length ? visible : [all[0]]
}

export function moveArrayItem<T>(list: readonly T[], fromIndex: number, toIndex: number): T[] {
  if (
    fromIndex < 0 ||
    fromIndex >= list.length ||
    toIndex < 0 ||
    toIndex >= list.length ||
    fromIndex === toIndex
  ) {
    return [...list]
  }
  const next = [...list]
  const [moved] = next.splice(fromIndex, 1)
  next.splice(toIndex, 0, moved)
  return next
}

export function normalizeAssignment(assignment: Assignment): Record<Tool, string[]> {
  return Object.fromEntries(tools.map((tool) => [tool, assignedIds(assignment, tool)])) as Record<
    Tool,
    string[]
  >
}

export function supportsKind(_tool: Tool, _kind: Kind) {
  return true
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
  return new Date(iso).toLocaleString(intlLocale(), {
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
  return t('操作失败，请重试')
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
  | 'prompts_status'
  | 'prompt_save'
  | 'prompt_import'
  | 'prompt_sync'
  | 'prompt_remove'
  | 'mcp_status'
  | 'mcp_scan'
  | 'mcp_import'
  | 'mcp_save'
  | 'mcp_remove'
  | 'mcp_assign'
  | 'mcp_sync'
  | 'order_status'
  | 'order_save'
  | 'plugins_status'
  | 'plugin_scan'
  | 'plugin_import'
  | 'plugin_create'
  | 'plugin_remove'
  | 'plugin_assign'
  | 'plugin_sync'
  | 'bundle_export'
  | 'bundle_preview'
  | 'bundle_import'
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

export function pickPath(kind: 'folder' | 'toml' | 'plugin_file' | 'zip' | 'save_zip') {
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

function resetWorkspaceClientState() {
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
  window.history.replaceState(null, '', '#/library')
  window.location.reload()
}

export async function selectWorkspace() {
  const root = await invoke<string | null>('choose_workspace')
  if (root === null) return
  resetWorkspaceClientState()
}

export async function createLocalWorkspace() {
  const root = await invoke<string | null>('create_local_workspace')
  if (root === null) return
  resetWorkspaceClientState()
}

export async function restoreWorkspaceFromBundle() {
  const root = await invoke<string | null>('restore_workspace_bundle')
  if (root === null) return
  resetWorkspaceClientState()
}
