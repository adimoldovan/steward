import { test, expect } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchApp, pane, workspaceRow } from './launchApp.ts'

function isParked(configDir: string, id: string): boolean {
  const { workspaces } = JSON.parse(readFileSync(join(configDir, 'workspaces.json'), 'utf8')) as {
    workspaces: Array<{ id: string; parked?: boolean }>
  }
  return workspaces.find((workspace) => workspace.id === id)?.parked === true
}

test('Cmd+O opens a parked workspace the filter hides, from Home, and leaves it parked', async () => {
  const { window, configDir, close } = await launchApp()
  try {
    await workspaceRow(window, 'frontend').click({ button: 'right' })
    await window.locator('.file-tree-menu__item', { hasText: /^Park$/ }).click()
    await expect.poll(() => isParked(configDir, 'alpha1')).toBe(true)
    // Positive control: the list rendered, so the missing row is the filter.
    await expect(workspaceRow(window, 'docs-site')).toHaveCount(1)
    await expect(workspaceRow(window, 'frontend')).toHaveCount(0)
    await window.locator('.sidebar-nav-item', { hasText: 'Home' }).click()

    await window.keyboard.press('Meta+O')
    const switcher = window.locator('.workspace-switcher')
    await expect(switcher).toBeVisible()
    await switcher.locator('.command-palette__field').fill('nomatch-xyz')
    await expect(switcher.locator('.command-palette__empty')).toHaveText('No matching workspaces.')
    await switcher.locator('.command-palette__field').fill('front')
    await expect(switcher.locator('.command-palette__row-title')).toHaveText(['frontend'])
    await expect(switcher.locator('.command-palette__row-shortcut')).toHaveText(['Parked'])
    await switcher.locator('.command-palette__field').press('Enter')

    await expect(switcher).toBeHidden()
    await expect(workspaceRow(window, 'frontend')).toHaveClass(/sidebar-row--selected/)
    expect(isParked(configDir, 'alpha1')).toBe(true)

    // A second Cmd+O closes it.
    await window.keyboard.press('Meta+O')
    await expect(switcher).toBeVisible()
    await window.keyboard.press('Meta+O')
    await expect(switcher).toBeHidden()
  } finally {
    await close()
  }
})

test('the title-bar button opens the switcher: worktrees match on their parent, arrows move, a click opens', async () => {
  const { window, configDir, close } = await launchApp()
  try {
    await workspaceRow(window, 'docs-site').click({ button: 'right' })
    await window.locator('.file-tree-menu__item', { hasText: /^Park$/ }).click()
    await expect.poll(() => isParked(configDir, 'alpha2')).toBe(true)

    await window.getByRole('button', { name: 'Open Workspace' }).click()
    const switcher = window.locator('.workspace-switcher')
    const field = switcher.locator('.command-palette__field')
    await expect(field).toBeFocused()
    await field.fill('docs-site')
    // The name match first, then its worktrees through their parent's name. The archived one is absent.
    await expect(switcher.locator('.command-palette__row-title')).toHaveText(['docs-site', 'fix-nav', 'redesign'])
    // A worktree of a parked workspace is marked too.
    await expect(switcher.locator('.command-palette__row-shortcut')).toHaveText(['Parked', 'Parked', 'Parked'])

    await field.press('ArrowDown')
    await field.press('ArrowDown')
    await field.press('ArrowUp')
    await field.press('Enter')
    await expect(switcher).toBeHidden()
    await expect(window.locator('.sidebar-row--worktree.sidebar-row--selected')).toContainText('fix-nav')
    await expect(pane(window, 'claude').locator('.xterm-helper-textarea')).toBeFocused()

    await window.keyboard.press('Meta+O')
    await expect(switcher.locator('.command-palette__row-title')).toHaveCount(7)
    await switcher.locator('.command-palette__row', { hasText: 'scratch' }).click()
    await expect(switcher).toBeHidden()
    await expect(workspaceRow(window, 'scratch')).toHaveClass(/sidebar-row--selected/)

    // Each shortcut swaps the other's overlay for its own.
    const palette = window.locator('.command-palette:not(.workspace-switcher)')
    await window.keyboard.press('Meta+K')
    await expect(palette).toBeVisible()
    await window.keyboard.press('Meta+O')
    await expect(palette).toBeHidden()
    await expect(switcher).toBeVisible()
    await window.keyboard.press('Meta+K')
    await expect(switcher).toBeHidden()
    await expect(palette).toBeVisible()
  } finally {
    await close()
  }
})
