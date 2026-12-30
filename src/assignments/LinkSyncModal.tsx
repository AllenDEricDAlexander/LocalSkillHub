import { useEffect, useMemo, useState } from 'react'
import { AlertTriangle, ChevronDown, Link2, LoaderCircle, RefreshCw } from 'lucide-react'
import { actionable, actionLabels, hub, linkedToolNames, linkTools, toolNames, tools, type ActionResult, type LinkRow, type Tool } from '../platform/api'
import { useHub } from '../app/state'
import { Alert, CopyPath, Empty, Modal, Select, useTask } from '../components/ui'
import { useT } from '../i18n'

export function scopedPlanRows(plan: LinkRow[], scopeMode: 'global' | 'projects' | string) {
  if (scopeMode === 'global') return plan.filter((row) => row.target_id === 'global')
  if (scopeMode === 'projects') return plan.filter((row) => row.target_id !== 'global')
  return plan.filter((row) => row.target_id === scopeMode)
}

export function linkDotTone(action: LinkRow['action']): 'green' | 'blue' | 'gold' | 'red' {
  if (action === 'keep' || action === 'inherited') return 'green'
  if (action === 'create' || action === 'relink') return 'blue'
  if (action === 'adopt' || action === 'unbound') return 'gold'
  return 'red'
}

export function LinkSyncModal({
  scopeMode,
  title,
  initialResult,
  close,
}: {
  scopeMode: 'global' | 'projects' | string
  title: string
  initialResult?: ActionResult
  close: () => void
}) {
  const t = useT()
  const { data, refresh } = useHub()
  const { busy, error, run } = useTask()
  const allRows = useMemo(() => scopedPlanRows(data.plan, scopeMode), [data.plan, scopeMode])
  const [targetFilter, setTargetFilter] = useState('')
  const [toolFilter, setToolFilter] = useState('')
  const [statusFilter, setStatusFilter] = useState('')
  const [expanded, setExpanded] = useState<string>()
  const [result, setResult] = useState<ActionResult | undefined>(initialResult)
  const [selected, setSelected] = useState<string[]>(() =>
    allRows.filter(actionable).map((row) => row.key),
  )

  useEffect(() => {
    const validKeys = new Set(allRows.filter(actionable).map((row) => row.key))
    setSelected((prev) => {
      const kept = prev.filter((k) => validKeys.has(k))
      return kept.length ? kept : [...validKeys]
    })
  }, [data.revision, scopeMode])

  const targetOptions = useMemo(() => {
    const map = new Map<string, { name: string; count: number }>()
    for (const row of allRows) {
      const cur = map.get(row.target_id) ?? { name: row.target_name || row.target_id, count: 0 }
      cur.count += 1
      map.set(row.target_id, cur)
    }
    return [...map.entries()]
  }, [allRows])

  const activeTools = useMemo(() => {
    return tools
      .map((tool) => ({
        tool,
        name: toolNames[tool],
        count: allRows.filter((r) => linkTools(r).includes(tool)).length,
      }))
      .filter((item) => item.count > 0)
  }, [allRows])

  const statusOptions = useMemo(() => {
    const counts = new Map<string, number>()
    for (const row of allRows) counts.set(row.action, (counts.get(row.action) || 0) + 1)
    return [...counts.entries()]
  }, [allRows])

  const visible = allRows.filter(
    (row) =>
      (!targetFilter || row.target_id === targetFilter) &&
      (!toolFilter || linkTools(row).includes(toolFilter as Tool)) &&
      (!statusFilter ||
        (statusFilter === '-actionable' ? actionable(row) : row.action === statusFilter)),
  )
  const eligible = visible.filter(actionable)
  const chosen = eligible.filter((row) => selected.includes(row.key))
  const adopting = chosen.some((row) => row.action === 'adopt')
  const removing = chosen.some((row) => row.action === 'remove')

  function handleClose() {
    if (busy) return
    close()
  }

  return (
    <Modal wide title={title} close={handleClose} locked={busy}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          if (!chosen.length || busy) return
          void run(async () => {
            const response = await hub<ActionResult>('apply', {
              revision: data.revision,
              keys: chosen.map((r) => r.key),
            })
            if (response.errors.length) {
              setResult(response)
              await refresh()
              return
            }
            await refresh(t('已同步 {count} 项本机链接', { count: response.applied }))
            close()
          })
        }}
      >
        <div className="modal-body link-sync-modal">
          {result && (
            <Alert>
              {t('已完成 {applied} 项，失败 {failed} 项：', {
                applied: result.applied,
                failed: result.failed,
              })}
              {'\n'}
              {result.errors.join('\n')}
            </Alert>
          )}
          {adopting && (
            <div className="link-sync-notice gold">
              <AlertTriangle size={15} />
              <span>
                {t('接管原件会先将目标路径现有文件备份至 .local/backups/，再创建指向资源库的软链接。')}
              </span>
            </div>
          )}
          {removing && (
            <div className="link-sync-notice">
              <span>{t('移除操作仅清理受管软链接，资源库内的原文件完整保留。')}</span>
            </div>
          )}

          {allRows.length > 0 && (
            <div className="link-sync-toolbar">
              {scopeMode === 'projects' && targetOptions.length > 1 && (
                <Select label={t('按项目筛选')} value={targetFilter} onChange={setTargetFilter}>
                  <option value="">{t('全部项目 ({count})', { count: allRows.length })}</option>
                  {targetOptions.map(([id, info]) => (
                    <option key={id} value={id}>
                      {info.name} ({info.count})
                    </option>
                  ))}
                </Select>
              )}
              {activeTools.length > 1 && (
                <Select label={t('按工具筛选')} value={toolFilter} onChange={setToolFilter}>
                  <option value="">{t('全部工具')}</option>
                  {activeTools.map((item) => (
                    <option key={item.tool} value={item.tool}>
                      {item.name} ({item.count})
                    </option>
                  ))}
                </Select>
              )}
              <Select label={t('按链接状态筛选')} value={statusFilter} onChange={setStatusFilter}>
                <option value="">{t('全部状态 ({count})', { count: allRows.length })}</option>
                {allRows.some(actionable) && (
                  <option value="-actionable">
                    {t('待同步项 ({count})', { count: allRows.filter(actionable).length })}
                  </option>
                )}
                {statusOptions.map(([act, cnt]) => (
                  <option key={act} value={act}>
                    {actionLabels[act as LinkRow['action']] ? t(actionLabels[act as LinkRow['action']]) : act} ({cnt})
                  </option>
                ))}
              </Select>
              {eligible.length > 0 && (
                <label className="link-sync-select-all">
                  <input
                    type="checkbox"
                    disabled={busy}
                    checked={chosen.length === eligible.length}
                    ref={(el) => {
                      if (el) el.indeterminate = chosen.length > 0 && chosen.length < eligible.length
                    }}
                    onChange={(e) => {
                      const keys = new Set(eligible.map((r) => r.key))
                      const outside = selected.filter((k) => !keys.has(k))
                      setSelected(e.target.checked ? [...outside, ...keys] : outside)
                    }}
                  />
                  {t('全选可同步 ({chosen}/{total})', { chosen: chosen.length, total: eligible.length })}
                </label>
              )}
            </div>
          )}

          {!visible.length ? (
            <Empty
              icon={<Link2 />}
              title={allRows.length ? t('当前筛选下没有链接记录') : t('暂无链接项')}
              description={
                allRows.length
                  ? t('切换状态或工具筛选查看其他链接。')
                  : t('分配资源并绑定目录后，这里会展示本机软链接路径与同步状态。')
              }
            />
          ) : (
            <div className="link-sync-list">
              {visible.map((r) => {
                const canAct = actionable(r)
                const isOpen = expanded === r.key || (canAct && !!r.destination)
                return (
                  <div key={r.key} className={'link-sync-row' + (canAct ? ' actionable' : '')}>
                    <div className="link-sync-row-main">
                      {canAct ? (
                        <input
                          type="checkbox"
                          disabled={busy}
                          aria-label={t('选择 {name} {target} {tools}', {
                            name: r.name,
                            target: r.target_name,
                            tools: linkedToolNames(r),
                          })}
                          checked={selected.includes(r.key)}
                          onChange={(e) =>
                            setSelected(
                              e.target.checked
                                ? [...selected, r.key]
                                : selected.filter((k) => k !== r.key),
                            )
                          }
                        />
                      ) : (
                        <span className="link-sync-spacer" />
                      )}
                      <div className="link-sync-title">
                        <strong>{r.name}</strong>
                        <small>
                          {r.asset_id}
                          {scopeMode === 'projects' ? ` · ${r.target_name}` : ''}
                          {' · '}
                          {linkedToolNames(r)}
                        </small>
                      </div>
                      <div className="link-sync-status">
                        <span className={'wb-status-badge ' + r.action}>
                          <i className={'wb-dot ' + linkDotTone(r.action)} aria-hidden="true" />
                          {t(actionLabels[r.action])}
                        </span>
                        {r.reason && <small>{r.reason}</small>}
                      </div>
                      {(r.destination || r.source) && (
                        <button
                          type="button"
                          className="icon-btn small"
                          title={t('展开查看路径')}
                          aria-label={t('查看路径 {id}', { id: r.asset_id })}
                          aria-expanded={expanded === r.key}
                          onClick={() => setExpanded(expanded === r.key ? undefined : r.key)}
                        >
                          <ChevronDown />
                        </button>
                      )}
                    </div>
                    {isOpen && (r.destination || (expanded === r.key && r.source)) && (
                      <div className="link-sync-paths">
                        {r.destination && (
                          <div>
                            <span>{t('目标路径')}</span>
                            <CopyPath text={r.destination} />
                          </div>
                        )}
                        {expanded === r.key && r.source && (
                          <div>
                            <span>{t('库内源路径')}</span>
                            <CopyPath text={r.source} />
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
          <Alert>{error}</Alert>
        </div>
        <footer className="actions">
          <button type="button" disabled={busy} onClick={handleClose}>
            {t('关闭')}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void run(() => refresh(t('已重新检查本机链接状态')))}
          >
            <RefreshCw className={busy ? 'spin' : ''} />
            {t('重新检查')}
          </button>
          {eligible.length > 0 && (
            <button
              type="submit"
              className={adopting || removing ? 'danger' : 'primary'}
              disabled={busy || !chosen.length}
            >
              {busy && <LoaderCircle className="spin" />}
              {t('同步所选链接 ({count})', { count: chosen.length })}
            </button>
          )}
        </footer>
      </form>
    </Modal>
  )
}

