import { ipcMain } from 'electron'
import { readCollapsedGroups, readGitRepoIDs, readWorkspaces, writeCollapsedGroups } from './configStore.ts'

export function registerHandlers(): void {
  ipcMain.handle('workspaces:read', () => readWorkspaces())
  ipcMain.handle('workspaces:gitRepos', () => readGitRepoIDs())
  ipcMain.handle('uiState:collapsedGroups', () => readCollapsedGroups())
  ipcMain.handle('uiState:setCollapsedGroups', (_event, names: unknown) =>
    writeCollapsedGroups(Array.isArray(names) ? names.filter((name): name is string => typeof name === 'string') : []),
  )
}
