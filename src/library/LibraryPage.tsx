import { useEffect, useState } from 'react'
import { ArrowUpRight, Bot, CodeXml, FilePlus2, FileText, FolderInput, Plus } from 'lucide-react'
import type { Asset, Detail, Kind } from '../platform/api'
import { useHub } from '../app/state'
import { useT } from '../i18n'
import { defaults, saveFilters, type ResourceGroup } from './catalog'
import { useLibraryUpstream } from '../sources/Sources'
import { CatalogView, readFilters } from './CatalogView'
import { AssignPicker } from '../assignments/AssignPicker'
import { LabelEditor, LocalEditorModal } from './LocalEditorModal'
import { LocalImportModal } from './LocalImportModal'

type Dialog =
  | { type: 'new'; kind: Kind; existing?: Detail; group?: string }
  | { type: 'labels'; asset: Asset }
  | { type: 'import' }
  | { type: 'assign'; ids: string[]; group?: ResourceGroup }
export function Library() {
  const t = useT()
  const { data, refresh } = useHub()
  const manager = useLibraryUpstream()
  const [created, setCreated] = useState<string[]>([])
  useEffect(() => {
    // An AI may have updated this checkout while the user was in a terminal.
    const onFocus = () => {
      if (!manager.locked && !document.querySelector('dialog[open]')) void refresh()
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refresh, manager.locked])
  const [filters, setFilters] = useState(readFilters)
  const initial = filters.kind === 'subagent' ? 'subagent' : 'skill'
  const [dialog, setDialog] = useState<Dialog>()
  const close = () => setDialog(undefined)
  const { assets } = data
  const newResource = (kind: Kind, group?: string) => setDialog({ type: 'new', kind, group })
  const onCreated = (ids: string[]) => {
    const local = { ...defaults, origin: '本地' }
    setFilters(local)
    saveFilters(local)
    setCreated(ids)
  }
  const importLocal = () => setDialog({ type: 'import' })
  return (
    <>
      {!assets.length ? (
        <div className="start">
          <div className="page-heading">
            <h1>{t('资源库')}</h1>
            <div className="buttons">
              <button type="button" onClick={() => manager.add(initial)}>
                {t('从上游导入')}
              </button>
              <button type="button" className="primary" onClick={() => newResource(initial)}>
                <Plus />
                {t('新建本地')}
              </button>
            </div>
          </div>
          <section className="welcome">
            <div className="welcome-copy">
              <h2>{t('导入本机已有资源')}</h2>
              <p>{t('扫描现有的 Skill 文件夹或 Subagent 定义文件（.md / .toml），集中纳入当前工作区管理。')}</p>
              <button type="button" className="primary" onClick={importLocal}>
                <FolderInput />
                {t('导入资源')}
              </button>
            </div>
            <img alt="" className="welcome-art" src="/library.svg" />
          </section>
          <h2 className="section-title">{t('新建模板')}</h2>
          <div className="starter-grid">
            <button type="button" className="starter" onClick={() => newResource('skill')}>
              <span className="starter-icon">
                <CodeXml />
              </span>
              <ArrowUpRight className="arrow" />
              <strong>Skill</strong>
              <p>{t('用 Markdown 定义可复用的工作流程，支持 Codex、Claude Code 等本机工具。')}</p>
              <span className="filetype">
                <FileText />
                SKILL.md
              </span>
            </button>
            <button type="button" className="starter agent" onClick={() => newResource('subagent')}>
              <span className="starter-icon">
                <Bot />
              </span>
              <ArrowUpRight className="arrow" />
              <strong>Subagent</strong>
              <p>{t('定义专用子代理角色，自动适配 Claude Code、Antigravity、Codex、Gemini CLI 等多工具格式。')}</p>
              <span className="filetype">
                <FilePlus2 />
                MD / TOML
              </span>
            </button>
          </div>
        </div>
      ) : (
        <CatalogView
          manager={manager}
          created={created}
          current={filters}
          setCurrent={setFilters}
          create={(group) => newResource(initial, group)}
          importLocal={importLocal}
          edit={(a) => setDialog({ type: 'new', kind: a.kind, existing: a })}
          editLabels={(asset) => setDialog({ type: 'labels', asset })}
          assign={(ids, group) => setDialog({ type: 'assign', ids, group })}
        />
      )}
      {dialog?.type === 'labels' && <LabelEditor asset={dialog.asset} close={close} />}
      {dialog?.type === 'new' && (
        <LocalEditorModal
          close={close}
          initial={dialog.kind}
          existing={dialog.existing}
          initialGroup={dialog.group}
          onCreated={onCreated}
        />
      )}
      {dialog?.type === 'import' && <LocalImportModal close={close} initial={initial} />}
      {dialog?.type === 'assign' && (
        <AssignPicker ids={dialog.ids} group={dialog.group} close={close} />
      )}
      {manager.dialogs}
    </>
  )
}
