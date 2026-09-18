import { test, expect } from '@playwright/test'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { clickMenuItem, expectDirectoryUnchanged, launchApp, workspaceRow } from './launchApp.ts'

interface StewardXFile {
  workspaces: readonly { name: string; path: string }[]
}

test('Add Workspace writes only StewardX’s own file, never Steward’s directory', async () => {
  const { app, window, stewardConfigDir, configDir, stewardConfigSnapshot, quitApp, close } = await launchApp()
  try {
    const configFile = join(configDir, 'workspaces.json')

    // Both config dirs sit directly under the fixture root; not one of the eight fixture folders.
    const root = dirname(stewardConfigDir)
    const newFolder = join(root, 'workspaces', 'new-project')
    mkdirSync(newFolder, { recursive: true })

    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
    }, newFolder)

    await clickMenuItem(app, ['File', 'Add Workspace…'])
    await expect(workspaceRow(window, 'new-project')).toBeVisible()

    expectDirectoryUnchanged(stewardConfigDir, stewardConfigSnapshot, 'after Add Workspace')

    const stewardxDoc = JSON.parse(readFileSync(configFile, 'utf8')) as StewardXFile
    expect(stewardxDoc.workspaces).toHaveLength(9)
    const added = stewardxDoc.workspaces.at(-1)
    expect(added?.name).toBe('new-project')
    expect(added?.path).toBe(newFolder)

    // Steward's directory has to stay untouched through shutdown too, not just through the click.
    await quitApp()
    expectDirectoryUnchanged(stewardConfigDir, stewardConfigSnapshot, 'after quitting')
  } finally {
    await close()
  }
})

test('Rename through the sidebar writes only StewardX’s own file, never Steward’s directory', async () => {
  const { window, stewardConfigDir, stewardConfigSnapshot, quitApp, close } = await launchApp()
  try {
    // No fixture row is named this, so the wait below cannot pass against the wrong row.
    const newName = 'renamed-via-e2e'
    await workspaceRow(window, 'billing-worker').click({ button: 'right' })
    const menu = window.locator('.file-tree-menu__item')
    await menu.filter({ hasText: 'Rename…' }).click()

    const field = window.locator('.name-prompt__field')
    await field.fill(newName)
    await field.press('Enter')

    await expect(workspaceRow(window, newName)).toBeVisible()

    expectDirectoryUnchanged(stewardConfigDir, stewardConfigSnapshot, 'after Rename')

    await quitApp()
    expectDirectoryUnchanged(stewardConfigDir, stewardConfigSnapshot, 'after quitting')
  } finally {
    await close()
  }
})
