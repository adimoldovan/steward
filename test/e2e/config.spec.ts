import { test, expect } from '@playwright/test'
import { mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { clickMenuItem, launchApp, workspaceRow } from './launchApp.ts'

interface ConfigFile {
  workspaces: readonly { name: string; path: string }[]
}

function configDirEntries(dir: string): string[] {
  return readdirSync(dir).sort()
}

/** The auxiliary file the atomic write renames away; anything left matching this is a failed write. */
const isTempFile = (name: string): boolean => name.startsWith('.workspaces.json.')

test('Add Workspace writes the new workspace to workspaces.json, leaving no temp file behind', async () => {
  const { app, window, configDir, quitApp, close } = await launchApp()
  try {
    const configFile = join(configDir, 'workspaces.json')

    // The new folder sits directly under the fixture root; not one of the eight fixture folders.
    const newFolder = join(dirname(configDir), 'workspaces', 'new-project')
    mkdirSync(newFolder, { recursive: true })

    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
    }, newFolder)

    await clickMenuItem(app, ['File', 'Add Workspace…'])
    await expect(workspaceRow(window, 'new-project')).toBeVisible()

    const doc = JSON.parse(readFileSync(configFile, 'utf8')) as ConfigFile
    expect(doc.workspaces).toHaveLength(9)
    const added = doc.workspaces.at(-1)
    expect(added?.name).toBe('new-project')
    expect(added?.path).toBe(newFolder)

    // The write is auxiliary-file-then-rename; a rename that never happened leaves the temp file.
    // Only the temp files: selecting the new workspace spawns its sessions, and that writes
    // `active-workspaces.json` into this same directory.
    expect(configDirEntries(configDir).filter(isTempFile)).toEqual([])

    // And still nothing stray once the app has drained its own writes on the way out.
    await quitApp()
    expect(configDirEntries(configDir).filter(isTempFile)).toEqual([])
  } finally {
    await close()
  }
})

test('Rename through the sidebar writes the new name to workspaces.json', async () => {
  const { window, configDir, quitApp, close } = await launchApp()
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

    await quitApp()
    const doc = JSON.parse(readFileSync(join(configDir, 'workspaces.json'), 'utf8')) as ConfigFile
    expect(doc.workspaces.map((workspace) => workspace.name)).toContain(newName)
    expect(doc.workspaces.map((workspace) => workspace.name)).not.toContain('billing-worker')
  } finally {
    await close()
  }
})
