import { test, expect, type ElectronApplication, type Page } from '@playwright/test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TerminalState } from '../../src/shared/session.ts'
import {
  answeredMessageBoxes,
  answerMessageBoxes,
  clickMenuItem,
  expectCleanExit,
  hasExited,
  launchApp,
  workspaceRow,
  type LaunchedApp,
} from './launchApp.ts'

/**
 * The quit guard (P9-R6, P9-R7). Every quit here is asked for in main with `app.quit()`, not through
 * `quitApp`, which answers Don’t Save for the specs that do not care.
 */

const WORKSPACE = { id: 'alpha1', name: 'frontend' }

function workspacePath(launched: LaunchedApp): string {
  const found = launched.workspaces.find((workspace) => workspace.id === WORKSPACE.id)
  if (found === undefined) throw new Error(`The fixture no longer has a workspace ${WORKSPACE.id}`)
  return found.path
}

/** Opens `edit.txt` in the workspace, types into it, and waits for the dirty dot. */
async function editFile(launched: LaunchedApp): Promise<string> {
  const { window } = launched
  const path = join(workspacePath(launched), 'edit.txt')
  writeFileSync(path, 'original', 'utf8')
  await workspaceRow(window, WORKSPACE.name).click()
  await window.locator(`.file-row[data-path="${path}"] .file-row__main`).click()
  await expect(window.locator('.editor-pane .monaco-editor')).toBeVisible()
  await expect.poll(() => window.locator('.editor-pane .view-line').first().textContent()).toContain('original')
  await window.locator('.editor-pane .view-line').first().click()
  await window.keyboard.press('Meta+ArrowRight')
  await window.keyboard.type('-EDITED')
  await expect(window.locator('.tab .tab__dot')).toHaveCount(1)
  return path
}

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
    (window as unknown as { stewardx: { terminals: { state(): Promise<TerminalState> } } }).stewardx.terminals.state(),
  )
}

function savedIDs(launched: LaunchedApp): string[] {
  try {
    return (JSON.parse(readFileSync(join(launched.configDir, 'active-workspaces.json'), 'utf8')) as { ids: string[] }).ids
  } catch {
    return []
  }
}

test('Quit asks about an edited buffer: Cancel keeps the app and the buffer, Don’t Save quits without writing', async () => {
  const launched = await launchApp()
  const { app, window } = launched
  try {
    const path = await editFile(launched)
    await expect.poll(() => savedIDs(launched), { timeout: 20_000 }).toEqual([WORKSPACE.id])

    await answerMessageBoxes(app, ['Cancel'])
    await requestQuit(app)
    await expect
      .poll(() => answeredMessageBoxes(app), { timeout: 20_000 })
      .toEqual([PROMPT])

    // Longer than a drain could take, so a quit that went on anyway would have ended the process.
    await window.waitForTimeout(4_000)
    expect(hasExited(app)).toBe(false)
    await expect(window.locator('.tab .tab__dot')).toHaveCount(1)
    expect((await terminalState(window)).running).toEqual([WORKSPACE.id])

    await answerMessageBoxes(app, ['Don’t Save'])
    await requestQuit(app)
    await expectCleanExit(app)
    expect(readFileSync(path, 'utf8')).toBe('original')
    // The drain's pane exits came after `suspendSaving`, so the set it quit with is still on disk.
    expect(savedIDs(launched)).toEqual([WORKSPACE.id])
  } finally {
    await launched.close()
  }
})

test('Quit → Save writes the buffer, then quits', async () => {
  const launched = await launchApp()
  const { app } = launched
  try {
    const path = await editFile(launched)
    await answerMessageBoxes(app, ['Save'])
    await requestQuit(app)
    await expectCleanExit(app)
    expect(readFileSync(path, 'utf8')).toBe('original-EDITED')
  } finally {
    await launched.close()
  }
})

test('with nothing dirty, Quit asks nothing and quits', async () => {
  const launched = await launchApp()
  const { app, window } = launched
  try {
    await workspaceRow(window, WORKSPACE.name).click()
    await expect.poll(async () => (await terminalState(window)).running, { timeout: 20_000 }).toEqual([WORKSPACE.id])
    // Any prompt would be answered Cancel and hold the app open, so quitting at all proves none was shown.
    await answerMessageBoxes(app, ['Cancel'])
    await requestQuit(app)
    await expectCleanExit(app)
  } finally {
    await launched.close()
  }
})

test('closing the window asks about an edited buffer: Cancel keeps the window, Don’t Save closes it and the app runs on', async () => {
  const launched = await launchApp()
  const { app, window } = launched
  try {
    await editFile(launched)

    await answerMessageBoxes(app, ['Cancel'])
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close())
    await expect.poll(() => answeredMessageBoxes(app), { timeout: 20_000 }).toEqual([PROMPT])
    await window.waitForTimeout(1_000)
    expect(await windowCount(app)).toBe(1)
    await expect(window.locator('.tab .tab__dot')).toHaveCount(1)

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

/**
 * `app.relaunch` and `app.quit` are replaced in main, so nothing relaunches and the approved restart
 * leaves the app up to be read. `app.quit` still quits until a relaunch was recorded, so the guard runs.
 */
test('Restart StewardX asks first, and relaunches only once the quit is approved', async () => {
  const launched = await launchApp()
  const { app } = launched
  const order = () => app.evaluate(() => (globalThis as unknown as { stewardxOrder: string[] }).stewardxOrder)
  /** Wraps the current message box stub so each prompt lands in the same log as the relaunch. */
  const logPrompts = () =>
    app.evaluate(({ dialog }) => {
      const log = (globalThis as unknown as { stewardxOrder: string[] }).stewardxOrder
      const inner = dialog.showMessageBox
      dialog.showMessageBox = ((...args: Parameters<typeof dialog.showMessageBox>) => {
        log.push('prompt')
        return inner(...args)
      }) as typeof dialog.showMessageBox
    })
  try {
    await editFile(launched)
    await app.evaluate(({ app: electronApp }) => {
      const log: string[] = []
      ;(globalThis as unknown as { stewardxOrder: string[]; stewardxQuit: () => void }).stewardxOrder = log
      const quit = electronApp.quit.bind(electronApp)
      ;(globalThis as unknown as { stewardxQuit: () => void }).stewardxQuit = quit
      electronApp.relaunch = () => void log.push('relaunch')
      electronApp.quit = () => {
        log.push('quit')
        if (!log.includes('relaunch')) quit()
      }
    })

    await answerMessageBoxes(app, ['Cancel'])
    await logPrompts()
    await clickMenuItem(app, ['StewardX', 'Restart StewardX'])
    await expect.poll(order, { timeout: 20_000 }).toEqual(['quit', 'prompt'])
    await launched.window.waitForTimeout(1_000)
    expect(await order()).toEqual(['quit', 'prompt'])

    await answerMessageBoxes(app, ['Don’t Save'])
    await logPrompts()
    await clickMenuItem(app, ['StewardX', 'Restart StewardX'])
    await expect.poll(order, { timeout: 20_000 }).toEqual(['quit', 'prompt', 'quit', 'prompt', 'relaunch', 'quit'])
  } finally {
    await app
      .evaluate(({ app: electronApp }) => {
        const quit = (globalThis as unknown as { stewardxQuit?: () => void }).stewardxQuit
        if (quit !== undefined) electronApp.quit = quit
      })
      .catch(() => undefined)
    await launched.close()
  }
})
