import { createContext, useContext, type Dispatch, type SetStateAction } from 'react'
import type { GitInfo, Workspace } from './api'

export type Page =
  | 'library'
  | 'usage'
  | 'global'
  | 'projects'
  | 'plan'
  | 'sources'
  | 'git'
  | 'history'
  | 'settings'
export interface AppState {
  data: Workspace
  checked: Set<string>
  setChecked: Dispatch<SetStateAction<Set<string>>>
  git?: GitInfo
  gitError: string
  go: (page: Page, target?: string) => void
  target: string
  refresh: (msg?: string) => Promise<void>
  notify: (message: string) => void
}
export const HubContext = createContext<AppState | null>(null)
export function useHub() {
  return useContext(HubContext)!
}
