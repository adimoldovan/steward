import { test, expect } from '@playwright/test'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { clickMenuItem, launchApp, workspaceRow } from './launchApp.ts'

interface StewardXFile {
  workspaces: readonly { name: string }[]
}

test('Add Workspace writes only StewardX’s own file, never Steward’s', async () => {
  const { app, window, stewardConfigDir, configDir, stewardWorkspacesBytes, close } = await launchApp()
  try {
    const stewardFile = join(stewardConfigDir, 'workspaces.json')
    const configFile = join(configDir, 'workspaces.json')
    // Captured before the app ever launches, not read back now: a write made during startup
    // (e.g. `ensureStewardXConfig`'s fork-from-Steward) would already be baked into a post-launch read.
    const before = stewardWorkspacesBytes

    // Both config dirs sit directly under the fixture root; not one of the eight fixture folders.
    const root = dirname(stewardConfigDir)
    const newFolder = join(root, 'workspaces', 'new-project')
    mkdirSync(newFolder, { recursive: true })

    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
    }, newFolder)

    await clickMenuItem(app, ['File', 'Add Workspace…'])
    await expect(workspaceRow(window, 'new-project')).toBeVisible()

    const after = readFileSync(stewardFile)
    expect(after.equals(before)).toBe(true)

    const stewardxDoc = JSON.parse(readFileSync(configFile, 'utf8')) as StewardXFile
    expect(stewardxDoc.workspaces).toHaveLength(9)
    expect(stewardxDoc.workspaces.at(-1)?.name).toBe('new-project')
  } finally {
    await close()
  }
})

test('Rename through the sidebar writes only StewardX’s own file, never Steward’s', async () => {
  const { window, stewardConfigDir, stewardWorkspacesBytes, close } = await launchApp()
  try {
    const stewardFile = join(stewardConfigDir, 'workspaces.json')
    const before = stewardWorkspacesBytes

    // No fixture row is named this, so the wait below cannot pass against the wrong row.
    const newName = 'renamed-via-e2e'
    await workspaceRow(window, 'billing-worker').click({ button: 'right' })
    const menu = window.locator('.file-tree-menu__item')
    await menu.filter({ hasText: 'Rename…' }).click()

    const field = window.locator('.name-prompt__field')
    await field.fill(newName)
    await field.press('Enter')

    await expect(workspaceRow(window, newName)).toBeVisible()

    const after = readFileSync(stewardFile)
    expect(after.equals(before)).toBe(true)
  } finally {
    await close()
  }
})
