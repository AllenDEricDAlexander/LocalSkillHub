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
export type Tool = 'codex' | 'claude'
export type Assignment = Record<Tool, string[]>
export type Project = { id: string; name: string; path: string | null; assignments: Assignment }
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
  source: string
  destination: string
  reason: string
}
export interface Workspace {
  root: string
  platform: string
  homes: Record<Tool, string>
  defaults: Record<Tool, string>
  targets: Project[]
  assets: Asset[]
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
  destination: string
  status: 'success' | 'error'
  message: string
  can_rollback: boolean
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
  updated_at: string | null
  files: number
  skipped: number
  unmatched: number
  warnings: string[]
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
export const tools: Tool[] = ['codex', 'claude']
export const toolNames: Record<Tool, string> = { codex: 'Codex', claude: 'Claude Code' }
export const kindNames = { skill: 'Skill', subagent: 'Subagent' }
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
  | 'rollback'
  | 'git_status'
  | 'git_fetch'
  | 'git_pull'
  | 'git_publish'
  | 'upstream_check'
  | 'upstream_preview'
  | 'upstream_apply'
  | 'upstream_bind'
  | 'upstream_discard'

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
  // The worker now serves a different repository. Discard all former selections,
  // in-flight React state and workspace-specific filters before rendering it.
  window.history.replaceState(null, '', '#/library')
  window.location.reload()
}
