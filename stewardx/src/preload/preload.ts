import { contextBridge, ipcRenderer } from 'electron'
import type { ReadResult } from '../main/configStore.ts'

/** The whole privileged surface the renderer can see. It grows one method at a time. */
const api = {
  versions: {
    electron: process.versions.electron,
    node: process.versions.node,
    chrome: process.versions.chrome,
  },
  workspaces: {
    read: (): Promise<ReadResult> => ipcRenderer.invoke('workspaces:read'),
    gitRepos: (): Promise<string[]> => ipcRenderer.invoke('workspaces:gitRepos'),
  },
  uiState: {
    collapsedGroups: (): Promise<string[]> => ipcRenderer.invoke('uiState:collapsedGroups'),
    setCollapsedGroups: (names: string[]): Promise<void> =>
      ipcRenderer.invoke('uiState:setCollapsedGroups', names),
  },
}

export type StewardXApi = typeof api

contextBridge.exposeInMainWorld('stewardx', api)

declare global {
  interface Window {
    stewardx: StewardXApi
  }
}
