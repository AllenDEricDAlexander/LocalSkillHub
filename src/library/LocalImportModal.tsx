import { useState } from 'react'
import { FolderOpen } from 'lucide-react'
import { hub, errorText, kindNames, toolNames, tools, supportsKind, type Asset, type Candidate, type Kind, type Tool } from '../platform/api'
import { useHub } from '../app/state'
import { useT } from '../i18n'
import { autoSyncSubscribedAssets } from '../assignments/assignmentModel'
import { Alert, DialogButtons, Modal, PathField, Select, useTask } from '../components/ui'
import { globalResourcePath } from '../platform/toolPaths'
import { GroupField, MetaFields, metadata } from './LocalEditorModal'

export function LocalImportModal({ close, initial }: { close: () => void; initial: Kind }) {
  const t = useT()
  const { data, refresh } = useHub()
  const { busy, error, run, setError } = useTask()
  const [kind, setKind] = useState<Kind>(initial)
  const [shortcut, setShortcut] = useState<Tool>('codex')
  const [folder, setFolder] = useState('')
  const [group, setGroup] = useState('')
  const [category, setCategory] = useState('')
  const [tags, setTags] = useState('')
  const [items, setItems] = useState<Candidate[]>()
  const [selected, setSelected] = useState<Record<string, string>>({})
  const [progress, setProgress] = useState('')
  const clear = () => {
    setItems(undefined)
    setError('')
    setSelected({})
  }
  const defaultPath = globalResourcePath(data.homes[shortcut] ?? '', kind, data.platform, shortcut)
  function change(path: string) {
    clear()
    setFolder(path)
  }
  function scan() {
    clear()
    return run(async () => {
      const found = await hub<Candidate[]>('scan', { path: folder, kind })
      setItems(found)
      if (found.length === 1 && !found[0].error) setSelected({ [found[0].path]: found[0].name })
    })
  }
  const amount = Object.keys(selected).length
  const submit = () =>
    run(async () => {
      const errors: string[] = [],
        failed: Record<string, string> = {}
      const importedIds: string[] = []
      let i = 0
      for (const [path, slug] of Object.entries(selected)) {
        setProgress(t('正在导入 {current} / {total}', { current: ++i, total: amount }))
        try {
          const imported = await hub<Asset>('import_asset', {
            path,
            kind,
            slug,
            group: group.trim(),
            category: category.trim() || '未分类',
            tags: metadata(tags),
          })
          importedIds.push(imported.id)
        } catch (err) {
          errors.push(slug + ' · ' + errorText(err))
          failed[path] = slug
        }
      }
      setProgress('')
      const baseMsg = t('成功导入 {count} 项资源', { count: amount - errors.length })
      const latest = await refresh(baseMsg)
      const autoLinked = await autoSyncSubscribedAssets(latest, importedIds)
      if (autoLinked > 0) {
        await refresh(t('{baseMsg}，并自动纳入同步 {count} 项本机链接', { baseMsg, count: autoLinked }))
      }
      if (errors.length) {
        setError(errors.join('\n'))
        setItems(items?.filter((item) => item.path in failed))
        setSelected(failed)
      } else close()
    })
  const available = items?.filter((i) => !i.error) || []
  return (
    <Modal wide title={t('导入本地资源')} close={close} locked={busy}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void (items ? submit() : scan())
        }}
      >
        <div className="modal-body">
          <div className="segments">
            {(['skill', 'subagent'] as const).map((k) => (
              <button
                type="button"
                disabled={busy}
                key={k}
                aria-pressed={kind === k}
                onClick={() => {
                  setKind(k)
                  if (!supportsKind(shortcut, k)) setShortcut('codex')
                  change('')
                }}
              >
                {kindNames[k]}
              </button>
            ))}
          </div>
          <PathField
            label={t('本机路径')}
            required
            disabled={busy}
            value={folder}
            onChange={change}
            autoFocus
            allowToml={kind === 'subagent'}
            placeholder={
              kind === 'skill'
                ? t('选择 Skill 文件夹或其上级目录')
                : t('选择 TOML 或 Markdown (.md) 文件或其上级目录')
            }
          />
          <div className="shortcuts">
            <small>{t('快捷填入')}</small>
            <Select
              label={t('选择工具默认导入位置')}
              value={shortcut}
              onChange={(tool) => setShortcut(tool as Tool)}
              disabled={busy}
            >
              {tools
                .filter((tool) => supportsKind(tool, kind))
                .map((tool) => (
                  <option key={tool} value={tool}>
                    {toolNames[tool]}
                    {data.homes[tool] ? '' : t('（待配置）')}
                  </option>
                ))}
            </Select>
            <button type="button" disabled={busy || !defaultPath} onClick={() => change(defaultPath)}>
              <FolderOpen />
              {t('填入全局目录')}
            </button>
          </div>
          {items && items.length > 0 && (
            <>
              <div className="row">
                <strong>{t('找到 {count} 项', { count: items.length })}</strong>
                <button
                  type="button"
                  className="link"
                  disabled={busy}
                  onClick={() =>
                    setSelected(
                      amount === available.length
                        ? {}
                        : Object.fromEntries(available.map((a) => [a.path, a.name])),
                    )
                  }
                >
                  {amount === available.length ? t('取消全选') : t('全选可导入项')}
                </button>
              </div>
              <div className="candidate-list">
                {items.map((item) => (
                  <div className="candidate" key={item.path}>
                    <label>
                      <input
                        type="checkbox"
                        disabled={busy || !!item.error}
                        checked={item.path in selected}
                        onChange={() => {
                          const next = { ...selected }
                          if (item.path in next) delete next[item.path]
                          else next[item.path] = item.name
                          setSelected(next)
                        }}
                      />
                      <span>
                        {item.name}
                        <small title={item.path}>{item.error || item.path}</small>
                      </span>
                    </label>
                    {item.path in selected && (
                      <input
                        aria-label={t('{name} 资源 ID', { name: item.name })}
                        required
                        maxLength={64}
                        disabled={busy}
                        value={selected[item.path]}
                        onChange={(e) => setSelected({ ...selected, [item.path]: e.target.value })}
                      />
                    )}
                  </div>
                ))}
              </div>
              <MetaFields {...{ category, setCategory, tags, setTags }} />
              <GroupField value={group} set={setGroup} />
            </>
          )}
          {items?.length === 0 && (
            <Alert>{t('没有找到 {kind}。请检查路径和所选类型。', { kind: kindNames[kind] })}</Alert>
          )}
          <span className="form-hint">
            {t('只扫描指定位置。导入后原件保持不变，在全局分配或项目管理中同步时可确认接管。')}
          </span>
          <Alert>{error}</Alert>
        </div>
        <DialogButtons
          close={close}
          busy={busy}
          disabled={items ? !amount : !folder.trim()}
          action={progress || (items ? t('导入所选 ({count})', { count: amount }) : t('扫描资源'))}
        />
      </form>
    </Modal>
  )
}

