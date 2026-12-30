import { useEffect, useMemo, useState } from 'react'
import {
  ArrowUpDown,
  Check,
  Copy,
  Link2,
  LoaderCircle,
  PauseCircle,
  PlayCircle,
  RefreshCw,
  Trash2,
  Unlink,
} from 'lucide-react'
import {
  copyText,
  errorText,
  hiddenToolsSet,
  hub,
  visibleTools,
  type HookToolState,
  type HookToolStatus,
  type HooksStatus,
  type Tool,
} from '../platform/api'
import { useHub } from '../app/state'
import { ToolOrderModal } from '../components/OrderModals'
import { Alert, CopyPath, Loading, Modal } from '../components/ui'
import { translateBackendText, useLocale, useT } from '../i18n'

const stateLabels: Record<HookToolState, string> = {
  bound: '已绑定',
  outdated: '需更新',
  unbound: '未绑定',
  conflict: '有冲突',
  manual: '手动',
}

function stateDotClass(state: HookToolState) {
  switch (state) {
    case 'bound':
      return 'ok'
    case 'outdated':
      return 'info'
    case 'conflict':
      return 'error'
    default:
      return 'neutral'
  }
}

function formatBytes(bytes: number) {
  if (bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function parentDir(filePath: string) {
  const idx = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'))
  return idx > 0 ? filePath.slice(0, idx) : undefined
}

export function HooksPage() {
  const { data, notify, go } = useHub()
  const locale = useLocale()
  const t = useT()
  const hiddenSet = useMemo(() => hiddenToolsSet(data.order), [data.order])
  const [status, setStatus] = useState<HooksStatus>()
  const [activeTool, setActiveTool] = useState<Tool>(() => visibleTools(data.order)[0] ?? 'claude')
  const [toolOrderOpen, setToolOrderOpen] = useState(false)
  const [busy, setBusy] = useState(true)
  const [acting, setActing] = useState(false)
  const [error, setError] = useState('')
  const [copiedKey, setCopiedKey] = useState('')
  const [confirmUnbindAll, setConfirmUnbindAll] = useState(false)
  const [confirmClearEvents, setConfirmClearEvents] = useState(false)

  async function load() {
    setBusy(true)
    setError('')
    try {
      const next = await hub<HooksStatus>('hooks_status')
      setStatus(next)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    void load()
  }, [])

  async function mutate(action: () => Promise<HooksStatus>, successMsg: string) {
    setActing(true)
    setError('')
    try {
      const next = await action()
      setStatus(next)
      notify(successMsg)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setActing(false)
    }
  }

  async function copyValue(key: string, text: string) {
    try {
      await copyText(text)
      setCopiedKey(key)
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? '' : cur)), 1600)
    } catch (err) {
      setError(errorText(err))
    }
  }

  const visibleHookTools: HookToolStatus[] = useMemo(() => {
    const all = status?.tools ?? []
    const filtered = all.filter((t) => !hiddenSet.has(t.tool))
    return filtered.length ? filtered : all
  }, [status, hiddenSet])
  const autoTools: HookToolStatus[] = visibleHookTools.filter((t) => t.auto_supported)
  const manualTools: HookToolStatus[] = visibleHookTools.filter((t) => !t.auto_supported)
  const current =
    visibleHookTools.find((t) => t.tool === activeTool) ?? autoTools[0] ?? manualTools[0]
  const disabledAll = busy || acting

  return (
    <div className="hooks-workbench">
      <header className="mgmt-topbar">
        <div className="mgmt-topbar-left">
          <h1>{t('Hook 绑定')}</h1>
          <div className="mgmt-topbar-metrics" aria-label={t('Hook 绑定概览')}>
            <span>
              {t('已绑定')}{' '}
              <strong>
                {status ? `${status.bound_count}/${status.auto_total}` : '—'}
              </strong>
            </span>
            {(status?.outdated_count || 0) > 0 && (
              <>
                <i aria-hidden="true" />
                <span className="metric-active">
                  {t('需更新')} <strong>{status?.outdated_count}</strong>
                </span>
              </>
            )}
            <i aria-hidden="true" />
            <span>
              {t('接收状态')}{' '}
              <strong>{status ? (status.enabled ? t('开启') : t('已暂停')) : '—'}</strong>
            </span>
            <i aria-hidden="true" />
            <span>
              {t('历史日志')}{' '}
              <strong>{status ? (status.scan_logs ? t('开启') : t('关闭')) : '—'}</strong>
            </span>
          </div>
        </div>

        <div className="mgmt-topbar-right">
          {status && (
            <>
              <button
                type="button"
                className={'hooks-toggle-btn ' + (status.enabled ? 'is-on' : 'is-paused')}
                aria-pressed={status.enabled}
                disabled={disabledAll}
                title={t('关闭后即使工具仍触发回调，LocalSkillHub 也会直接返回 {} 且不写入数据')}
                onClick={() =>
                  void mutate(
                    () => hub<HooksStatus>('hooks_settings', { enabled: !status.enabled }),
                    status.enabled ? t('已暂停接收 Hook 上报') : t('已恢复接收 Hook 上报'),
                  )
                }
              >
                {status.enabled ? <PlayCircle size={14} /> : <PauseCircle size={14} />}
                <span>{status.enabled ? t('接收上报中') : t('已暂停上报')}</span>
              </button>

              <button
                type="button"
                className={'hooks-toggle-btn ' + (status.scan_logs ? 'is-on' : '')}
                aria-pressed={status.scan_logs}
                disabled={disabledAll}
                title={t('控制统计分析是否同时扫描 Codex 与 Claude Code 本机 JSONL 历史日志')}
                onClick={() =>
                  void mutate(
                    () => hub<HooksStatus>('hooks_settings', { scan_logs: !status.scan_logs }),
                    status.scan_logs
                      ? t('已关闭历史日志扫描（纯 Hook 模式）')
                      : t('已开启历史日志回溯扫描'),
                  )
                }
              >
                <span>{status.scan_logs ? t('日志回溯: 开') : t('日志回溯: 关')}</span>
              </button>

              <button
                type="button"
                className="mgmt-compact-btn hooks-danger-btn"
                disabled={disabledAll || status.bound_count === 0}
                onClick={() => setConfirmUnbindAll(true)}
              >
                <Unlink size={14} />
                <span>{t('全部解绑')}</span>
              </button>
            </>
          )}

          <button
            type="button"
            className="mgmt-compact-btn"
            disabled={disabledAll}
            onClick={() => void load()}
          >
            {busy ? <LoaderCircle size={14} className="spin" /> : <RefreshCw size={14} />}
            <span>{t('刷新')}</span>
          </button>
        </div>
      </header>

      {!status && busy ? (
        <div className="hooks-main">
          <Loading />
        </div>
      ) : !status ? (
        <div className="hooks-main">
          <Alert>{error ? translateBackendText(error, locale) : t('无法读取 Hook 绑定状态')}</Alert>
        </div>
      ) : (
        <div className="hooks-body">
          <aside className="hooks-rail" aria-label={t('Hook 工具列表')}>
            <div className="hooks-rail-group" role="group" aria-label={t('支持自动绑定的工具')}>
              <div className="hooks-rail-heading">
                <span>{t('自动绑定 ({count})', { count: autoTools.length })}</span>
                <button
                  type="button"
                  className="link"
                  style={{ fontSize: 11.5, minHeight: 0, padding: 0 }}
                  onClick={() => setToolOrderOpen(true)}
                  title={t('管理全局工具排序与显示/隐藏')}
                >
                  <ArrowUpDown size={11.5} />{' '}
                  {hiddenSet.size > 0
                    ? t('管理 (已藏 {count})', { count: hiddenSet.size })
                    : t('排序/隐藏')}
                </button>
              </div>
              {autoTools.map((item) => (
                <button
                  key={item.tool}
                  type="button"
                  aria-pressed={current?.tool === item.tool}
                  onClick={() => setActiveTool(item.tool)}
                >
                  <span className="hooks-rail-tool-name">{item.name}</span>
                  <small>
                    <i className={`status-dot ${stateDotClass(item.state)}`} aria-hidden="true" />
                    {t(stateLabels[item.state])}
                  </small>
                </button>
              ))}
            </div>

            {manualTools.length > 0 && (
              <div className="hooks-rail-group" role="group" aria-label={t('手动 CLI 接入的工具')}>
                <div className="hooks-rail-heading">
                  <span>{t('手动 CLI 接入')}</span>
                  <span>{manualTools.length}</span>
                </div>
                {manualTools.map((item) => (
                  <button
                    key={item.tool}
                    type="button"
                    aria-pressed={current?.tool === item.tool}
                    onClick={() => setActiveTool(item.tool)}
                  >
                    <span className="hooks-rail-tool-name">{item.name}</span>
                    <small>
                      <i className="status-dot neutral" aria-hidden="true" />
                      {t(stateLabels[item.state])}
                    </small>
                  </button>
                ))}
              </div>
            )}
          </aside>

          <div className="hooks-main">
            <div className="hooks-sections">
              {error && <Alert>{translateBackendText(error, locale)}</Alert>}

              {!status.enabled && (
                <div className="hooks-banner-quiet" role="status">
                  <span>
                    {t('已暂停接收 Hook 上报：当前即使已有工具绑定了回调，也会立即返回 {} 且不记录任何事件。')}
                  </span>
                  <button
                    type="button"
                    className="hooks-copy-btn"
                    disabled={disabledAll}
                    onClick={() =>
                      void mutate(
                        () => hub<HooksStatus>('hooks_settings', { enabled: true }),
                        t('已恢复接收 Hook 上报'),
                      )
                    }
                  >
                    {t('恢复接收')}
                  </button>
                </div>
              )}

              {current && (
                <section className="swiss-section" aria-label={t('{name} Hook 配置', { name: current.name })}>
                  <div className="swiss-section-head">
                    <div className="hooks-head-title">
                      <h2>{current.name}</h2>
                      <span className={`hooks-state-badge is-${current.state}`}>
                        <i className={`status-dot ${stateDotClass(current.state)}`} aria-hidden="true" />
                        {t(stateLabels[current.state])}
                      </span>
                    </div>

                    {current.auto_supported && (
                      <div className="hooks-head-actions">
                        {(current.state === 'bound' || current.state === 'outdated') && (
                          <button
                            type="button"
                            className="mgmt-compact-btn hooks-danger-btn"
                            disabled={disabledAll}
                            onClick={() =>
                              void mutate(
                                () => hub<HooksStatus>('hooks_unbind', { tool: current.tool }),
                                t('已解绑并清理 {name} 的 LocalSkillHub Hook', {
                                  name: current.name,
                                }),
                              )
                            }
                          >
                            <Unlink size={14} />
                            <span>{t('解绑并清理')}</span>
                          </button>
                        )}
                        {current.state !== 'conflict' && (
                          <button
                            type="button"
                            className="primary mgmt-compact-btn"
                            disabled={disabledAll || current.state === 'bound'}
                            onClick={() =>
                              void mutate(
                                () => hub<HooksStatus>('hooks_bind', { tool: current.tool }),
                                current.state === 'outdated'
                                  ? t('已更新 {name} Hook 绑定', { name: current.name })
                                  : t('已绑定 {name} Hook', { name: current.name }),
                              )
                            }
                          >
                            {acting ? (
                              <LoaderCircle size={14} className="spin" />
                            ) : (
                              <Link2 size={14} />
                            )}
                            <span>
                              {current.state === 'bound'
                                ? t('已绑定最新')
                                : current.state === 'outdated'
                                  ? t('更新绑定')
                                  : t('绑定 Hook')}
                            </span>
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  {current.message && (
                    <Alert>
                      {translateBackendText(current.message, locale)}
                    </Alert>
                  )}

                  <p className="hooks-note">{translateBackendText(current.note, locale)}</p>

                  <dl className="swiss-kv-list">
                    {current.config_path && (
                      <div className="swiss-kv-row">
                        <dt>{t('目标配置文件')}</dt>
                        <dd>
                          <CopyPath
                            text={current.config_path}
                            directory={parentDir(current.config_path)}
                          />
                        </dd>
                      </div>
                    )}

                    {current.events.length > 0 && (
                      <div className="swiss-kv-row">
                        <dt>{t('监听事件')}</dt>
                        <dd>
                          <div className="hooks-events-list">
                            {current.events.map((ev) => (
                              <code key={ev} className="hooks-event-chip">
                                {ev}
                              </code>
                            ))}
                          </div>
                        </dd>
                      </div>
                    )}

                    <div className="swiss-kv-row">
                      <dt>{t('上报 CLI 命令')}</dt>
                      <dd className="hooks-inline-actions">
                        <code dir="ltr" title={current.manual_command}>
                          {current.manual_command}
                        </code>
                        <button
                          type="button"
                          className="hooks-copy-btn"
                          onClick={() => void copyValue(`cmd:${current.tool}`, current.manual_command)}
                        >
                          {copiedKey === `cmd:${current.tool}` ? <Check size={13} /> : <Copy size={13} />}
                          <span>{copiedKey === `cmd:${current.tool}` ? t('已复制') : t('复制')}</span>
                        </button>
                      </dd>
                    </div>
                  </dl>

                  <div>
                    <div className="hooks-preview-head">
                      <small>
                        {current.auto_supported
                          ? t('将写入 / 托管的配置片段（{format}）', { format: current.format })
                          : t('手动上报 stdin JSON 示例（通用格式）')}
                      </small>
                      <button
                        type="button"
                        className="hooks-copy-btn"
                        onClick={() => void copyValue(`preview:${current.tool}`, current.preview)}
                      >
                        {copiedKey === `preview:${current.tool}` ? <Check size={13} /> : <Copy size={13} />}
                        <span>{copiedKey === `preview:${current.tool}` ? t('已复制') : t('复制片段')}</span>
                      </button>
                    </div>
                    <pre className="hooks-code">
                      <code>{current.preview}</code>
                    </pre>
                  </div>
                </section>
              )}

              <section className="swiss-section" aria-label={t('本机数据、安全与备份')}>
                <div className="swiss-section-head">
                  <h2>{t('本机数据与安全策略')}</h2>
                  <button type="button" className="link" onClick={() => go('usage')}>
                    {t('前往统计分析')}
                  </button>
                </div>
                <p className="hooks-note">
                  {t('无需后台常驻守护进程：即使彻底退出桌面应用，各工具触发的 Hook 仍会通过毫秒级无窗口 CLI 原子追加写入')} <code>.local/usage-hooks.jsonl</code>{t('，下次打开或切回应用时自动增量汇总。所有回调均为 fail-open（恒定返回 {} 且退出码 0），不阻塞工具执行、不保存对话正文；改写配置前自动备份至')} <code>.local/hook-backups/</code>{t('。')}
                </p>
                <dl className="swiss-kv-list">
                  <div className="swiss-kv-row">
                    <dt>{t('当前程序路径')}</dt>
                    <dd>
                      <CopyPath text={status.exe_path} directory={parentDir(status.exe_path)} />
                    </dd>
                  </div>
                  <div className="swiss-kv-row">
                    <dt>{t('Hook 事件缓存')}</dt>
                    <dd className="hooks-inline-actions">
                      <span>
                        <code>.local/usage-hooks.jsonl</code> ·{' '}
                        {t('{count} 条（{size}）', {
                          count: status.event_count.toLocaleString(),
                          size: formatBytes(status.event_bytes),
                        })}
                      </span>
                      <button
                        type="button"
                        className="hooks-copy-btn hooks-danger-btn"
                        disabled={disabledAll || status.event_count === 0}
                        onClick={() => setConfirmClearEvents(true)}
                      >
                        <Trash2 size={13} />
                        <span>{t('清空事件')}</span>
                      </button>
                    </dd>
                  </div>
                  <div className="swiss-kv-row">
                    <dt>{t('配置备份目录')}</dt>
                    <dd>
                      <CopyPath text={status.backups_dir} directory={status.backups_dir} />
                    </dd>
                  </div>
                  <div className="swiss-kv-row">
                    <dt>{t('本地开关文件')}</dt>
                    <dd>
                      <code>.local/hooks.json</code>
                      <small className="swiss-device-note">
                        {t('仅保存在当前设备，不随 Git 同步；无需 Hook 时可随时全部解绑。')}
                      </small>
                    </dd>
                  </div>
                </dl>
              </section>
            </div>
          </div>
        </div>
      )}

      {confirmUnbindAll && status && (
        <Modal title={t('解绑全部 Hook')} close={() => setConfirmUnbindAll(false)}>
          <div className="modal-body">
            <p>
              {t('确定移除全部')} <strong>{status.bound_count}</strong> {t('个由 LocalSkillHub 托管的工具 Hook 吗？')}
            </p>
            <small>
              {t('仅删除 LocalSkillHub 写入的条目或独立插件文件，不会影响你自己的其他 Hook 与工具设置；操作前会自动保存备份。')}
            </small>
          </div>
          <footer className="actions">
            <button type="button" onClick={() => setConfirmUnbindAll(false)}>
              {t('取消')}
            </button>
            <button
              type="button"
              className="primary hooks-danger-btn"
              disabled={acting}
              onClick={() => {
                setConfirmUnbindAll(false)
                void mutate(
                  () => hub<HooksStatus>('hooks_unbind_all'),
                  t('已解绑全部 LocalSkillHub Hook'),
                )
              }}
            >
              {t('确认全部解绑')}
            </button>
          </footer>
        </Modal>
      )}

      {confirmClearEvents && (
        <Modal title={t('清空已采集 Hook 事件')} close={() => setConfirmClearEvents(false)}>
          <div className="modal-body">
            <p>{t('确定删除本机 .local/usage-hooks.jsonl 中已采集的 Hook 事件吗？')}</p>
            <small>
              {t('清空后，下次刷新「统计分析」时将不再计入这些 Hook 事件；已绑定的 Hook 仍保留（如需停止收集，请暂停上报或解绑）。')}
            </small>
          </div>
          <footer className="actions">
            <button type="button" onClick={() => setConfirmClearEvents(false)}>
              {t('取消')}
            </button>
            <button
              type="button"
              className="primary hooks-danger-btn"
              disabled={acting}
              onClick={() => {
                setConfirmClearEvents(false)
                void mutate(
                  () => hub<HooksStatus>('hooks_clear_events'),
                  t('已清空 Hook 事件缓存'),
                )
              }}
            >
              {t('确认清空')}
            </button>
          </footer>
        </Modal>
      )}
      {toolOrderOpen && (
        <ToolOrderModal
          close={() => setToolOrderOpen(false)}
          onSaved={() => load()}
        />
      )}
    </div>
  )
}
