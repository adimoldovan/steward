import { test, expect, type Locator, type Page } from '@playwright/test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchApp, workspaceRow, type FixtureWorkspace } from './launchApp.ts'

/**
 * E2e coverage for create, rename and move. Trash is deliberately
 * left to the unit tests (`test/main/fileOperations.test.ts`, `test/renderer/fileTree.test.ts`) —
 * nothing here ever touches the real Trash.
 */
const WORKSPACE = { id: 'alpha1', name: 'frontend' }

function fixtureWorkspace(workspaces: readonly FixtureWorkspace[]): FixtureWorkspace {
  const found = workspaces.find((workspace) => workspace.id === WORKSPACE.id)
  if (found === undefined) throw new Error(`The fixture no longer has a workspace ${WORKSPACE.id}`)
  return found
}

function fileRow(window: Page, pathSuffix: string): Locator {
  return window.locator(`[role="treeitem"][data-path$="${pathSuffix}"]`)
}

function nameField(window: Page): Locator {
  return window.getByRole('dialog').getByRole('textbox')
}

test('a file made with New File… can be renamed, dragged into a folder, and dragged back out to the root', async () => {
  const { window, workspaces, close } = await launchApp()
  const workspace = fixtureWorkspace(workspaces)
  mkdirSync(join(workspace.path, 'sub'))
  const tabs = window.getByRole('tablist', { name: 'Open files' }).getByRole('tab')

  try {
    await workspaceRow(window, WORKSPACE.name).click()
    const tree = window.getByRole('region', { name: 'Files', exact: true })
    await expect(tree).toBeVisible()

    await expect(fileRow(window, '/frontend/sub')).toBeVisible()
    // The empty area below the rows, not a row itself — real hit-testing, not a direct dispatch.
    const box = (await tree.boundingBox())!
    await tree.click({ button: 'right', position: { x: 10, y: box.height - 10 } })
    await window.getByRole('menuitem', { name: 'New File…' }).click()
    const field = nameField(window)
    await expect(field).toBeVisible()
    await field.fill('created.txt')
    await field.press('Enter')

    await expect(fileRow(window, '/frontend/created.txt')).toBeVisible()
    await expect(tabs.filter({ hasText: 'created.txt' })).toBeVisible()
    expect(readFileSync(join(workspace.path, 'created.txt'), 'utf8')).toBe('')
    writeFileSync(join(workspace.path, 'created.txt'), 'payload', 'utf8')

    await fileRow(window, '/frontend/created.txt').click({ button: 'right' })
    await window.getByRole('menuitem', { name: 'Rename…' }).click()
    await expect(field).toHaveValue('created.txt')
    await field.fill('moved.txt')
    await field.press('Enter')

    await expect(fileRow(window, '/frontend/moved.txt')).toBeVisible()
    await expect(fileRow(window, '/frontend/created.txt')).toHaveCount(0)
    // The old tab closed rather than following the file to its new path — the reader reopens it.
    await expect(tabs).toHaveCount(0)
    expect(readFileSync(join(workspace.path, 'moved.txt'), 'utf8')).toBe('payload')

    await fileRow(window, '/frontend/moved.txt').dragTo(fileRow(window, '/frontend/sub'))

    const nested = fileRow(window, '/sub/moved.txt')
    await expect(nested).toBeVisible()
    await expect(fileRow(window, '/frontend/moved.txt')).toHaveCount(0)
    expect(readFileSync(join(workspace.path, 'sub', 'moved.txt'), 'utf8')).toBe('payload')

    await nested.dragTo(tree, { targetPosition: { x: box.width / 2, y: box.height - 10 } })

    await expect(fileRow(window, '/frontend/moved.txt')).toBeVisible()
    await expect(fileRow(window, '/sub/moved.txt')).toHaveCount(0)
    expect(readFileSync(join(workspace.path, 'moved.txt'), 'utf8')).toBe('payload')
  } finally {
    await close()
  }
})
