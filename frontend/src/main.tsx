import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ArrowLeftRight,
  Check,
  ChevronRight,
  FolderKanban,
  FolderGit2,
  GitBranch,
  Globe2,
  History,
  Layers3,
  Link2,
  Monitor,
  Moon,
  PanelLeft,
  RefreshCw,
  Settings2,
  Sun,
  X,
} from 'lucide-react'
import '@fontsource-variable/inter'
import '@fontsource/jetbrains-mono/latin-400.css'
import { api, actionable, errorText, type GitInfo, type Workspace } from './api'
import { Alert, Loading } from './ui'
import { HubContext, type Page } from './state'
import { Library } from './Library'
import { Sources } from './Sources'
import { Assignments, Projects } from './Assignments'
import { GitPage, HistoryPage, Plan, Settings } from './Management'
import './styles.css'
import './catalog.css'

const navigation = {
  library: { title: '资源库', icon: Layers3 },
  global: { title: '全局分配', icon: Globe2 },
  projects: { title: '项目管理', icon: FolderKanban },
  plan: { title: '链接计划', icon: Link2 },
  sources: { title: '上游更新', icon: FolderGit2 },
  git: { title: 'Git 同步', icon: ArrowLeftRight },
  history: { title: '操作记录', icon: History },
  settings: { title: '本机设置', icon: Settings2 },
}
function route() {
  const [p, target = ''] = location.hash.replace(/^#\/?/, '').split('/')
  return { page: (Object.hasOwn(navigation, p) ? p : 'library') as Page, target }
}
function App() {
  const [{ page, target }, setRoute] = useState(route)
  const [data, setData] = useState<Workspace>()
  const [git, setGit] = useState<GitInfo>()
  const [gitError, setGitError] = useState('')
  const [error, setError] = useState('')
  const [toast, setToast] = useState('')
  const [busy, setBusy] = useState(false)
  const [small, setSmall] = useState(false)
  const [mobile, setMobile] = useState(false)
  const [dark, setDark] = useState(() => localStorage.getItem('lsh-theme') === 'dark')
  const timer = useRef(0)
  const request = useRef(0)
  function go(page: Page, target = '') {
    setMobile(false)
    location.hash = '/' + page + (target ? '/' + target : '')
  }
  function notify(text: string) {
    window.clearTimeout(timer.current)
    setToast(text)
    timer.current = window.setTimeout(() => setToast(''), 3600)
  }
  async function refresh(msg?: string) {
    const id = ++request.current
    setBusy(true)
    const gitRequest = api<GitInfo>('/git')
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
      const response = await api<Workspace>('/workspace')
      if (id === request.current) {
        setData(response)
        setError('')
        if (msg) notify(msg)
      }
    } catch (err) {
      setError(errorText(err))
    }
    await gitRequest
    if (id === request.current) setBusy(false)
  }
  useEffect(() => {
    const changed = () => {
      setRoute(route())
      setMobile(false)
      window.scrollTo(0, 0)
    }
    window.addEventListener('hashchange', changed)
    void refresh()
    return () => window.removeEventListener('hashchange', changed)
  }, [])
  useEffect(() => {
    document.title = navigation[page].title + ' · LocalSkillHub'
  }, [page])
  useEffect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light'
    localStorage.setItem('lsh-theme', dark ? 'dark' : 'light')
  }, [dark])
  function nav(key: Page) {
    const { title, icon: Icon } = navigation[key]
    const count = key === 'plan' ? data?.plan.filter(actionable).length : 0
    return (
      <a
        key={key}
        href={'#/' + key}
        onClick={() => setMobile(false)}
        title={title}
        aria-current={page === key ? 'page' : undefined}
        className={'navitem ' + (page === key ? 'selected' : '')}
      >
        <Icon />
        <span>{title}</span>
        {!!count && <b className="navcount">{count}</b>}
      </a>
    )
  }
  const targetName = page === 'projects' && data?.targets.find((t) => t.id === target)?.name
  return (
    <div className={'shell' + (small ? ' compact' : '') + (mobile ? ' mobile-open' : '')}>
      {mobile && <button aria-label="关闭侧栏" className="scrim" onClick={() => setMobile(false)} />}
      <aside className="sidebar">
        <a className="brand" href="#/library" onClick={() => setMobile(false)}>
          <img src="/mark.svg" alt="" />
          <span>LocalSkillHub</span>
        </a>
        <nav>
          <div className="group-title">工作区</div>
          {nav('library')}
          {nav('global')}
          {nav('projects')}
          {nav('plan')}
          <div className="group-title">同步与历史</div>
          {nav('sources')}
          {nav('git')}
          {nav('history')}
        </nav>
        <div className="side-footer">
          {nav('settings')}
          <div className="device">
            <div className="device-icon">
              <Monitor />
              <i className={data && !error ? 'online' : ''} />
            </div>
            <div>
              <strong>{data?.platform || '本机'}</strong>
              <span>{error ? '服务连接异常' : data ? '本地服务在线' : '连接中…'}</span>
            </div>
          </div>
        </div>
      </aside>
      <div className="workspace">
        <header className="top">
          <button
            className="icon-btn collapse"
            title="切换侧栏"
            aria-label="切换侧栏"
            onClick={() => {
              if (window.matchMedia('(max-width: 800px)').matches) setMobile(!mobile)
              else setSmall(!small)
            }}
          >
            <PanelLeft />
          </button>
          <div className="crumbs">
            <span>
              {page === 'git' || page === 'history' || page === 'sources' ? '同步与历史' : '工作区'}
            </span>
            <ChevronRight />
            <a href={'#/' + page}>{navigation[page].title}</a>
            {targetName && (
              <>
                <ChevronRight />
                <span>{targetName}</span>
              </>
            )}
          </div>
          <div className="top-actions">
            <button className="branch" onClick={() => go('git')} title="查看本地 Git 状态">
              <GitBranch />
              {git?.branch || 'Git'}
              {!!git?.changes.length && <i />}
            </button>
            <span className="divider" />
            <button
              aria-label="刷新工作区"
              title="刷新工作区"
              className="icon-btn"
              disabled={busy}
              onClick={() => refresh('已刷新工作区')}
            >
              <RefreshCw className={busy ? 'spin' : ''} />
            </button>
            <button
              className="icon-btn"
              aria-label={dark ? '切换浅色' : '切换深色'}
              title={dark ? '切换浅色' : '切换深色'}
              onClick={() => setDark(!dark)}
            >
              {dark ? <Sun /> : <Moon />}
            </button>
          </div>
        </header>
        <main>
          {error && (
            <Alert>
              {error}{' '}
              <button className="link" onClick={() => refresh()}>
                重新加载
              </button>
            </Alert>
          )}
          {!data && !error && <Loading />}
          {data && (
            <HubContext.Provider value={{ data, git, gitError, go, target, refresh, notify }}>
              {data.issues.length > 0 && (
                <details className="issues">
                  <summary>{data.issues.length} 项资源未通过校验</summary>
                  {data.issues.map((issue, i) => (
                    <p key={i}>{issue}</p>
                  ))}
                </details>
              )}
              {page === 'library' && <Library />}
              {page === 'global' && <Assignments project={data.targets[0]} />}
              {page === 'projects' && <Projects key={target} />}
              {page === 'plan' && <Plan key={data.revision} />}
              {page === 'sources' && <Sources />}
              {page === 'git' && <GitPage />}
              {page === 'history' && <HistoryPage />}
              {page === 'settings' && <Settings key={JSON.stringify(data.homes)} />}
            </HubContext.Provider>
          )}
        </main>
      </div>
      {toast && (
        <div className="toast" role="status">
          <Check />
          {toast}
          <button aria-label="关闭提示" className="icon-btn small" onClick={() => setToast('')}>
            <X />
          </button>
        </div>
      )}
    </div>
  )
}
createRoot(document.getElementById('root')!).render(<App />)
