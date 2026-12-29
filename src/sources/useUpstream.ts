import { useEffect, useRef, useState } from 'react'
import { errorText, hub, type Workspace } from '../platform/api'
import { useHub } from '../app/state'
import {
  canPull,
  comparedItems,
  fingerprint,
  identifier,
  releaseQueue,
  upstreamGroups,
  type BatchResult,
  type Comparison,
  type Group,
  type Preview,
} from './upstream'

type Progress = {
  apply: boolean
  total: number
  done: number
  applied: number
  synced: number
  same: number
  blocked: number
  errors: string[]
  stopping: boolean
  finished: boolean
}

export function useUpstream() {
  const { data, refresh } = useHub()
  const [checks, setChecks] = useState<Record<string, Comparison>>({})
  const [progress, setProgress] = useState<Progress>()
  const [active, setActive] = useState<string[]>([])
  const running = useRef(false)
  const stop = useRef(false)
  useEffect(
    () => () => {
      stop.current = true
    },
    [],
  )
  function cancel() {
    stop.current = true
    setProgress((prev) => prev && { ...prev, stopping: true })
  }

  function recordPreview(p: Preview, data: Workspace, keys: string[] = []) {
    const g = upstreamGroups(data.assets).find((group) => group.id === identifier(p))
    if (!g) return
    const items = comparedItems(p.items, new Set(keys))
    setChecks((prev) => ({ ...prev, [g.id]: { items, revision: p.revision, fingerprint: fingerprint(g) } }))
  }

  async function run(groups: Group[], apply: boolean) {
    if (running.current || !groups.length) return
    running.current = true
    stop.current = false
    const report: Progress = {
      apply,
      total: groups.length,
      done: 0,
      applied: 0,
      synced: 0,
      same: 0,
      blocked: 0,
      errors: [],
      stopping: false,
      finished: false,
    }
    setProgress({ ...report, errors: [] })
    const queue = releaseQueue(groups)
    const full = new Map(upstreamGroups(data.assets).map((group) => [group.id, group]))
    const requested = new Set(groups.flatMap((group) => group.assets.map((asset) => asset.id)))
    const completed: Record<string, Comparison> = {}
    function observe(g: Group, info: Comparison) {
      info.fingerprint = fingerprint(full.get(g.id) ?? g)
      completed[g.id] = info
      setChecks((current) => ({ ...current, [g.id]: info }))
      report.done++
      if (info.error) report.errors.push(g.source.repo + ' · ' + info.error)
      else {
        report.blocked += info.items.filter(
          (row) => requested.has(row.asset_id) && (row.status === 'conflict' || row.status === 'missing'),
        ).length
      }
      setProgress({ ...report, errors: [...report.errors], stopping: stop.current })
    }

    async function worker() {
      while (!stop.current) {
        const batch = queue.shift()
        if (!batch) return
        const { repo, kind, provider, ref } = batch[0].source
        const ids = batch.map((g) => g.id)
        setActive((prev) => [...prev, ...ids])
        try {
          const response = await hub<BatchResult>('upstream_batch', {
            provider,
            repo,
            kind,
            ref,
            apply,
            channels: batch.map((g) => g.source.channel),
            asset_ids: batch.flatMap((g) => g.assets.map((a) => a.id)),
          })
          for (const g of batch) {
            const result = response.groups.find((item) => item.channel === g.source.channel)
            if (!result || result.error) {
              observe(g, {
                items: [],
                revision: '',
                error: result?.error || '未返回该组结果',
                fingerprint: fingerprint(g),
              })
              continue
            }
            report.applied += result.applied
            report.synced += result.synced
            const scoped = result.items.filter((a) => requested.has(a.asset_id))
            report.same += scoped.filter((a) => a.status === 'same' && (!apply || !a.sync_metadata)).length
            const keys = apply ? scoped.filter(canPull).map((a) => a.key) : []
            observe(g, {
              items: comparedItems(result.items, new Set(keys)),
              revision: response.revision,
              fingerprint: fingerprint(g),
            })
          }
        } catch (e) {
          for (const g of batch)
            observe(g, { items: [], revision: '', error: errorText(e), fingerprint: fingerprint(g) })
        } finally {
          setActive((prev) => prev.filter((id) => !ids.includes(id)))
        }
      }
    }
    try {
      await Promise.all(Array.from({ length: Math.min(3, queue.length) }, worker))
      if (apply) {
        const latest = await refresh()
        if (latest) {
          const verified: Record<string, Comparison> = {}
          for (const g of upstreamGroups(latest.assets)) {
            const result = completed[g.id]
            if (result) verified[g.id] = { ...result, fingerprint: fingerprint(g) }
          }
          setChecks((prev) => ({ ...prev, ...verified }))
        } else report.errors.push('工作区刷新未完成，请重新加载。')
      }
    } finally {
      running.current = false
      setProgress({ ...report, finished: true, stopping: stop.current })
    }
  }
  return {
    checks,
    active,
    progress,
    run,
    recordPreview,
    cancel,
    clear: () => setProgress(undefined),
    running: !!progress && !progress.finished,
  }
}
