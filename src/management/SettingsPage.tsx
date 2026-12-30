import { useEffect, useMemo, useState } from 'react'
import { ArrowUpDown, GripVertical, Save } from 'lucide-react'
import {
  hiddenToolsSet,
  hub,
  moveArrayItem,
  orderedTools,
  toolNames,
  tools,
  visibleTools,
  type Tool,
} from '../platform/api'
import { allToolPaths, effectivePath, globalResourcePath, projectAgentPath, sharedDirectory } from '../platform/toolPaths'
import { useHub } from '../app/state'
import { ToolOrderModal } from '../components/OrderModals'
import { Alert, CopyPath, PathField, WorkspaceChooser, useTask } from '../components/ui'
import { translateBackendText, useLocale, useT } from '../i18n'
import { LanguageSwitcher } from '../i18n/LanguageSwitcher'

export function Settings() {
  const { data, refresh, go, notify } = useHub()
  const locale = useLocale()
  const t = useT()
  const allOrderedTools = useMemo(() => orderedTools(data.order), [data.order])
  const toolOrder = useMemo(() => visibleTools(data.order), [data.order])
  const hiddenToolsList = useMemo(() => {
    const h = hiddenToolsSet(data.order)
    return allOrderedTools.filter((t) => h.has(t))
  }, [allOrderedTools, data.order])
  const [homes, setHomes] = useState(() => allToolPaths(data.homes))
  const [projectDirs, setProjectDirs] = useState(() => allToolPaths(data.project_dirs))
  const [activeTool, setActiveTool] = useState<Tool>(() => toolOrder[0] ?? 'codex')
  useEffect(() => {
    if (!toolOrder.includes(activeTool) && !hiddenToolsList.includes(activeTool) && toolOrder[0]) {
      setActiveTool(toolOrder[0])
    }
  }, [toolOrder, hiddenToolsList, activeTool])
  const [orderModalOpen, setOrderModalOpen] = useState(false)
  const [dragIdx, setDragIdx] = useState<number | null>(null)
  const [overIdx, setOverIdx] = useState<number | null>(null)
  const { run, error, busy } = useTask()

  const defaultHomes = allToolPaths(data.defaults)
  const defaultProjects = allToolPaths(data.default_project_dirs)
  const resolvedHomes = allToolPaths(
    Object.fromEntries(tools.map((tool) => [tool, effectivePath(homes[tool], defaultHomes[tool])])),
  )
  const resolvedProjects = allToolPaths(
    Object.fromEntries(
      tools.map((tool) => [tool, effectivePath(projectDirs[tool], defaultProjects[tool])]),
    ),
  )

  const sharedGlobal = sharedDirectory(resolvedHomes, activeTool, data.platform)
  const sharedProject = sharedDirectory(resolvedProjects, activeTool, data.platform)
  const changed = (tool: Tool) =>
    resolvedHomes[tool] !== (data.homes[tool] ?? '') ||
    resolvedProjects[tool] !== (data.project_dirs?.[tool] ?? '')
  const changedCount = tools.filter(changed).length
  const configuredCount = tools.filter((t) => !!resolvedHomes[t] && !!resolvedProjects[t]).length

  const toolNote: Partial<Record<Tool, string>> = {
    openclaw: t(
      'OpenClaw 项目需要加载工作区外的软链时，可能要在客户端 skills.load.allowSymlinkTargets 中配置可信的资源库目录。',
    ),
    hermes: t('Hermes 的项目级技能发现依赖项目的信任状态。可信项目可通过 hermes skills trust 确认。'),
    workbuddy: t(
      'WorkBuddy 项目目录按其代码开发配置设置，请在桌面客户端技能列表确认此版本支持外部目录软链接。',
    ),
  }

  return (
    <div className="settings-workbench">
      {/* 1-Row Compact Workbench Topbar */}
      <header className="mgmt-topbar">
        <div className="mgmt-topbar-left">
          <h1>{t('本机设置')}</h1>
          <div className="mgmt-topbar-metrics">
            <span>
              {hiddenToolsList.length > 0
                ? t('显示 {visible} / {total} 个工具', {
                    visible: toolOrder.length,
                    total: tools.length,
                  })
                : t('{total} 个工具', { total: tools.length })}
            </span>
            <i aria-hidden="true" />
            <span>
              {t('已配置')} <strong>{configuredCount}</strong>
            </span>
            {changedCount > 0 && (
              <>
                <i aria-hidden="true" />
                <span className="metric-active" role="status">
                  {t('未保存修改')} <strong>{changedCount}</strong>
                </span>
              </>
            )}
          </div>
        </div>

        <div className="mgmt-topbar-right">
          <button
            type="button"
            className="mgmt-compact-btn"
            disabled={busy}
            onClick={() => setOrderModalOpen(true)}
          >
            <ArrowUpDown size={14} />
            <span>
              {hiddenToolsList.length > 0
                ? t('工具排序与显隐 (已藏 {count})', { count: hiddenToolsList.length })
                : t('工具排序与显隐')}
            </span>
          </button>
          <button
            type="button"
            className="mgmt-compact-btn"
            disabled={busy}
            onClick={() => {
              setHomes(defaultHomes)
              setProjectDirs(defaultProjects)
            }}
          >
            {t('恢复所有默认值')}
          </button>
          <button
            className="primary mgmt-compact-btn"
            disabled={busy}
            type="submit"
            form="tool-settings-form"
          >
            <Save size={14} />
            <span>{t('保存配置')}</span>
          </button>
        </div>
      </header>

      {/* Two-Column Swiss Settings Body */}
      <div className="settings-body">
        <aside className="settings-rail" aria-label={t('工具配置列表')}>
          <div className="tool-settings-list" role="group" aria-label={t('选择配置工具')}>
            {toolOrder.map((tool, idx) => {
              const complete = !!resolvedHomes[tool] && !!resolvedProjects[tool]
              const isChanged = changed(tool)
              const dotClass = isChanged ? 'info' : complete ? 'ok' : 'neutral'
              return (
                <button
                  type="button"
                  key={tool}
                  draggable={!busy}
                  onDragStart={() => setDragIdx(idx)}
                  onDragOver={(e) => {
                    e.preventDefault()
                    if (overIdx !== idx) setOverIdx(idx)
                  }}
                  onDragEnd={() => {
                    setDragIdx(null)
                    setOverIdx(null)
                  }}
                  onDrop={(e) => {
                    e.preventDefault()
                    if (dragIdx !== null && dragIdx !== idx) {
                      const nextVisible = moveArrayItem(toolOrder, dragIdx, idx)
                      const nextOrder = [...nextVisible, ...hiddenToolsList]
                      void run(async () => {
                        await hub('order_save', { tools: nextOrder })
                        await refresh()
                        notify(t('已更新全局工具顺序'))
                      })
                    }
                    setDragIdx(null)
                    setOverIdx(null)
                  }}
                  className={
                    (dragIdx === idx ? 'is-dragging ' : '') +
                    (overIdx === idx && dragIdx !== idx ? 'is-drag-over' : '')
                  }
                  aria-pressed={tool === activeTool}
                  disabled={busy}
                  title={t('点击配置路径，或直接上下拖拽调整全局工具顺序')}
                  onClick={() => setActiveTool(tool)}
                >
                  <span className="settings-tool-name" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <GripVertical size={12} style={{ opacity: 0.45, flexShrink: 0 }} />
                    {toolNames[tool]}
                  </span>
                  <small className={isChanged ? 'tool-path-changed' : ''}>
                    <i className={`status-dot ${dotClass}`} aria-hidden="true" />
                    {isChanged ? t('未保存') : complete ? t('已配置') : t('待配置')}
                  </small>
                </button>
              )
            })}
          </div>
          {hiddenToolsList.length > 0 && (
            <details style={{ marginTop: 8, padding: '4px 6px' }}>
              <summary style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                {t('已隐藏工具 ({count})', { count: hiddenToolsList.length })}
              </summary>
              <div className="tool-settings-list" role="group" aria-label={t('已隐藏工具配置')}>
                {hiddenToolsList.map((tool) => {
                  const complete = !!resolvedHomes[tool] && !!resolvedProjects[tool]
                  const isChanged = changed(tool)
                  const dotClass = isChanged ? 'info' : complete ? 'ok' : 'neutral'
                  return (
                    <button
                      type="button"
                      key={tool}
                      style={{ opacity: 0.72 }}
                      aria-pressed={tool === activeTool}
                      disabled={busy}
                      onClick={() => setActiveTool(tool)}
                    >
                      <span className="settings-tool-name">{toolNames[tool]}</span>
                      <small className={isChanged ? 'tool-path-changed' : ''}>
                        <i className={`status-dot ${dotClass}`} aria-hidden="true" />
                        {isChanged ? t('未保存') : complete ? t('已配置') : t('待配置')}
                      </small>
                    </button>
                  )
                })}
              </div>
            </details>
          )}
        </aside>

        <div className="settings-main">
          <div className="settings-sections">
            <form
              id="tool-settings-form"
              className="swiss-section"
              onSubmit={(e) => {
                e.preventDefault()
                void run(async () => {
                  await hub('settings', { ...homes, project_dirs: projectDirs })
                  await refresh(t('本机配置已保存，可在全局分配或项目管理中同步链接'))
                })
              }}
            >
              <div className="swiss-section-head">
                <h2>{toolNames[activeTool]} · {t('目录配置')}</h2>
                <button
                  type="button"
                  disabled={busy}
                  className="link"
                  onClick={() => {
                    setHomes((current) => ({ ...current, [activeTool]: defaultHomes[activeTool] }))
                    setProjectDirs((current) => ({
                      ...current,
                      [activeTool]: defaultProjects[activeTool],
                    }))
                  }}
                >
                  {t('恢复当前工具默认值')}
                </button>
              </div>

              <div className="swiss-form-rows">
                <div className="swiss-form-row">
                  <PathField
                    label={t('全局配置目录')}
                    disabled={busy}
                    value={homes[activeTool]}
                    placeholder={defaultHomes[activeTool] || t('选择本机工具的配置目录')}
                    onChange={(path) => setHomes((current) => ({ ...current, [activeTool]: path }))}
                    hint={
                      defaultHomes[activeTool]
                        ? t('留空时使用默认目录 {path}', { path: defaultHomes[activeTool] })
                        : t('该工具需手动配置全局目录。')
                    }
                  />
                  {resolvedHomes[activeTool] && (
                    <div className="swiss-resolved-line">
                      <small>{t('全局 Skill 链接位置')}</small>
                      <code>{globalResourcePath(resolvedHomes[activeTool], 'skill', data.platform)}</code>
                    </div>
                  )}
                </div>

                <div className="swiss-form-row">
                  <label>
                    {t('项目 Skill 相对目录')}
                    <input
                      disabled={busy}
                      value={projectDirs[activeTool]}
                      onChange={(e) =>
                        setProjectDirs((current) => ({ ...current, [activeTool]: e.target.value }))
                      }
                      placeholder={defaultProjects[activeTool] || t('例如 .agents/skills')}
                      spellCheck={false}
                      autoComplete="off"
                      aria-describedby="project-tool-path-hint"
                    />
                    <small id="project-tool-path-hint">
                      {defaultProjects[activeTool]
                        ? t('留空时使用 {path}', { path: defaultProjects[activeTool] })
                        : t('该工具需手动配置项目内的 Skill 目录。')}{' '}
                      {t('相对于已绑定的项目根目录。')}
                    </small>
                  </label>

                  <div className="swiss-resolved-line">
                    <small>{t('Subagent / Agent 链接位置')}</small>
                    <div className="swiss-code-pair">
                      {resolvedHomes[activeTool] && (
                        <code>
                          {globalResourcePath(
                            resolvedHomes[activeTool],
                            'subagent',
                            data.platform,
                            activeTool,
                          )}
                        </code>
                      )}
                      <code>{projectAgentPath(activeTool)}/</code>
                    </div>
                  </div>
                </div>

                {(sharedGlobal.length > 0 || sharedProject.length > 0) && (
                  <div className="swiss-shared-notes">
                    {sharedGlobal.length > 0 && (
                      <div className="swiss-shared-line">
                        {t('全局目录与 {tools} 共用。', {
                          tools: sharedGlobal
                            .map((tool) => toolNames[tool])
                            .join(locale === 'zh' ? '、' : ', '),
                        })}
                      </div>
                    )}
                    {sharedProject.length > 0 && (
                      <div className="swiss-shared-line">
                        {t('项目目录与 {tools} 共用。', {
                          tools: sharedProject
                            .map((tool) => toolNames[tool])
                            .join(locale === 'zh' ? '、' : ', '),
                        })}
                      </div>
                    )}
                    <small>
                      {t('共用目录内的同一 Skill 只创建一次链接，保留任一工具的分配时链接会继续使用。')}
                    </small>
                  </div>
                )}

                {toolNote[activeTool] && <p className="swiss-tool-note">{toolNote[activeTool]}</p>}
              </div>

              <Alert>{translateBackendText(error, locale)}</Alert>
            </form>

            <section className="swiss-section" aria-label={t('本机存储')}>
              <div className="swiss-section-head">
                <h2>{t('本机存储与工作区')}</h2>
                <small>
                  {data.current_device
                    ? t('设备路径绑定通过 targets/devices.toml 跨设备同步')
                    : t('仅保存在当前设备')}
                </small>
              </div>
              <dl className="swiss-kv-list">
                <div className="swiss-kv-row">
                  <dt>{t('界面语言')}</dt>
                  <dd>
                    <LanguageSwitcher />
                  </dd>
                </div>
                {data.current_device && (
                  <div className="swiss-kv-row">
                    <dt>{t('多设备硬件标识')}</dt>
                    <dd className="swiss-device-dd">
                      <span className="swiss-device-primary">
                        {t('当前设备: {name} · MAC', { name: data.current_device.name })}{' '}
                        <code>{data.current_device.mac}</code> · {data.current_device.platform}
                      </span>
                      <small
                        className="swiss-device-note"
                        title={
                          (data.current_device.macs?.length || 0) > 1
                            ? t('已关联本机物理网卡 MAC: {macs}', {
                                macs: data.current_device.macs.join(locale === 'zh' ? '、' : ', '),
                              })
                            : undefined
                        }
                      >
                        {t('记录于')} <code>targets/devices.toml</code>
                        {(data.current_device.macs?.length || 0) > 1
                          ? ` · ${t('兼容本机 {count} 个网卡 MAC', {
                              count: data.current_device.macs.length,
                            })}`
                          : ''}
                      </small>
                    </dd>
                  </div>
                )}
                <div className="swiss-kv-row">
                  <dt>{t('仓库根目录')}</dt>
                  <dd className="swiss-workspace-dd">
                    <CopyPath text={data.root} directory={data.root} />
                    <WorkspaceChooser switching disabled={busy} />
                  </dd>
                </div>
                <div className="swiss-kv-row">
                  <dt>{t('本机状态与缓存')}</dt>
                  <dd>
                    <code>.local/device.toml · .local/state.sqlite · .local/usage.sqlite · .local/usage-hooks.jsonl</code>
                  </dd>
                </div>
                <div className="swiss-kv-row">
                  <dt>{t('调用监控 Hook')}</dt>
                  <dd className="hooks-inline-actions">
                    <span className="swiss-device-note">{t('默认不自动绑定任何工具，可按需启用、暂停或全部解绑。')}</span>
                    <button type="button" className="link" onClick={() => go('hooks')}>
                      {t('打开 Hook 绑定管理器')}
                    </button>
                  </dd>
                </div>
                {data.platform === 'Windows' && (
                  <div className="swiss-kv-row">
                    <dt>{t('系统权限要求')}</dt>
                    <dd>{t('Windows 需要开启开发者模式或拥有创建符号链接的权限。')}</dd>
                  </div>
                )}
              </dl>
            </section>
          </div>
        </div>
      </div>
      {orderModalOpen && <ToolOrderModal close={() => setOrderModalOpen(false)} />}
    </div>
  )
}
