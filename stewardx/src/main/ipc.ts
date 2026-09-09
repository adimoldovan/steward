import { ipcMain } from 'electron'
import { readCollapsedGroups, readWorkspaces, writeCollapsedGroups } from './configStore.ts'

export function registerHandlers(): void {
  ipcMain.handle('workspaces:read', () => readWorkspaces())
  ipcMain.handle('uiState:collapsedGroups', () => readCollapsedGroups())
  ipcMain.handle('uiState:setCollapsedGroups', (_event, names: string[]) => writeCollapsedGroups(names))
}
