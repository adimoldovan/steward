import { BrowserWindow, ipcMain } from 'electron'
import { parseSessionKey } from '../shared/session.ts'
import type { SessionKey } from '../shared/session.ts'
import {
  readCollapsedGroups,
  readGitRepoIDs,
  readSplitRatio,
  readWorkspaces,
  writeCollapsedGroups,
  writeSplitRatio,
} from './configStore.ts'
import { defaultSpawn } from './pty.ts'
import { SessionManager } from './sessions.ts'

function broadcast(channel: string, ...args: unknown[]): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(channel, ...args)
  }
}

function validKey(key: unknown): key is SessionKey {
  return typeof key === 'string' && parseSessionKey(key) !== null
}

/** Returns the session manager so the app can dispose it on quit. */
export function registerHandlers(): SessionManager {
  ipcMain.handle('workspaces:read', () => readWorkspaces())
  ipcMain.handle('workspaces:gitRepos', () => readGitRepoIDs())
  ipcMain.handle('uiState:collapsedGroups', () => readCollapsedGroups())
  ipcMain.handle('uiState:setCollapsedGroups', (_event, names: unknown) =>
    writeCollapsedGroups(Array.isArray(names) ? names.filter((name): name is string => typeof name === 'string') : []),
  )
  ipcMain.handle('uiState:splitRatio', () => readSplitRatio())
  ipcMain.handle('uiState:setSplitRatio', (_event, ratio: unknown) => {
    if (typeof ratio === 'number') return writeSplitRatio(ratio)
  })

  const sessions = new SessionManager(defaultSpawn, (state) => broadcast('terminals:state', state))
  sessions.onData((key, data) => broadcast('terminals:data', key, data))
  sessions.onExit((key, exitCode) => broadcast('terminals:exit', key, exitCode))

  ipcMain.handle('terminals:open', async (_event, workspaceID: unknown) => {
    if (typeof workspaceID !== 'string') return
    // Every workspace click lands here and most of them are already warm, so the config read —
    // 35 KB, a parse and a full decode on a real config — is left to the one call that needs it.
    if (sessions.isOpen(workspaceID)) return
    const result = await readWorkspaces()
    if (!result.ok) return
    const workspace = result.workspaces.find((candidate) => candidate.id === workspaceID)
    if (workspace === undefined) return
    sessions.open(workspace, result.workspaces)
  })
  ipcMain.handle('terminals:attach', (_event, key: unknown) =>
    validKey(key) ? sessions.attach(key) : { buffered: '', alive: false },
  )
  ipcMain.on('terminals:detach', (_event, key: unknown) => {
    if (validKey(key)) sessions.detach(key)
  })
  ipcMain.handle('terminals:restart', (_event, key: unknown) => validKey(key) && sessions.restart(key))
  // The casts below are unchecked on purpose: SessionManager validates the payload and the
  // dimensions itself, so every caller is covered, not only this one.
  ipcMain.on('terminals:write', (_event, key: unknown, data: unknown) => {
    if (validKey(key)) sessions.write(key, data as string)
  })
  ipcMain.on('terminals:writeBinary', (_event, key: unknown, data: unknown) => {
    if (validKey(key)) sessions.writeBinary(key, data as string)
  })
  ipcMain.on('terminals:resize', (_event, key: unknown, cols: unknown, rows: unknown) => {
    if (validKey(key)) sessions.resize(key, cols as number, rows as number)
  })
  ipcMain.on('terminals:setForeground', (_event, workspaceID: unknown) => {
    if (typeof workspaceID === 'string' || workspaceID === null) sessions.setForeground(workspaceID)
  })

  return sessions
}
