import { test, expect } from '@playwright/test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchApp, workspaceRow, type FixtureWorkspace } from './launchApp.ts'

/**
 * Ruling P5-R68: e2e coverage for create, rename and (P6-R56/P6-R57) move. Trash is deliberately
 * left to the unit tests (`test/main/fileOperations.test.ts`, `test/renderer/fileTree.test.ts`) —
 * nothing here ever touches the real Trash.
 */
const WORKSPACE = { id: 'alpha1', name: 'frontend' }

function fixtureWorkspace(workspaces: readonly FixtureWorkspace[]): FixtureWorkspace {
  const found = workspaces.find((workspace) => workspace.id === WORKSPACE.id)
  if (found === undefined) throw new Error(`The fixture no longer has a workspace ${WORKSPACE.id}`)
  return found
}

test('New File… from the tree background creates the file and opens it in the preview tab', async () => {
  const { window, workspaces, close } = await launchApp()
  const workspace = fixtureWorkspace(workspaces)

  try {
    await workspaceRow(window, WORKSPACE.name).click()
    const tree = window.locator('.file-tree')
    await expect(tree).toBeVisible()

    await tree.click({ button: 'right', position: { x: 10, y: 10 } })
    await window.locator('.file-tree-menu__item', { hasText: 'New File…' }).click()
    const field = window.locator('.name-prompt__field')
    await expect(field).toBeVisible()
    await field.fill('created.txt')
    await field.press('Enter')

    await expect(window.locator('.file-row[data-path$="/created.txt"]')).toBeVisible()
    await expect(window.locator('.tab__title', { hasText: 'created.txt' })).toBeVisible()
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
    const row = window.locator('.file-row[data-path$="/before.txt"]')
    await expect(row).toBeVisible()
    await row.locator('.file-row__main').click()
    await expect(window.locator('.tab__title', { hasText: 'before.txt' })).toBeVisible()

    await row.click({ button: 'right' })
    await window.locator('.file-tree-menu__item', { hasText: 'Rename…' }).click()
    const field = window.locator('.name-prompt__field')
    await expect(field).toHaveValue('before.txt')
    await field.fill('after.txt')
    await field.press('Enter')

    await expect(window.locator('.file-row[data-path$="/after.txt"]')).toBeVisible()
    await expect(window.locator('.file-row[data-path$="/before.txt"]')).toHaveCount(0)
    // The old tab closed rather than following the file to its new path — the reader reopens it.
    await expect(window.locator('.tab')).toHaveCount(0)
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
    const sourceRow = window.locator('.file-row[data-path$="/frontend/dragme.txt"]')
    const folderRow = window.locator('.file-row[data-path$="/frontend/sub"]')
    await expect(sourceRow).toBeVisible()
    await expect(folderRow).toBeVisible()

    await sourceRow.dragTo(folderRow)

    await expect(window.locator('.file-row[data-path$="/sub/dragme.txt"]')).toBeVisible()
    await expect(window.locator('.file-row[data-path$="/frontend/dragme.txt"]')).toHaveCount(0)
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
    const folderRow = window.locator('.file-row[data-path$="/frontend/sub"]')
    await expect(folderRow).toBeVisible()
    await folderRow.locator('.file-row__twisty').click()

    const sourceRow = window.locator('.file-row[data-path$="/sub/nested.txt"]')
    await expect(sourceRow).toBeVisible()

    // The empty area below the rows, not a row itself — real hit-testing, not a direct dispatch.
    const tree = window.locator('.file-tree')
    const box = (await tree.boundingBox())!
    await sourceRow.dragTo(tree, { targetPosition: { x: box.width / 2, y: box.height - 10 } })

    await expect(window.locator('.file-row[data-path$="/frontend/nested.txt"]')).toBeVisible()
    await expect(window.locator('.file-row[data-path$="/sub/nested.txt"]')).toHaveCount(0)
    expect(readFileSync(join(workspace.path, 'nested.txt'), 'utf8')).toBe('payload')
  } finally {
    await close()
  }
})
