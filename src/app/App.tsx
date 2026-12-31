import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react'
import { Archive, Check, GitBranch, Moon, RefreshCw, Settings as SettingsIcon, Sun, X } from 'lucide-react'
import { hub, actionable, errorText, type ActionResult, type GitInfo, type Workspace } from '../platform/api'
import { Alert, Loading, WorkspaceChooser } from '../components/ui'
import { translateBackendText, useLocale, useT } from '../i18n'
import { LanguageSwitcher } from '../i18n/LanguageSwitcher'
import { HubContext, type Page } from './state'
import { Library } from '../library'
import { McpPage, PluginsPage, PromptsPage } from '../ecosystem'
import { Usage } from '../usage'
import { HooksPage } from '../hooks'
import { Assignments, Projects } from '../assignments'
import { GitPage, HistoryPage, Settings } from '../management'

const navigation = {
  library: '资源库',
  mcp: 'MCP',
  plugins: 'Plugin',
  prompts: '默认提示词',
  global: '全局分配',
  projects: '项目管理',
  hooks: 'Hook 绑定',
  usage: '统计分析',
  history: '操作记录',
  git: '数据同步与迁移',
  settings: '本机设置',
} as const
function route() {
  const [raw, target = '', tool = ''] = location.hash.replace(/^#\/?/, '').split('/')
  const p = raw === 'plan' ? 'projects' : raw
  return {
    page: (Object.hasOwn(navigation, p) ? p : 'library') as Page,
    target,
    preferredTool: p === 'global' ? target : tool,
  }
}
export function App() {
  const locale = useLocale()
  const t = useT()
  const [{ page, target, preferredTool }, setRoute] = useState(route)
  const [data, setData] = useState<Workspace>()
  // Keep the selection when visiting another upstream, only in this window.
  const [checked, setChecked] = useState<Set<string>>(new Set())
  const [git, setGit] = useState<GitInfo>()
  const [gitError, setGitError] = useState('')
  const [error, setError] = useState('')
  const [toast, setToast] = useState('')
  const [busy, setBusy] = useState(false)
  const [dark, setDark] = useState(() => localStorage.getItem('lsh-theme') === 'dark')
  const timer = useRef(0)
  const request = useRef(0)
  const autoSyncedOnBoot = useRef(false)
  const autoSyncRoot = useRef('')
  const beforeNavigateRef = useRef<(() => boolean) | undefined>(undefined)
  const setBeforeNavigate = useCallback((guard: (() => boolean) | undefined) => {
    beforeNavigateRef.current = guard
  }, [])
  function confirmLeaveIfDirty(nextPage: Page, nextTarget = '') {
    const isSameView = nextPage === page && (page !== 'projects' || nextTarget === target)
    if (isSameView) return true
    if (beforeNavigateRef.current && !beforeNavigateRef.current()) return false
    beforeNavigateRef.current = undefined
    return true
  }
  function handleHeaderNav(
    event: MouseEvent<HTMLAnchorElement>,
    nextPage: Page,
    nextTarget = '',
  ) {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return
    }
    if (!confirmLeaveIfDirty(nextPage, nextTarget)) {
      event.preventDefault()
    }
  }
  function go(nextPage: Page, nextTarget = '', nextTool = '') {
    if (!confirmLeaveIfDirty(nextPage, nextTarget)) return
    location.hash =
      '/' + nextPage + (nextTarget ? '/' + nextTarget : '') + (nextTool ? '/' + nextTool : '')
  }
  function notify(text: string) {
    window.clearTimeout(timer.current)
    setToast(text)
    timer.current = window.setTimeout(() => setToast(''), 3600)
  }
  async function refresh(msg?: string) {
    const id = ++request.current
    let latest: Workspace | undefined
    setBusy(true)
    const gitRequest = hub<GitInfo>('git_status')
      .then((info) => {
        if (id === request.current) {
          setGit(info)
          setGitError('')
        }
      })
      .catch((err) => {
        if (id === request.current) {
          setGitError(errorText(err))
          setGit(undefined)
        }
      })
    try {
      const response = await hub<Workspace>('workspace')
      if (id === request.current) {
        latest = response
        setData(response)
        setChecked((previous) => {
          if (!previous.size) return previous
          const available = new Set(response.assets.map((a) => a.id))
          return new Set([...previous].filter((id) => available.has(id)))
        })
        setError('')
        if (msg) notify(msg)
        if (autoSyncRoot.current !== response.root) {
          autoSyncRoot.current = response.root
          autoSyncedOnBoot.current = false
        }
        if (!autoSyncedOnBoot.current) {
          autoSyncedOnBoot.current = true
          // Pre-index offline Hook events (.local/usage-hooks.jsonl) and new session logs
          // accumulated while the desktop app was closed, without blocking UI startup.
          void hub('usage', { refresh: true }).catch(() => {})
          const hasAdopt = response.plan.some((r) => r.action === 'adopt')
          const safeRows = response.plan.filter(
            (r) => r.action === 'create' || r.action === 'relink' || r.action === 'remove',
          )
          if (response.current_device && safeRows.length > 0 && !hasAdopt) {
            void hub<ActionResult>('apply', {
              revision: response.revision,
              keys: safeRows.map((r) => r.key),
            })
              .then((res) => {
                if (res.applied > 0) {
                  return refresh(t('已按本机 MAC 绑定自动同步 {count} 条软连接', { count: res.applied }))
                }
              })
              .catch(() => {
                // Non-blocking background auto-sync on boot
              })
          }
        }
      }
    } catch (err) {
      if (id === request.current) setError(errorText(err))
    }
    await gitRequest
    if (id === request.current) setBusy(false)
    return id === request.current ? latest : undefined
  }
  useEffect(() => {
    const changed = () => {
      setRoute(route())
      window.scrollTo(0, 0)
    }
    window.addEventListener('hashchange', changed)
    void refresh()
    return () => window.removeEventListener('hashchange', changed)
  }, [])
  useEffect(() => {
    document.title = t(navigation[page]) + ' · LocalSkillHub'
  }, [page, locale])
  useEffect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light'
    localStorage.setItem('lsh-theme', dark ? 'dark' : 'light')
  }, [dark])
  useEffect(() => {
    function shortcuts(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey || event.repeat) return
      const modal = document.querySelector('dialog[open]')
      switch (event.key.toLowerCase()) {
        case 'r':
          event.preventDefault()
          // Refreshing underneath a form could invalidate its pending edits.
          if (!busy && !modal) void refresh()
          break
        case 'f': {
          event.preventDefault()
          const search = (modal || document.querySelector('main'))?.querySelector<HTMLInputElement>(
            'input[type="search"]:not([disabled])',
          )
          search?.focus()
          search?.select()
          break
        }
      }
    }
    window.addEventListener('keydown', shortcuts)
    return () => window.removeEventListener('keydown', shortcuts)
  }, [busy, refresh])
  if (!data) {
    const needsWorkspace = error.includes('尚未选择资源库')
    return (
      <main className="workspace-start">
        <section className="panel">
          <div className="setup-header-row">
            <div className="setup-brand">
              <img src="/mark.svg" alt="" />
              <strong>LocalSkillHub</strong>
            </div>
            <LanguageSwitcher />
          </div>
          {error ? (
            <>
              <img className="setup-art" src="/library.svg" alt="" />
              <h1>{t('打开或新建资源库')}</h1>
              <p>
                {t('可打开已克隆的 Git 资源库、在任意文件夹新建纯本地资源库（无需 GitHub），或直接从导出的 .zip 迁移包恢复。')}
              </p>
              {!needsWorkspace && <Alert>{translateBackendText(error, locale)}</Alert>}
              <WorkspaceChooser disabled={busy} />
              {!needsWorkspace && (
                <button className="link" disabled={busy} onClick={() => refresh()}>
                  <RefreshCw />
                  {t('重新加载')}
                </button>
              )}
            </>
          ) : (
            <Loading />
          )}
        </section>
      </main>
    )
  }
  const globalPlanCount = data.plan.filter((r) => r.target_id === 'global' && actionable(r)).length
  const projectPlanCount = data.plan.filter((r) => r.target_id !== 'global' && actionable(r)).length
  const hasGitBranch = Boolean(git?.branch)
  const branch = git?.branch || t('导入/导出')
  return (
    <div className="shell" data-page={page}>
      <header className="app-header">
        <a
          className="brand"
          href="#/library"
          aria-label="LocalSkillHub"
          onClick={(e) => handleHeaderNav(e, 'library')}
        >
          <img src="/mark.svg" alt="" />
          <span>LocalSkillHub</span>
        </a>
        <nav aria-label={t('工作区')}>
          {(
            [
              'library',
              'mcp',
              'plugins',
              'prompts',
              'global',
              'projects',
              'hooks',
              'usage',
              'history',
            ] as const
          ).map((key) => {
            const badge = key === 'global' ? globalPlanCount : key === 'projects' ? projectPlanCount : 0
            return (
              <a
                key={key}
                className="navitem"
                href={'#/' + key}
                aria-label={t(navigation[key])}
                aria-current={page === key ? 'page' : undefined}
                onClick={(e) => handleHeaderNav(e, key)}
              >
                {t(navigation[key])}
                {badge > 0 && (
                  <span className="navcount" title={t('{count} 项链接待同步', { count: badge })}>
                    {badge}
                  </span>
                )}
              </a>
            )
          })}
        </nav>
        <div className="app-tools">
          <a
            className="branch"
            href="#/git"
            aria-label={t(navigation.git)}
            aria-current={page === 'git' ? 'page' : undefined}
            onClick={(e) => handleHeaderNav(e, 'git')}
            title={
              t(navigation.git) +
              (hasGitBranch
                ? ' · ' + branch + (git?.changes.length ? ' · ' + t('资源有待提交的变更') : '')
                : ' · ' + t('纯本地模式（点击导入或导出 .zip 迁移包）'))
            }
          >
            {hasGitBranch ? <GitBranch /> : <Archive />}
            <code>{branch}</code>
            {!!git?.changes.length && <i />}
          </a>
          <LanguageSwitcher compact />
          <button
            aria-label={t('刷新工作区')}
            title={t('刷新工作区') + ' (' + (data.platform === 'macOS' ? '⌘R' : 'Ctrl+R') + ')'}
            className="icon-btn"
            disabled={busy}
            onClick={() => refresh(t('已刷新工作区'))}
          >
            <RefreshCw className={busy ? 'spin' : ''} />
          </button>
          <a
            className="settings-link"
            href="#/settings"
            aria-label={t(navigation.settings)}
            title={t(navigation.settings)}
            aria-current={page === 'settings' ? 'page' : undefined}
            onClick={(e) => handleHeaderNav(e, 'settings')}
          >
            <SettingsIcon />
          </a>
          <button
            className="icon-btn"
            aria-label={dark ? t('切换浅色') : t('切换深色')}
            title={dark ? t('切换浅色') : t('切换深色')}
            onClick={() => setDark(!dark)}
          >
            {dark ? <Sun /> : <Moon />}
          </button>
        </div>
      </header>
      <div className="workspace">
        <main className={page === 'library' && data.assets.length ? 'library-main' : undefined}>
          {error && (
            <Alert>
              {translateBackendText(error, locale)}{' '}
              <button className="link" disabled={busy} onClick={() => refresh()}>
                {t('重新加载')}
              </button>
              <button className="link recovery-link" onClick={() => go('settings')}>
                {t('资源库设置')}
              </button>
            </Alert>
          )}
          <HubContext.Provider
            value={{
              data,
              git,
              gitError,
              go,
              setBeforeNavigate,
              target,
              preferredTool,
              refresh,
              notify,
              checked,
              setChecked,
            }}
          >
            {data.issues.length > 0 && (
              <details className="issues">
                <summary>{t('{count} 项资源未通过校验', { count: data.issues.length })}</summary>
                {data.issues.map((issue, i) => (
                  <p key={i}>{issue}</p>
                ))}
              </details>
            )}
            {page === 'library' && <Library />}
            {page === 'mcp' && <McpPage />}
            {page === 'plugins' && <PluginsPage />}
            {page === 'prompts' && <PromptsPage />}
            {page === 'usage' && <Usage />}
            {page === 'hooks' && <HooksPage />}
            {page === 'global' && <Assignments project={data.targets[0]} />}
            {page === 'projects' && <Projects key={target} />}
            {page === 'git' && <GitPage />}
            {page === 'history' && <HistoryPage />}
            {page === 'settings' && <Settings key={JSON.stringify([data.homes, data.project_dirs])} />}
          </HubContext.Provider>
        </main>
      </div>
      {toast && (
        <div className="toast" role="status">
          <Check />
          {toast}
          <button aria-label={t('关闭提示')} className="icon-btn small" onClick={() => setToast('')}>
            <X />
          </button>
        </div>
      )}
    </div>
  )
}
