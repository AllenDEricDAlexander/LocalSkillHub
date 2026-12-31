import { createContext, useContext, useState, type Dispatch, type SetStateAction } from 'react'
import type { GitInfo, Workspace } from '../platform/api'

export type Page =
  | 'library'
  | 'mcp'
  | 'plugins'
  | 'prompts'
  | 'usage'
  | 'hooks'
  | 'global'
  | 'projects'
  | 'git'
  | 'history'
  | 'settings'
export interface AppState {
  data: Workspace
  checked: Set<string>
  setChecked: Dispatch<SetStateAction<Set<string>>>
  git?: GitInfo
  gitError: string
  go: (page: Page, target?: string, tool?: string) => void
  setBeforeNavigate?: (guard: (() => boolean) | undefined) => void
  preferredTool?: string
  target: string
  refresh: (msg?: string) => Promise<Workspace | undefined>
  notify: (message: string) => void
}
export const HubContext = createContext<AppState | null>(null)
export function useHub() {
  return useContext(HubContext)!
}

export function storageGet(key: string): string | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}

export function storageSet(key: string, value: string | null) {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return
    if (value === null) window.localStorage.removeItem(key)
    else window.localStorage.setItem(key, value)
  } catch {
    // Ignore storage quota or sandbox errors
  }
}

export function readStoredSet(key: string): Set<string> {
  const raw = storageGet(key)
  if (!raw) return new Set()
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed)
      ? new Set(parsed.filter((item): item is string => typeof item === 'string'))
      : new Set()
  } catch {
    return new Set()
  }
}

export function writeStoredSet(key: string, value: Set<string>) {
  storageSet(key, value.size ? JSON.stringify([...value]) : null)
}

export function usePersistedSet(
  key: string,
): [Set<string>, (updater: Set<string> | ((previous: Set<string>) => Set<string>)) => void] {
  const [byKey, setByKey] = useState<Record<string, Set<string>>>(() => ({
    [key]: readStoredSet(key),
  }))
  const current = byKey[key] ?? readStoredSet(key)
  function update(updater: Set<string> | ((previous: Set<string>) => Set<string>)) {
    setByKey((previousMap) => {
      const previous = previousMap[key] ?? readStoredSet(key)
      const next = typeof updater === 'function' ? updater(previous) : updater
      writeStoredSet(key, next)
      return { ...previousMap, [key]: next }
    })
  }
  return [current, update]
}
