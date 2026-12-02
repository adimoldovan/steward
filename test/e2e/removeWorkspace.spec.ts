import { test, expect, type Locator, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import type { TerminalState } from '../../src/shared/session.ts'
import {
  answeredMessageBoxes,
  answerMessageBoxes,
  editFile,
  expectCleanExit,
  launchApp,
  paneText,
  runInPane,
  workspaceRow,
} from './launchApp.ts'

/** The deletion guard. Every workspace here lives in the fixture's temporary root. */

function worktreeRow(window: Page, label: string): Locator {
  return window.locator('[data-kind="worktree"]').filter({ hasText: label })
}

function terminalState(window: Page): Promise<TerminalState> {
  return window.evaluate(() =>
    (window as unknown as { steward: { terminals: { state(): Promise<TerminalState> } } }).steward.terminals.state(),
  )
}

async function expectRunning(window: Page, ids: readonly string[]): Promise<void> {
  await expect
    .poll(async () => [...(await terminalState(window)).running].sort(), { timeout: 20_000 })
    .toEqual([...ids].sort())
}

/**
 * The selected workspace's shell pid. The quotes keep the typed command line from matching, so the
 * match is on the output.
 */
async function shellPID(window: Page): Promise<number> {
  await runInPane(window, 'shell', "echo SHELL''PID-$$")
  let pid = 0
  await expect
    .poll(async () => {
      pid = Number(/SHELLPID-(\d+)/.exec(await paneText(window, 'shell'))?.[1] ?? 0)
      return pid
    }, { timeout: 20_000 })
    .toBeGreaterThan(0)
  return pid
}

/** Signal 0 sends nothing: it only asks whether the process still exists. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function removeFromMenu(window: Page, name: string): Promise<void> {
  await workspaceRow(window, name).click({ button: 'right' })
  await window.getByRole('menuitem', { name: 'Remove from Steward…' }).click()
}

test('removing a running workspace stops it and its worktree', async () => {
  const launched = await launchApp()
  try {
    const { app, window } = launched
    await workspaceRow(window, 'docs-site').click()
    const parentShell = await shellPID(window)
    await worktreeRow(window, 'wt-fix-nav').click()
    const worktreeShell = await shellPID(window)
    await workspaceRow(window, 'frontend').click()
    await expectRunning(window, ['alpha1', 'alpha2', 'alpha2-w1'])

    await answerMessageBoxes(app, ['Remove'])
    await removeFromMenu(window, 'docs-site')

    await expect
      .poll(() => answeredMessageBoxes(app), { timeout: 20_000 })
      .toEqual(['Remove workspace “docs-site” and its 3 worktrees from Steward?'])
    await expect(workspaceRow(window, 'docs-site')).toHaveCount(0)
    await expectRunning(window, ['alpha1'])
    await expect
      .poll(() => [isAlive(parentShell), isAlive(worktreeShell)], { timeout: 20_000, message: 'a removed shell survived' })
      .toEqual([false, false])
  } finally {
    await launched.close()
  }
})

test('removing a workspace with an edited buffer asks to save: Cancel keeps it, Save writes and removes', async () => {
  const launched = await launchApp()
  const { app, window } = launched
  try {
    const path = await editFile(launched, { id: 'alpha1', name: 'frontend' })
    await expectRunning(window, ['alpha1'])

    const prompt = 'Do you want to save the changes you made to edit.txt?'
    await answerMessageBoxes(app, ['Cancel'])
    await removeFromMenu(window, 'frontend')
    await expect.poll(() => answeredMessageBoxes(app), { timeout: 20_000 }).toEqual([prompt])
    // A second prompt means the first removal let go without removing.
    await answerMessageBoxes(app, ['Cancel'])
    await removeFromMenu(window, 'frontend')
    await expect.poll(() => answeredMessageBoxes(app), { timeout: 20_000 }).toEqual([prompt])
    await expect(workspaceRow(window, 'frontend')).toHaveCount(1)
    expect((await terminalState(window)).running).toEqual(['alpha1'])
    expect(readFileSync(path, 'utf8')).toBe('original')

    await answerMessageBoxes(app, ['Save'])
    await removeFromMenu(window, 'frontend')
    await expect(workspaceRow(window, 'frontend')).toHaveCount(0)
    expect(await answeredMessageBoxes(app)).toEqual([prompt])
    expect(readFileSync(path, 'utf8')).toBe('original-EDITED')
    await expectRunning(window, [])
  } finally {
    await launched.close()
  }
})

// The removal takes the buffers with it, so the next quit has nothing left to ask about.
test('Don’t Save drops the removed workspace’s buffer, and the quit that follows asks nothing', async () => {
  const launched = await launchApp()
  const { app, window } = launched
  try {
    const path = await editFile(launched, { id: 'alpha1', name: 'frontend' })

    await answerMessageBoxes(app, ['Don’t Save'])
    await removeFromMenu(window, 'frontend')
    await expect(workspaceRow(window, 'frontend')).toHaveCount(0)

    // Every prompt from here answers Cancel, so a quit that still asked about the dropped buffer
    // would be cancelled and the app would never exit.
    await answerMessageBoxes(app, [])
    await app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => undefined)
    await expectCleanExit(app)
    expect(readFileSync(path, 'utf8')).toBe('original')
  } finally {
    await launched.close()
  }
})
