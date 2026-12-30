import type { Asset, Kind, Upstream } from '../platform/api'
import { repoKey } from '../library/catalog'
import { t } from '../i18n'

export type Coordinate = Pick<Upstream, 'provider' | 'repo' | 'channel' | 'ref'> & { kind: Kind }
export type Group = { id: string; source: Coordinate; assets: Asset[]; revisions: string[] }
export type Candidate = {
  key: string
  name: string
  path: string
  asset_id: string
  status: 'new' | 'update' | 'same' | 'missing' | 'conflict'
  sync_metadata: boolean
  reason: string
  added: number
  removed: number
  changed: number
}
export type Preview = Coordinate & { token: string; revision: string; items: Candidate[] }
export type GroupResult = {
  channel: string
  items: Candidate[]
  applied: number
  synced: number
  error?: string
}
export type BatchResult = { revision: string; groups: GroupResult[] }
export type Comparison = { revision: string; items: Candidate[]; error?: string; fingerprint: string }
export const identifier = (s: Coordinate) => JSON.stringify([s.kind, repoKey(s), s.channel, s.ref])
export const fingerprint = (g: Group) =>
  JSON.stringify(g.assets.map((a) => [a.id, a.updated_at, a.source, a.upstream?.revision]))
export const canPull = (a: Candidate) =>
  a.status === 'new' || a.status === 'update' || (a.status === 'same' && a.sync_metadata)

// A repository revision is shared by many files. Only a content comparison
// for this exact group can determine which installed resources are different.
export function comparedItems(items: Candidate[], appliedKeys: Set<string>) {
  return items
    .filter((a) => a.status !== 'new' || appliedKeys.has(a.key))
    .map((a) =>
      appliedKeys.has(a.key) && canPull(a)
        ? {
            ...a,
            status: 'same' as const,
            sync_metadata: false,
            reason: t('文件内容与上游一致'),
            added: 0,
            removed: 0,
            changed: 0,
          }
        : a,
    )
}

export function statusText(info?: Comparison) {
  if (!info) return t('未检查')
  if (info.error) return t('检查失败')
  const differences = info.items.filter((a) => a.status === 'update').length
  const blocked = info.items.filter((a) => a.status === 'missing' || a.status === 'conflict').length
  const parts = []
  if (differences) parts.push(t('{count} 项可更新', { count: differences }))
  if (blocked) parts.push(t('{count} 项需处理', { count: blocked }))
  return parts.join(' · ') || t('内容一致')
}

export function upstreamGroups(assets: Asset[]) {
  const list = new Map<string, Group>()
  for (const a of assets) {
    if (!a.upstream) continue
    const { provider, repo, channel, ref, revision } = a.upstream
    const source = { provider, repo, channel, ref, kind: a.kind }
    const id = identifier(source)
    const group: Group = list.get(id) ?? { id, source, assets: [], revisions: [] }
    group.assets.push(a)
    if (!group.revisions.includes(revision)) group.revisions.push(revision)
    list.set(id, group)
  }
  return Array.from(list.values()).sort(
    (a, b) => b.assets.length - a.assets.length || a.source.repo.localeCompare(b.source.repo),
  )
}

export function releaseQueue(groups: Group[]) {
  const batches = new Map<string, Group[]>()
  for (const g of groups) {
    const key = JSON.stringify([g.source.kind, repoKey(g.source), g.source.ref])
    const members = batches.get(key) || []
    members.push(g)
    batches.set(key, members)
  }
  return [...batches.values()]
}
