import { contextBridge, ipcRenderer } from 'electron'
import type { IpcRendererEvent } from 'electron'
import type { ReadResult } from '../main/configStore.ts'
import type { MenuChannel } from '../main/menu.ts'
import type { SessionKey, TerminalState } from '../shared/session.ts'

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
    splitRatio: (): Promise<number> => ipcRenderer.invoke('uiState:splitRatio'),
    setSplitRatio: (ratio: number): Promise<void> => ipcRenderer.invoke('uiState:setSplitRatio', ratio),
  },
  menu: {
    on: (channel: MenuChannel, cb: () => void): (() => void) => {
      const listener = (): void => cb()
      ipcRenderer.on(channel, listener)
      return () => ipcRenderer.removeListener(channel, listener)
    },
  },
  terminals: {
    open: (workspaceID: string): Promise<void> => ipcRenderer.invoke('terminals:open', workspaceID),
    attach: (key: SessionKey): Promise<{ buffered: string; alive: boolean }> =>
      ipcRenderer.invoke('terminals:attach', key),
    /** Stops the live forwarding `attach` started. The pty keeps running. */
    detach: (key: SessionKey): void => ipcRenderer.send('terminals:detach', key),
    // send, not invoke: these run on every keystroke and every drag frame.
    write: (key: SessionKey, data: string): void => ipcRenderer.send('terminals:write', key, data),
    // Bytes, not text: the main side writes them to the pty without a utf-8 encode.
    writeBinary: (key: SessionKey, data: string): void => ipcRenderer.send('terminals:writeBinary', key, data),
    resize: (key: SessionKey, cols: number, rows: number): void =>
      ipcRenderer.send('terminals:resize', key, cols, rows),
    /** Resolves to whether the pane came back alive. */
    restart: (key: SessionKey): Promise<boolean> => ipcRenderer.invoke('terminals:restart', key),
    setForeground: (workspaceID: string | null): void =>
      ipcRenderer.send('terminals:setForeground', workspaceID),
    onData: (cb: (key: SessionKey, data: string) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, key: SessionKey, data: string): void => cb(key, data)
      ipcRenderer.on('terminals:data', listener)
      return () => ipcRenderer.removeListener('terminals:data', listener)
    },
    onExit: (cb: (key: SessionKey, exitCode: number) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, key: SessionKey, exitCode: number): void => cb(key, exitCode)
      ipcRenderer.on('terminals:exit', listener)
      return () => ipcRenderer.removeListener('terminals:exit', listener)
    },
    onState: (cb: (state: TerminalState) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, state: TerminalState): void => cb(state)
      ipcRenderer.on('terminals:state', listener)
      return () => ipcRenderer.removeListener('terminals:state', listener)
    },
  },
}

export type StewardXApi = typeof api

contextBridge.exposeInMainWorld('stewardx', api)

declare global {
  interface Window {
    stewardx: StewardXApi
  }
}
