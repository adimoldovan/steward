import { test, expect, type Page } from '@playwright/test'
import type { TerminalState } from '../../src/shared/session.ts'
import { launchApp, workspaceRow } from './launchApp.ts'

function terminalState(window: Page): Promise<TerminalState> {
  return window.evaluate(() =>
    (window as unknown as { stewardx: { terminals: { state(): Promise<TerminalState> } } }).stewardx.terminals.state(),
  )
}

test('a relaunch starts every workspace idle, and selecting one is what starts it', async () => {
  let launched = await launchApp()
  try {
    for (const name of ['frontend', 'docs-site']) await workspaceRow(launched.window, name).click()
    await expect
      .poll(async () => [...(await terminalState(launched.window)).running].sort(), { timeout: 20_000 })
      .toEqual(['alpha1', 'alpha2'])

    launched = await launched.relaunch()
    const { window } = launched

    // Positive control first: the app is up and can start a session, so the empty set below is not a dead app.
    await workspaceRow(window, 'scratch').click()
    await expect
      .poll(async () => (await terminalState(window)).running, { timeout: 20_000 })
      .toEqual(['lonely'])
    // Longer than the old restore's one-second stagger.
    await window.waitForTimeout(3_000)
    expect((await terminalState(window)).running).toEqual(['lonely'])
  } finally {
    await launched.close()
  }
})
