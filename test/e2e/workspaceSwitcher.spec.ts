import { test, expect, type Locator } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchApp, pane, workspaceRow } from './launchApp.ts'

function isParked(configDir: string, id: string): boolean {
  const { workspaces } = JSON.parse(readFileSync(join(configDir, 'workspaces.json'), 'utf8')) as {
    workspaces: Array<{ id: string; parked?: boolean }>
  }
  return workspaces.find((workspace) => workspace.id === id)?.parked === true
}

async function expectOptions(switcher: Locator, names: readonly string[]): Promise<void> {
  const options = switcher.getByRole('listbox').getByRole('option')
  await expect(options).toHaveCount(names.length)
  for (const [index, name] of names.entries()) await expect(options.nth(index)).toHaveAccessibleName(name)
}

test('Cmd+O opens a parked workspace the filter hides, from Home, and leaves it parked', async () => {
  const { window, configDir, close } = await launchApp()
  try {
    await workspaceRow(window, 'frontend').click({ button: 'right' })
    await window.getByRole('menuitem', { name: 'Park', exact: true }).click()
    await expect.poll(() => isParked(configDir, 'alpha1')).toBe(true)
    // Positive control: the list rendered, so the missing row is the filter.
    await expect(workspaceRow(window, 'docs-site')).toHaveCount(1)
    await expect(workspaceRow(window, 'frontend')).toHaveCount(0)
    await window.getByRole('button', { name: 'Home', exact: true }).click()

    await window.keyboard.press('Meta+O')
    const switcher = window.getByRole('dialog', { name: 'Open Workspace' })
    await expect(switcher).toBeVisible()
    const field = switcher.getByRole('combobox', { name: 'Open workspace' })
    await field.fill('nomatch-xyz')
    await expect(switcher.getByText('No matching workspaces.', { exact: true })).toBeVisible()
    await expect(switcher.getByRole('listbox')).toBeHidden()
    await field.fill('front')
    await expectOptions(switcher, ['frontend'])
    await expect(switcher.getByRole('option')).toHaveAccessibleDescription(/ Parked$/)
    await expect(switcher.getByRole('option')).toHaveAttribute('aria-selected', 'true')
    await field.press('Enter')

    await expect(switcher).toBeHidden()
    await expect(workspaceRow(window, 'frontend')).toHaveAttribute('aria-current', 'true')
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
    await window.getByRole('menuitem', { name: 'Park', exact: true }).click()
    await expect.poll(() => isParked(configDir, 'alpha2')).toBe(true)

    await window.getByRole('button', { name: 'Open Workspace' }).click()
    const switcher = window.getByRole('dialog', { name: 'Open Workspace' })
    const field = switcher.getByRole('combobox', { name: 'Open workspace' })
    await expect(field).toBeFocused()
    await field.fill('docs-site')
    // The name match first, then its worktrees through their parent's name. The archived one is absent.
    await expectOptions(switcher, ['docs-site', 'fix-nav', 'redesign'])
    // A worktree of a parked workspace is marked too.
    const options = switcher.getByRole('option')
    for (let index = 0; index < 3; index++) await expect(options.nth(index)).toHaveAccessibleDescription(/ Parked$/)

    await field.press('ArrowDown')
    await field.press('ArrowDown')
    await field.press('ArrowUp')
    await expect(switcher.getByRole('option', { selected: true })).toHaveAccessibleName('fix-nav')
    const selectedID = await switcher.getByRole('option', { selected: true }).getAttribute('id')
    await expect(field).toHaveAttribute('aria-activedescendant', selectedID ?? 'missing')
    await field.press('Enter')
    await expect(switcher).toBeHidden()
    await expect(window.locator('[data-kind="worktree"][aria-current="true"]')).toContainText('fix-nav')
    await expect(pane(window, 'claude').locator('.xterm-helper-textarea')).toBeFocused()

    await window.keyboard.press('Meta+O')
    await expect(switcher.getByRole('option')).toHaveCount(7)
    await switcher.getByRole('option', { name: 'scratch', exact: true }).click()
    await expect(switcher).toBeHidden()
    await expect(workspaceRow(window, 'scratch')).toHaveAttribute('aria-current', 'true')

    // Each shortcut swaps the other's overlay for its own.
    const palette = window.getByRole('dialog', { name: 'Command Palette' })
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
