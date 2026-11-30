import { test, expect, type Page } from '@playwright/test'
import type { TerminalState } from '../../src/shared/session.ts'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expectPaneText, launchApp, paneText, runInPane, workspaceRow } from './launchApp.ts'

function terminalState(window: Page): Promise<TerminalState> {
  return window.evaluate(() =>
    (window as unknown as { steward: { terminals: { state(): Promise<TerminalState> } } }).steward.terminals.state(),
  )
}

function isParked(configDir: string, id: string): boolean {
  const { workspaces } = JSON.parse(readFileSync(join(configDir, 'workspaces.json'), 'utf8')) as {
    workspaces: Array<{ id: string; parked?: boolean }>
  }
  return workspaces.find((workspace) => workspace.id === id)?.parked === true
}

async function pickMenu(window: Page, label: string): Promise<void> {
  await window.getByRole('menuitem', { name: label, exact: true }).click()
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

    await window.getByRole('button', { name: 'Filter workspaces by state' }).click()
    await pickMenu(window, 'Parked')
    await expect(workspaceRow(window, 'frontend')).toHaveCount(1)

    launched = await launched.relaunch()
    window = launched.window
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

test('Typing in a parked workspace asks once per selection to unpark it', async () => {
  const launched = await launchApp()
  try {
    const { window, configDir } = launched
    const prompt = window.getByRole('alertdialog', { name: 'Unpark “frontend”?' })
    await workspaceRow(window, 'frontend').click({ button: 'right' })
    await pickMenu(window, 'Park')
    await expect.poll(() => isParked(configDir, 'alpha1')).toBe(true)
    await window.getByRole('button', { name: 'Filter workspaces by state' }).click()
    await pickMenu(window, 'Parked')
    await window.keyboard.press('Escape')
    await workspaceRow(window, 'frontend').click()
    // Negative control: a parked workspace that starts, and prints, asks nothing until a key.
    await expect.poll(() => paneText(window, 'shell'), { timeout: 20_000 }).not.toMatch(/^\s*$/)
    await expect(prompt).toHaveCount(0)

    await runInPane(window, 'shell', 'echo first-key')
    await expect(prompt).toBeVisible()
    await prompt.getByRole('button', { name: 'Keep Parked' }).click()
    await expect(prompt).toHaveCount(0)
    expect(isParked(configDir, 'alpha1')).toBe(true)

    // Parking another row is no reason to ask again about this one.
    await workspaceRow(window, 'scratch').click({ button: 'right' })
    await pickMenu(window, 'Park')
    await expect.poll(() => isParked(configDir, 'lonely')).toBe(true)

    // Positive control: the typed line shows in the pane, so the absent prompt is the once-per-selection rule.
    await runInPane(window, 'shell', 'echo second-key')
    await expectPaneText(window, 'shell', 'second-key')
    await expect(prompt).toHaveCount(0)

    await workspaceRow(window, 'docs-site').click()
    await workspaceRow(window, 'frontend').click()
    await runInPane(window, 'claude', 'x')
    await expect(prompt).toBeVisible()
    await prompt.getByRole('button', { name: 'Unpark' }).click()
    await expect.poll(() => isParked(configDir, 'alpha1')).toBe(false)
  } finally {
    await launched.close()
  }
})

test('Typing in a worktree of a parked workspace asks to unpark the workspace', async () => {
  const launched = await launchApp()
  try {
    const { window, configDir } = launched
    await workspaceRow(window, 'docs-site').click({ button: 'right' })
    await pickMenu(window, 'Park')
    await expect.poll(() => isParked(configDir, 'alpha2')).toBe(true)
    await window.getByRole('button', { name: 'Filter workspaces by state' }).click()
    await pickMenu(window, 'Parked')
    await window.keyboard.press('Escape')
    await window.locator('[data-kind="worktree"]').filter({ hasText: 'wt-fix-nav' }).click()

    await runInPane(window, 'shell', 'x')
    const prompt = window.getByRole('alertdialog', { name: 'Unpark “docs-site”?' })
    await expect(prompt).toBeVisible()
    await prompt.getByRole('button', { name: 'Unpark' }).click()
    await expect.poll(() => isParked(configDir, 'alpha2')).toBe(false)
    expect(isParked(configDir, 'alpha2-w1')).toBe(false)
  } finally {
    await launched.close()
  }
})
