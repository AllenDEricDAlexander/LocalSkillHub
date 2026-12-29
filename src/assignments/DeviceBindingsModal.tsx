import { useEffect, useMemo, useState } from 'react'
import { Cpu, Folder, FolderOpen, LoaderCircle, Save } from 'lucide-react'
import { assignedIds, hub, pickPath, tools, type ActionResult, type DeviceProfile } from '../platform/api'
import { useHub } from '../app/state'
import { Alert, Empty, Modal, useTask } from '../components/ui'

export type DevicePathReference = {
  deviceId: string
  deviceName: string
  platform: string
  mac: string
  path: string
}

export function getOtherDeviceProjectRefs(
  projectId: string,
  devices?: DeviceProfile[],
  excludeDeviceId?: string,
): DevicePathReference[] {
  if (!devices?.length || !projectId) return []
  const refs: DevicePathReference[] = []
  for (const dev of devices) {
    if (excludeDeviceId ? dev.id === excludeDeviceId : dev.is_current) continue
    const bound = dev.projects?.[projectId]?.trim()
    if (bound) {
      refs.push({
        deviceId: dev.id,
        deviceName: dev.name || dev.id,
        platform: dev.platform,
        mac: dev.mac,
        path: bound,
      })
    }
  }
  return refs
}

export function formatOtherDeviceRef(ref: DevicePathReference) {
  return `其他设备路径参考: ${ref.deviceName} (${ref.platform}): ${ref.path}`
}

export function DeviceBindingsModal({ close }: { close: () => void }) {
  const { data, refresh } = useHub()
  const { busy, error, run } = useTask()
  const projects = useMemo(() => data.targets.slice(1), [data.targets])
  const devices = useMemo<DeviceProfile[]>(() => {
    if (data.devices && data.devices.length > 0) return data.devices
    return data.current_device ? [data.current_device] : []
  }, [data.devices, data.current_device])

  const [selectedId, setSelectedId] = useState<string>(
    () => devices.find((d) => d.is_current)?.id ?? devices[0]?.id ?? '',
  )
  const selectedDevice = useMemo(
    () => devices.find((d) => d.id === selectedId) ?? devices[0],
    [devices, selectedId],
  )

  function buildDeviceProjectMap(dev: DeviceProfile | undefined): Record<string, string> {
    const out: Record<string, string> = {}
    if (!dev) return out
    for (const p of projects) {
      const explicit = dev.projects?.[p.id]
      out[p.id] = explicit !== undefined ? explicit : dev.is_current ? p.path || '' : ''
    }
    return out
  }

  const [draftName, setDraftName] = useState<string>(() => selectedDevice?.name || '')
  const [draftProjects, setDraftProjects] = useState<Record<string, string>>(() =>
    buildDeviceProjectMap(selectedDevice),
  )
  const [confirmRemoveId, setConfirmRemoveId] = useState<string>()

  useEffect(() => {
    if (!selectedDevice) return
    setDraftName(selectedDevice.name || '')
    setDraftProjects(buildDeviceProjectMap(selectedDevice))
    setConfirmRemoveId(undefined)
  }, [selectedDevice?.id, data.revision])

  const baselineProjects = useMemo(
    () => buildDeviceProjectMap(selectedDevice),
    [selectedDevice, projects],
  )
  const isDirty = useMemo(() => {
    if (!selectedDevice) return false
    if ((draftName.trim() || selectedDevice.id) !== (selectedDevice.name || selectedDevice.id)) {
      return true
    }
    return projects.some(
      (p) => (draftProjects[p.id] ?? '').trim() !== (baselineProjects[p.id] ?? '').trim(),
    )
  }, [selectedDevice, draftName, draftProjects, baselineProjects, projects])

  function handleClose() {
    if (busy) return
    close()
  }

  function handlePickProjectFolder(projectId: string) {
    if (busy) return
    void run(async () => {
      const picked = await pickPath('folder')
      if (picked !== null) {
        setDraftProjects((prev) => ({ ...prev, [projectId]: picked }))
      }
    })
  }

  function handleScanAllFromParent() {
    if (busy) return
    void run(async () => {
      const parentDir = await pickPath('folder')
      if (!parentDir) return
      const res = await hub<{ matched: Record<string, string>; applied: number }>(
        'device_scan_projects',
        { parent_dir: parentDir },
      )
      const matched = res?.matched || {}
      const matchedCount = Object.keys(matched).length
      if (matchedCount > 0) {
        setDraftProjects((prev) => ({ ...prev, ...matched }))
      }
      const latest = await refresh()
      let synced = res?.applied || 0
      if (synced === 0 && matchedCount > 0 && latest) {
        const hasAdopt = latest.plan.some((r) => r.action === 'adopt')
        const safeRows = latest.plan.filter(
          (r) => r.action === 'create' || r.action === 'relink' || r.action === 'remove',
        )
        if (safeRows.length > 0 && !hasAdopt) {
          const applyRes = await hub<ActionResult>('apply', {
            revision: latest.revision,
            keys: safeRows.map((r) => r.key),
          })
          synced = applyRes.applied
        }
      }
      if (matchedCount === 0) {
        await refresh('所选父目录下未找到匹配的项目文件夹')
      } else if (synced > 0) {
        await refresh(`已自动匹配 ${matchedCount} 个项目目录，并自动同步 ${synced} 条软连接`)
      } else {
        await refresh(`已自动匹配 ${matchedCount} 个项目目录`)
      }
    })
  }

  function handleRemoveOldDevice(deviceId: string) {
    if (busy) return
    void run(async () => {
      await hub('device_remove', { device_id: deviceId })
      setConfirmRemoveId(undefined)
      if (selectedId === deviceId) {
        const fallback =
          devices.find((d) => d.is_current)?.id ??
          devices.find((d) => d.id !== deviceId)?.id ??
          ''
        setSelectedId(fallback)
      }
      await refresh('已移除旧设备路径记录')
    })
  }

  return (
    <Modal wide title="多设备 MAC 路径绑定与自动同步" close={handleClose} locked={busy}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          if (!selectedDevice || busy) return
          void run(async () => {
            const payloadProjects: Record<string, string> = {}
            for (const [k, v] of Object.entries(selectedDevice.projects || {})) {
              if (!projects.some((p) => p.id === k) && v?.trim()) {
                payloadProjects[k] = v.trim()
              }
            }
            for (const p of projects) {
              payloadProjects[p.id] = (draftProjects[p.id] ?? '').trim()
            }
            const saveRes = await hub<{ applied?: number }>('device_save', {
              device_id: selectedDevice.id,
              name: draftName.trim() || selectedDevice.name || selectedDevice.id,
              projects: payloadProjects,
            })
            if ((saveRes?.applied || 0) > 0) {
              await refresh(`已保存设备路径绑定，并自动同步 ${saveRes.applied} 条软连接`)
              return
            }
            const latest = await refresh()
            if (selectedDevice.is_current && latest) {
              const hasAdopt = latest.plan.some((r) => r.action === 'adopt')
              const safeRows = latest.plan.filter(
                (r) => r.action === 'create' || r.action === 'relink' || r.action === 'remove',
              )
              if (safeRows.length > 0 && !hasAdopt) {
                const applyRes = await hub<ActionResult>('apply', {
                  revision: latest.revision,
                  keys: safeRows.map((r) => r.key),
                })
                if (applyRes.applied > 0) {
                  await refresh(`已保存设备路径绑定，并自动同步 ${applyRes.applied} 条软连接`)
                  return
                }
              }
            }
            await refresh('已保存多设备 MAC 路径绑定')
          })
        }}
      >
        <div className="modal-body wb-device-modal">
          <div className="wb-device-layout">
            {/* Left Rail (~250px): Synced Devices from targets/devices.toml */}
            <aside className="wb-device-rail" aria-label="已同步设备列表">
              <div className="wb-device-rail-head">
                <span>已记录设备 ({devices.length})</span>
                <code>targets/devices.toml</code>
              </div>
              <div className="wb-device-rail-list" role="group" aria-label="选择设备">
                {devices.map((dev) => {
                  const isActive = selectedDevice?.id === dev.id
                  const boundCount = projects.filter((p) => {
                    const val =
                      dev.id === selectedDevice?.id
                        ? draftProjects[p.id]
                        : (dev.projects?.[p.id] ?? (dev.is_current ? p.path || '' : ''))
                    return Boolean(val?.trim())
                  }).length
                  const confirming = confirmRemoveId === dev.id
                  return (
                    <div
                      key={dev.id}
                      className={
                        'wb-device-card' +
                        (isActive ? ' is-selected' : '') +
                        (dev.is_current ? ' is-current' : '')
                      }
                    >
                      <button
                        type="button"
                        className="wb-device-card-btn"
                        aria-pressed={isActive}
                        disabled={busy}
                        onClick={() => setSelectedId(dev.id)}
                      >
                        <span className="wb-device-card-top">
                          <strong className="wb-device-card-name">{dev.name || dev.id}</strong>
                          {dev.is_current && (
                            <span className="wb-device-badge current">当前本机</span>
                          )}
                        </span>
                        <span className="wb-device-card-mid">
                          <span className="wb-device-badge">{dev.platform}</span>
                          <code className="wb-device-card-mac">{dev.mac}</code>
                        </span>
                        <span className="wb-device-card-foot">
                          已绑定 {boundCount} / {projects.length} 个项目
                        </span>
                      </button>

                      {!dev.is_current && (
                        <div className="wb-device-card-remove">
                          {confirming ? (
                            <>
                              <span>确认移除该设备？</span>
                              <button
                                type="button"
                                className="link danger-text"
                                disabled={busy}
                                onClick={() => handleRemoveOldDevice(dev.id)}
                              >
                                确认移除
                              </button>
                              <button
                                type="button"
                                className="link"
                                disabled={busy}
                                onClick={() => setConfirmRemoveId(undefined)}
                              >
                                取消
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="link danger-text"
                              disabled={busy}
                              onClick={() => setConfirmRemoveId(dev.id)}
                            >
                              移除设备
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            </aside>

            {/* Right Panel: Selected Device Inspector */}
            <div className="wb-device-inspector">
              {selectedDevice ? (
                <>
                  <div className="wb-device-identity-bar">
                    <label className="wb-device-field-name">
                      <span>设备名称</span>
                      <input
                        value={draftName}
                        maxLength={64}
                        disabled={busy}
                        onChange={(e) => setDraftName(e.target.value)}
                        placeholder={selectedDevice.id}
                      />
                    </label>
                    <div className="wb-device-field-ro">
                      <span>硬件 MAC</span>
                      <div
                        className="wb-device-mac-readout"
                        title={
                          (selectedDevice.macs?.length || 0) > 1
                            ? `已绑定本机 ${selectedDevice.macs.length} 个物理网卡 MAC（Wi-Fi 与有线扩展坞切换均自动匹配）：${selectedDevice.macs.join('、')}`
                            : `物理硬件 MAC 地址：${selectedDevice.mac}`
                        }
                      >
                        <code>{selectedDevice.mac}</code>
                        {(selectedDevice.macs?.length || 0) > 1 && (
                          <span className="wb-device-badge">
                            +{selectedDevice.macs.length - 1} 网卡
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="wb-device-field-ro is-platform">
                      <span>系统平台</span>
                      <div className="wb-device-platform-readout">
                        <span className="wb-device-badge">{selectedDevice.platform}</span>
                      </div>
                    </div>
                  </div>

                  {selectedDevice.is_current && projects.length > 0 && (
                    <div className="wb-device-scan-bar">
                      <span className="wb-device-scan-hint">
                        换设备或迁移项目文件夹后，可选择公共父目录一键匹配全部同名项目并同步软连接。
                      </span>
                      <button
                        type="button"
                        className="compact wb-batch-match-btn"
                        disabled={busy}
                        onClick={handleScanAllFromParent}
                      >
                        <FolderOpen />
                        选择父目录自动匹配全部项目
                      </button>
                    </div>
                  )}

                  <div className="wb-device-proj-scroll">
                    {projects.length === 0 ? (
                      <Empty
                        icon={<Folder />}
                        title="暂无项目可绑定"
                        description="先新建项目后，即可在此按每台设备的硬件 MAC 记录独立项目目录并自动同步。"
                      />
                    ) : (
                      <div className="wb-device-proj-table" role="table" aria-label="设备项目路径绑定">
                        <div className="wb-device-proj-head" role="row">
                          <span role="columnheader">项目</span>
                          <span role="columnheader">
                            此设备上的项目路径（{selectedDevice.platform}）
                          </span>
                        </div>
                        {projects.map((p) => {
                          const val = draftProjects[p.id] ?? ''
                          const uniqueCount = new Set(
                            tools.flatMap((t) => assignedIds(p.assignments, t)),
                          ).size
                          const otherRefs = getOtherDeviceProjectRefs(
                            p.id,
                            devices,
                            selectedDevice.id,
                          )
                          const placeholder =
                            selectedDevice.platform === 'Windows'
                              ? `C:\\Projects\\${p.id}`
                              : `~/Projects/${p.id}`
                          return (
                            <div className="wb-device-proj-row" role="row" key={p.id}>
                              <div className="wb-device-proj-meta" role="cell">
                                <div className="wb-device-proj-title">
                                  <strong>{p.name}</strong>
                                  {p.name !== p.id && <code>{p.id}</code>}
                                </div>
                                <small className="tabular">已分配 {uniqueCount} 项资源</small>
                              </div>
                              <div className="wb-device-proj-input-cell" role="cell">
                                <div className="wb-device-path-control">
                                  <input
                                    value={val}
                                    disabled={busy}
                                    spellCheck={false}
                                    autoComplete="off"
                                    dir="ltr"
                                    aria-label={`${selectedDevice.name || selectedDevice.id} · ${p.name} 路径`}
                                    placeholder={placeholder}
                                    onChange={(e) =>
                                      setDraftProjects((prev) => ({
                                        ...prev,
                                        [p.id]: e.target.value,
                                      }))
                                    }
                                  />
                                  {selectedDevice.is_current && (
                                    <button
                                      type="button"
                                      className="compact"
                                      disabled={busy}
                                      onClick={() => handlePickProjectFolder(p.id)}
                                      aria-label={`${p.name} · 选择目录`}
                                    >
                                      <FolderOpen />
                                      选择目录
                                    </button>
                                  )}
                                </div>
                                {!val.trim() && otherRefs.length > 0 && (
                                  <small
                                    className="wb-other-device-ref"
                                    title={formatOtherDeviceRef(otherRefs[0])}
                                  >
                                    {formatOtherDeviceRef(otherRefs[0])}
                                  </small>
                                )}
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                </>
              ) : (
                <Empty
                  icon={<Cpu />}
                  title="未检测到设备记录"
                  description="当前工作区尚未读取到硬件 MAC 设备档案。"
                />
              )}
            </div>
          </div>
          {error && (
            <div className="wb-device-modal-alert">
              <Alert>{error}</Alert>
            </div>
          )}
        </div>
        <footer className="actions wb-device-modal-footer">
          {isDirty && <span className="wb-dirty-summary">有未保存的设备路径修改</span>}
          <button type="button" disabled={busy} onClick={handleClose}>
            关闭
          </button>
          <button type="submit" className="primary" disabled={busy || !selectedDevice}>
            {busy ? <LoaderCircle className="spin" /> : <Save />}
            保存绑定并自动同步
          </button>
        </footer>
      </form>
    </Modal>
  )
}

