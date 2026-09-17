import { test, expect, type Locator, type Page } from '@playwright/test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TerminalState } from '../src/shared/session.ts'
import { launchApp, workspaceRow, type LaunchedApp } from './launchApp.ts'

function worktreeRow(window: Page, label: string): Locator {
  return window.locator('.sidebar-row--worktree').filter({ hasText: label })
}

function runningNames(window: Page): Locator {
  return window.locator('.sidebar-name.name-running')
}

/** The main process's own answer, not the sidebar's styling of it. */
function terminalState(window: Page): Promise<TerminalState> {
  return window.evaluate(() =>
    (window as unknown as { stewardx: { terminals: { state(): Promise<TerminalState> } } }).stewardx.terminals.state(),
  )
}

function activeSetFile(launched: LaunchedApp): string {
  return join(launched.configDir, 'active-workspaces.json')
}

function savedIDs(launched: LaunchedApp): string[] {
  try {
    return ((JSON.parse(readFileSync(activeSetFile(launched), 'utf8')) as { ids: string[] }).ids ?? []).slice().sort()
  } catch {
    return []
  }
}

/** The save is asynchronous; quitting before it lands would relaunch against an older set. */
async function expectSaved(launched: LaunchedApp, ids: readonly string[]): Promise<void> {
  await expect
    .poll(() => savedIDs(launched), { timeout: 20_000, message: 'active-workspaces.json never held the running set' })
    .toEqual([...ids].sort())
}

test('a relaunch brings back the six running workspaces, in the background', async () => {
  let launched = await launchApp()
  try {
    const { window } = launched
    for (const name of ['frontend', 'docs-site', 'billing-api', 'billing-worker', 'scratch']) {
      await workspaceRow(window, name).click()
    }
    await worktreeRow(window, 'wt-fix-nav').click()
    await expect(runningNames(window)).toHaveCount(6, { timeout: 20_000 })
    await expectSaved(launched, ['alpha1', 'alpha2', 'alpha2-w1', 'beta1', 'beta2', 'lonely'])

    launched = await launched.relaunch()

    // Launch alone selects nothing (no selection is remembered), so the restored workspaces run in
    // the background: six running rows, no selected row, and the empty panes placeholder.
    await expect(runningNames(launched.window)).toHaveCount(6, { timeout: 20_000 })
    await expect(launched.window.locator('.sidebar-row--selected')).toHaveCount(0)
    await expect(launched.window.locator('.panes-empty')).toHaveCount(1)
  } finally {
    await launched.close()
  }
})

test('a relaunch whose workspaces.json fails to parse restores nothing and leaves the active set untouched', async () => {
  let launched = await launchApp()
  try {
    await workspaceRow(launched.window, 'frontend').click()
    await workspaceRow(launched.window, 'docs-site').click()
    await expectSaved(launched, ['alpha1', 'alpha2'])
    await launched.quitApp()

    const before = readFileSync(activeSetFile(launched))
    writeFileSync(join(launched.configDir, 'workspaces.json'), '{ "workspaces": [', 'utf8')

    launched = await launched.relaunch()
    await expect(launched.window.locator('.sidebar-banner')).toBeVisible()
    // Longer than the restore's one-second stagger, so a restore that did spawn would have by now.
    await launched.window.waitForTimeout(3_000)
    expect((await terminalState(launched.window)).running).toEqual([])

    await launched.quitApp()
    expect(readFileSync(activeSetFile(launched)).equals(before)).toBe(true)
  } finally {
    await launched.close()
  }
})

test('a relaunch skips a workspace removed from the config between runs', async () => {
  let launched = await launchApp()
  try {
    await workspaceRow(launched.window, 'frontend').click()
    await workspaceRow(launched.window, 'docs-site').click()
    await expectSaved(launched, ['alpha1', 'alpha2'])
    await launched.quitApp()

    // `frontend` comes first in config order, so `docs-site` running proves the walk went past the gap.
    const configFile = join(launched.configDir, 'workspaces.json')
    const doc = JSON.parse(readFileSync(configFile, 'utf8')) as { workspaces: Array<{ id: string }> }
    doc.workspaces = doc.workspaces.filter((workspace) => workspace.id !== 'alpha1')
    writeFileSync(configFile, JSON.stringify(doc, null, 2), 'utf8')

    launched = await launched.relaunch()
    await expect
      .poll(async () => (await terminalState(launched.window)).running, { timeout: 20_000 })
      .toEqual(['alpha2'])
    await expect(workspaceRow(launched.window, 'docs-site').locator('.sidebar-name')).toHaveClass(/name-running/)
    await expectSaved(launched, ['alpha2'])
  } finally {
    await launched.close()
  }
})
