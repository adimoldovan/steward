import { test, expect, type Page } from '@playwright/test'
import type { TerminalState } from '../../src/shared/session.ts'
import { launchApp, workspaceRow } from './launchApp.ts'

function terminalState(window: Page): Promise<TerminalState> {
  return window.evaluate(() =>
    (window as unknown as { stewardx: { terminals: { state(): Promise<TerminalState> } } }).stewardx.terminals.state(),
  )
}

async function pickMenu(window: Page, label: string): Promise<void> {
  await window.locator('.file-tree-menu__item', { hasText: new RegExp(`^${label}$`) }).click()
}

test('Park stops a workspace and hides it until the filter shows Parked, across a relaunch', async () => {
  let launched = await launchApp()
  try {
    let { window } = launched
    await workspaceRow(window, 'frontend').click()
    await workspaceRow(window, 'docs-site').click()
    await expect
      .poll(async () => [...(await terminalState(window)).running].sort(), { timeout: 20_000 })
      .toEqual(['alpha1', 'alpha2'])

    await workspaceRow(window, 'frontend').click({ button: 'right' })
    await pickMenu(window, 'Park')
    await expect.poll(async () => (await terminalState(window)).running, { timeout: 20_000 }).toEqual(['alpha2'])
    await expect(workspaceRow(window, 'frontend')).toHaveCount(0)

    await window.locator('.sidebar-filter').click()
    await pickMenu(window, 'Parked')
    await expect(workspaceRow(window, 'frontend')).toHaveCount(1)

    launched = await launched.relaunch()
    window = launched.window
    // Positive control: the list rendered, so the missing row below is the filter, not an empty sidebar.
    await expect(workspaceRow(window, 'docs-site')).toHaveCount(1)
    await expect(workspaceRow(window, 'frontend')).toHaveCount(0)

    await window.locator('.sidebar-filter').click()
    await pickMenu(window, 'Parked')
    await workspaceRow(window, 'frontend').click({ button: 'right' })
    await pickMenu(window, 'Unpark')
    await window.locator('.sidebar-filter').click()
    await pickMenu(window, 'Parked')
    await expect(workspaceRow(window, 'frontend')).toHaveCount(1)
  } finally {
    await launched.close()
  }
})
