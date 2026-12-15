import { test, expect } from '@playwright/test'
import { launchApp, terminalPanes, workspaceRow } from './launchApp.ts'

test('the Next Workspace menu item moves the selection while the window is hidden', async () => {
  const { app, window, close } = await launchApp()

  try {
    const frontendRow = workspaceRow(window, 'frontend')
    await frontendRow.click()
    await expect(terminalPanes(window)).toHaveCount(2)
    await expect(frontendRow).toHaveAttribute('aria-current', 'true')

    // ⌘M, then ⌃⌘]. A minimised window keeps the app's menu bar, so the accelerator still fires,
    // and Electron hands the handler no window because none is focused. That is the case
    // `main.ts` used to drop on the floor. Hiding the window stands in for minimising it, because
    // Xvfb has no window manager to minimise to, and it takes focus away just the same — so the
    // item is driven with no window argument, exactly as Electron drives it.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.hide())
    await expect
      .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getFocusedWindow() === null), {
        timeout: 10_000,
        message: 'the window stayed focused after hide()',
      })
      .toBe(true)

    const accelerator = await app.evaluate(({ Menu }) => {
      const view = Menu.getApplicationMenu()?.items.find((item) => item.label === 'View')
      const next = view?.submenu?.items.find((item) => item.label === 'Next Workspace')
      if (next === undefined) return null
      ;(next.click as () => void)()
      return next.accelerator ?? null
    })
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.show())
    expect(accelerator).toBe('Ctrl+Cmd+]')

    // The native leg stays out of reach: an accelerator is consumed by the NSMenu from an event
    // stream Playwright's synthesised input never joins, so the key press belongs to the manual
    // walk-through and the binding is asserted above.
    await expect(window.locator('[data-kind][aria-current="true"]')).toContainText('docs-site')
  } finally {
    await close()
  }
})

test('a worktree dragged above its sibling keeps its place across a relaunch', async () => {
  let launched = await launchApp()

  try {
    const worktrees = () => launched.window.locator('[data-kind="worktree"]')
    await expect(worktrees()).toContainText(['wt-fix-nav', 'redesign'])
    // Rows can be dragged only while the filter hides nothing.
    await launched.window.getByRole('button', { name: 'Filter workspaces by state' }).click()
    await launched.window.getByRole('menuitem', { name: 'Parked', exact: true }).click()

    await worktrees().nth(1).dragTo(worktrees().nth(0), { targetPosition: { x: 40, y: 2 } })
    await expect(worktrees()).toContainText(['redesign', 'wt-fix-nav'])

    launched = await launched.relaunch()
    await expect(worktrees()).toContainText(['redesign', 'wt-fix-nav'])
  } finally {
    await launched.close()
  }
})
