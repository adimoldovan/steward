import { test, expect, type ElectronApplication, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import type { TerminalState } from '../../src/shared/session.ts'
import {
  answeredMessageBoxes,
  answerMessageBoxes,
  editFile,
  expectCleanExit,
  hasExited,
  launchApp,
} from './launchApp.ts'

/**
 * The quit guard. Every quit here is asked for in main with `app.quit()`, not through
 * `quitApp`, which answers Don’t Save for the specs that do not care.
 */

const WORKSPACE = { id: 'alpha1', name: 'frontend' }

const PROMPT = 'Do you want to save the changes you made to edit.txt?'

function windowCount(app: ElectronApplication): Promise<number> {
  return app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
}

/** Resolves without waiting: a held quit returns at once, and an approved one ends the process under the call. */
async function requestQuit(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => undefined)
}

function terminalState(window: Page): Promise<TerminalState> {
  return window.evaluate(() =>
    (window as unknown as { steward: { terminals: { state(): Promise<TerminalState> } } }).steward.terminals.state(),
  )
}

test('Quit asks about an edited buffer: Cancel keeps the app and the buffer, Don’t Save quits without writing', async () => {
  const launched = await launchApp()
  const { app, window } = launched
  try {
    const path = await editFile(launched, WORKSPACE)

    await answerMessageBoxes(app, ['Cancel'])
    await requestQuit(app)
    await expect
      .poll(() => answeredMessageBoxes(app), { timeout: 20_000 })
      .toEqual([PROMPT])

    // An approved quit holds the guard through its drain and refuses a second quit, so a second
    // prompt proves the first quit was dropped.
    await answerMessageBoxes(app, ['Cancel'])
    await requestQuit(app)
    await expect.poll(() => answeredMessageBoxes(app), { timeout: 20_000 }).toEqual([PROMPT])
    expect(hasExited(app)).toBe(false)
    await expect(window.getByRole('tab').getByRole('img', { name: 'Unsaved changes' })).toHaveCount(1)
    expect((await terminalState(window)).running).toEqual([WORKSPACE.id])

    await answerMessageBoxes(app, ['Don’t Save'])
    await requestQuit(app)
    await expectCleanExit(app)
    expect(readFileSync(path, 'utf8')).toBe('original')
  } finally {
    await launched.close()
  }
})

test('Quit → Save writes the buffer, then quits', async () => {
  const launched = await launchApp()
  const { app } = launched
  try {
    const path = await editFile(launched, WORKSPACE)
    await answerMessageBoxes(app, ['Save'])
    await requestQuit(app)
    await expectCleanExit(app)
    expect(readFileSync(path, 'utf8')).toBe('original-EDITED')
  } finally {
    await launched.close()
  }
})

test('closing the window asks about an edited buffer: Cancel keeps the window, Don’t Save closes it and the app runs on', async () => {
  const launched = await launchApp()
  const { app, window } = launched
  try {
    await editFile(launched, WORKSPACE)

    await answerMessageBoxes(app, ['Cancel'])
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close())
    await expect.poll(() => answeredMessageBoxes(app), { timeout: 20_000 }).toEqual([PROMPT])
    // A second prompt means the guard let go of the first close without closing.
    await answerMessageBoxes(app, ['Cancel'])
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close())
    await expect.poll(() => answeredMessageBoxes(app), { timeout: 20_000 }).toEqual([PROMPT])
    expect(await windowCount(app)).toBe(1)
    await expect(window.getByRole('tab').getByRole('img', { name: 'Unsaved changes' })).toHaveCount(1)

    await answerMessageBoxes(app, ['Don’t Save'])
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close())
    await expect.poll(() => windowCount(app), { timeout: 20_000 }).toBe(0)
    expect(await answeredMessageBoxes(app)).toEqual([PROMPT])
    // On macOS the app outlives its window, and so do the terminals.
    expect(hasExited(app)).toBe(false)
  } finally {
    await launched.close()
  }
})
