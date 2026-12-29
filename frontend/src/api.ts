export type Provider = 'github' | 'skillhub'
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
  return err instanceof Error ? err.message : '操作失败，请重试'
}

let session: string
export async function api<T>(path: string, method = 'GET', data?: unknown): Promise<T> {
  const headers: Record<string, string> = {}
  if (method !== 'GET') {
    if (!session) session = (await api<{ token: string }>('/session')).token
    headers['X-Hub-Token'] = session
    headers['Content-Type'] = 'application/json'
  }
  const response = await fetch('/api' + path, { method, headers, body: JSON.stringify(data) })
  if (response.status === 403) session = ''
  const result = await response.json().catch(() => null)
  if (!result) throw new Error('本机 API 未响应，请检查 FastAPI 是否正在运行。')
  if (!response.ok) {
    const detail = result.detail
    throw new Error(Array.isArray(detail) ? detail.map((x) => x.msg).join(' · ') : detail || '请求失败')
  }
  return result
}
