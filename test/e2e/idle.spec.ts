import { test, expect, type Page } from '@playwright/test'
import type { TerminalState } from '../../src/shared/session.ts'
import { expectPaneText, expectPaneVisible, launchApp, runInPane, workspaceRow } from './launchApp.ts'

// `echo MARK''ER` prints `MARKER` while the echoed command line keeps the quotes, so a match is on
// the command's output, never on the keystrokes.
const MARKER = "MARK''ER"

/**
 * The harness runs the sweep every second (`STEWARD_IDLE_SWEEP_MS`), so the bound is room for a
 * loaded machine rather than for the cadence. Keep it well under the shipped 30 s: a launch env that
 * lost the override would then redden here instead of passing slowly.
 */
const SWEEP_BOUND_MS = 15_000

/** The main process's own answer, not the sidebar's styling of it. */
function terminalState(window: Page): Promise<TerminalState> {
  return window.evaluate(() =>
    (window as unknown as { steward: { terminals: { state(): Promise<TerminalState> } } }).steward.terminals.state(),
  )
}

async function isRunning(window: Page, id: string): Promise<boolean> {
  return (await terminalState(window)).running.includes(id)
}

test('the sweep stops a workspace left in the background, and a reselect brings it back with its scrollback', async () => {
  const { window, close } = await launchApp({
    topLevel: { idleEviction: { enabled: true, foregroundIdleMinutes: 0, outputQuietMinutes: 0 } },
  })
  try {
    await workspaceRow(window, 'frontend').click()
    await runInPane(window, 'shell', `echo ${MARKER}-KEPT`)
    await expectPaneText(window, 'shell', 'MARKER-KEPT')

    await workspaceRow(window, 'docs-site').click()
    await expectPaneVisible(window, 'claude')
    await expect
      .poll(() => isRunning(window, 'alpha1'), { timeout: SWEEP_BOUND_MS, message: 'the sweep never stopped frontend' })
      .toBe(false)
    // One sweep stops every idle workspace in one synchronous pass, so the first state without
    // `alpha1` also shows whether the sweep spared the selected `alpha2`.
    expect((await terminalState(window)).running).toContain('alpha2')
    await expect(workspaceRow(window, 'frontend').getByText('frontend', { exact: true })).toHaveAttribute('data-state', 'idle')

    await workspaceRow(window, 'frontend').click()
    await expect.poll(() => isRunning(window, 'alpha1'), { timeout: 20_000 }).toBe(true)
    await expectPaneText(window, 'shell', 'MARKER-KEPT')
    await expect(workspaceRow(window, 'frontend').getByText('frontend', { exact: true })).not.toHaveAttribute('data-state', 'idle')
  } finally {
    await close()
  }
})

test('Set to Idle stops the selected workspace', async () => {
  const { window, close } = await launchApp()
  try {
    await workspaceRow(window, 'frontend').click()
    await runInPane(window, 'shell', `echo ${MARKER}-BEFORE`)
    await expect.poll(() => isRunning(window, 'alpha1'), { timeout: 20_000 }).toBe(true)

    await workspaceRow(window, 'frontend').click({ button: 'right' })
    await window.getByRole('menuitem', { name: 'Set to Idle' }).click()

    await expect.poll(() => isRunning(window, 'alpha1'), { timeout: 20_000 }).toBe(false)
    await expectPaneText(window, 'shell', 'process exited')
    await expectPaneText(window, 'shell', 'MARKER-BEFORE')
    await expect(workspaceRow(window, 'frontend').getByText('frontend', { exact: true })).toHaveAttribute('data-state', 'idle')
  } finally {
    await close()
  }
})
