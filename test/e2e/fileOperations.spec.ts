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

test('New File… from the tree background creates the file and opens it in the preview tab', async () => {
  const { window, workspaces, close } = await launchApp()
  const workspace = fixtureWorkspace(workspaces)

  try {
    await workspaceRow(window, WORKSPACE.name).click()
    const tree = window.getByRole('region', { name: 'Files', exact: true })
    await expect(tree).toBeVisible()

    await tree.click({ button: 'right', position: { x: 10, y: 10 } })
    await window.getByRole('menuitem', { name: 'New File…' }).click()
    const field = nameField(window)
    await expect(field).toBeVisible()
    await field.fill('created.txt')
    await field.press('Enter')

    await expect(fileRow(window, '/created.txt')).toBeVisible()
    await expect(window.getByRole('tablist', { name: 'Open files' }).getByRole('tab', { name: 'created.txt' })).toBeVisible()
    expect(readFileSync(join(workspace.path, 'created.txt'), 'utf8')).toBe('')
  } finally {
    await close()
  }
})

test('Rename… moves the file on disk, updates the row, and closes its open tab', async () => {
  const { window, workspaces, close } = await launchApp()
  const workspace = fixtureWorkspace(workspaces)
  writeFileSync(join(workspace.path, 'before.txt'), 'hello', 'utf8')

  try {
    await workspaceRow(window, WORKSPACE.name).click()
    const row = fileRow(window, '/before.txt')
    await expect(row).toBeVisible()
    await row.getByText('before.txt', { exact: true }).click()
    await expect(window.getByRole('tablist', { name: 'Open files' }).getByRole('tab', { name: 'before.txt' })).toBeVisible()

    await row.click({ button: 'right' })
    await window.getByRole('menuitem', { name: 'Rename…' }).click()
    const field = nameField(window)
    await expect(field).toHaveValue('before.txt')
    await field.fill('after.txt')
    await field.press('Enter')

    await expect(fileRow(window, '/after.txt')).toBeVisible()
    await expect(fileRow(window, '/before.txt')).toHaveCount(0)
    // The old tab closed rather than following the file to its new path — the reader reopens it.
    await expect(window.getByRole('tablist', { name: 'Open files' }).getByRole('tab')).toHaveCount(0)
    expect(readFileSync(join(workspace.path, 'after.txt'), 'utf8')).toBe('hello')
  } finally {
    await close()
  }
})

test('dragging a file onto a folder row moves it on disk', async () => {
  const { window, workspaces, close } = await launchApp()
  const workspace = fixtureWorkspace(workspaces)
  mkdirSync(join(workspace.path, 'sub'))
  writeFileSync(join(workspace.path, 'dragme.txt'), 'payload', 'utf8')

  try {
    await workspaceRow(window, WORKSPACE.name).click()
    const sourceRow = fileRow(window, '/frontend/dragme.txt')
    const folderRow = fileRow(window, '/frontend/sub')
    await expect(sourceRow).toBeVisible()
    await expect(folderRow).toBeVisible()

    await sourceRow.dragTo(folderRow)

    await expect(fileRow(window, '/sub/dragme.txt')).toBeVisible()
    await expect(fileRow(window, '/frontend/dragme.txt')).toHaveCount(0)
    expect(readFileSync(join(workspace.path, 'sub', 'dragme.txt'), 'utf8')).toBe('payload')
  } finally {
    await close()
  }
})

test('dragging a file from inside a folder onto the tree background moves it to the workspace root', async () => {
  const { window, workspaces, close } = await launchApp()
  const workspace = fixtureWorkspace(workspaces)
  mkdirSync(join(workspace.path, 'sub'))
  writeFileSync(join(workspace.path, 'sub', 'nested.txt'), 'payload', 'utf8')

  try {
    await workspaceRow(window, WORKSPACE.name).click()
    const folderRow = fileRow(window, '/frontend/sub')
    await expect(folderRow).toBeVisible()
    await folderRow.locator('[data-twisty="toggle"]').click()

    const sourceRow = fileRow(window, '/sub/nested.txt')
    await expect(sourceRow).toBeVisible()

    // The empty area below the rows, not a row itself — real hit-testing, not a direct dispatch.
    const tree = window.getByRole('region', { name: 'Files', exact: true })
    const box = (await tree.boundingBox())!
    await sourceRow.dragTo(tree, { targetPosition: { x: box.width / 2, y: box.height - 10 } })

    await expect(fileRow(window, '/frontend/nested.txt')).toBeVisible()
    await expect(fileRow(window, '/sub/nested.txt')).toHaveCount(0)
    expect(readFileSync(join(workspace.path, 'nested.txt'), 'utf8')).toBe('payload')
  } finally {
    await close()
  }
})
