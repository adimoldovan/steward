import { test, expect, type Page } from '@playwright/test'
import type { TerminalState } from '../../src/shared/session.ts'
import { launchApp, runInPane, workspaceRow } from './launchApp.ts'

function terminalState(window: Page): Promise<TerminalState> {
  return window.evaluate(() =>
    (window as unknown as { steward: { terminals: { state(): Promise<TerminalState> } } }).steward.terminals.state(),
  )
}

async function pickMenu(window: Page, label: string): Promise<void> {
  await window.getByRole('menuitem', { name: label, exact: true }).click()
}

test('Park stops a workspace and hides it until the filter shows Parked, across a relaunch, and Permanent starts one at launch', async () => {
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

    await window.getByRole('button', { name: 'Filter workspaces by state' }).click()
    await pickMenu(window, 'Parked')
    await expect(workspaceRow(window, 'frontend')).toHaveCount(1)

    // A key typed into a parked workspace's terminal asks to unpark it. The rules are `offerUnpark.test.ts`'s.
    await window.keyboard.press('Escape')
    await workspaceRow(window, 'frontend').click()
    await runInPane(window, 'shell', 'x')
    const prompt = window.getByRole('alertdialog', { name: 'Unpark “frontend”?' })
    await expect(prompt).toBeVisible()
    await prompt.getByRole('button', { name: 'Keep Parked' }).click()
    await expect(prompt).toHaveCount(0)

    await workspaceRow(window, 'docs-site').click({ button: 'right' })
    await pickMenu(window, 'Permanent')

    launched = await launched.relaunch()
    window = launched.window
    // A permanent workspace starts at launch, with nothing selected.
    await expect.poll(async () => (await terminalState(window)).running, { timeout: 20_000 }).toEqual(['alpha2'])
    // Positive control: the list rendered, so the missing row below is the filter, not an empty sidebar.
    await expect(workspaceRow(window, 'docs-site')).toHaveCount(1)
    await expect(workspaceRow(window, 'frontend')).toHaveCount(0)

    await window.getByRole('button', { name: 'Filter workspaces by state' }).click()
    await pickMenu(window, 'Parked')
    await workspaceRow(window, 'frontend').click({ button: 'right' })
    await pickMenu(window, 'Unpark')
    await window.getByRole('button', { name: 'Filter workspaces by state' }).click()
    await pickMenu(window, 'Parked')
    await expect(workspaceRow(window, 'frontend')).toHaveCount(1)
  } finally {
    await launched.close()
  }
})
