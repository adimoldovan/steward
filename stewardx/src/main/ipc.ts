import { BrowserWindow, ipcMain } from 'electron'
import { parseSessionKey } from '../shared/session.ts'
import type { SessionKey } from '../shared/session.ts'
import { readCollapsedGroups, readGitRepoIDs, readWorkspaces, writeCollapsedGroups } from './configStore.ts'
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

function validDimension(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

/** Returns the session manager so the app can dispose it on quit. */
export function registerHandlers(): SessionManager {
  ipcMain.handle('workspaces:read', () => readWorkspaces())
  ipcMain.handle('workspaces:gitRepos', () => readGitRepoIDs())
  ipcMain.handle('uiState:collapsedGroups', () => readCollapsedGroups())
  ipcMain.handle('uiState:setCollapsedGroups', (_event, names: unknown) =>
    writeCollapsedGroups(Array.isArray(names) ? names.filter((name): name is string => typeof name === 'string') : []),
  )

  const sessions = new SessionManager(defaultSpawn, (state) => broadcast('terminals:state', state))
  sessions.onData((key, data) => broadcast('terminals:data', key, data))
  sessions.onExit((key, exitCode) => broadcast('terminals:exit', key, exitCode))

  ipcMain.handle('terminals:open', async (_event, workspaceID: unknown) => {
    if (typeof workspaceID !== 'string') return
    const result = await readWorkspaces()
    if (!result.ok) return
    const workspace = result.workspaces.find((candidate) => candidate.id === workspaceID)
    if (workspace === undefined) return
    sessions.open(workspace)
  })
  ipcMain.handle('terminals:attach', (_event, key: unknown) =>
    validKey(key) ? sessions.attach(key) : { buffered: '', alive: false },
  )
  ipcMain.handle('terminals:restart', (_event, key: unknown) => {
    if (validKey(key)) sessions.restart(key)
  })
  ipcMain.on('terminals:write', (_event, key: unknown, data: unknown) => {
    if (validKey(key) && typeof data === 'string') sessions.write(key, data)
  })
  ipcMain.on('terminals:resize', (_event, key: unknown, cols: unknown, rows: unknown) => {
    if (validKey(key) && validDimension(cols) && validDimension(rows)) sessions.resize(key, cols, rows)
  })
  ipcMain.on('terminals:setForeground', (_event, workspaceID: unknown) => {
    if (typeof workspaceID === 'string' || workspaceID === null) sessions.setForeground(workspaceID)
  })

  return sessions
}
