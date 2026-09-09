import { test, expect } from '@playwright/test'
import { launchApp, workspaceRow } from './launchApp.ts'

test('the sidebar renders fixture order and nesting, hides archived rows, and responds to clicks and the menu item', async () => {
  const { app, window, workspaces, close } = await launchApp()
  const path = (id: string): string => workspaces.find((workspace) => workspace.id === id)?.path ?? id

  try {
    const rows = window.locator('.sidebar-row')
    await expect(rows).toHaveCount(9)

    const rowInfo = await rows.evaluateAll((elements) =>
      elements.map((element) => ({
        className: element.className,
        text: element.textContent?.trim() ?? '',
      })),
    )

    expect(rowInfo.map((row) => row.className)).toEqual([
      'sidebar-row sidebar-row--group',
      'sidebar-row sidebar-row--workspace',
      'sidebar-row sidebar-row--workspace',
      'sidebar-row sidebar-row--worktree',
      'sidebar-row sidebar-row--worktree',
      'sidebar-row sidebar-row--group',
      'sidebar-row sidebar-row--workspace',
      'sidebar-row sidebar-row--workspace',
      'sidebar-row sidebar-row--workspace',
    ])

    expect(rowInfo.map((row) => row.text)).toEqual([
      'Alpha (2)',
      `frontend${path('alpha1')}`,
      `docs-site${path('alpha2')}`,
      'wt-fix-nav',
      'wt-redesign',
      'Beta (2)',
      `billing-api${path('beta1')}`,
      `billing-worker${path('beta2')}`,
      `scratch${path('lonely')}`,
    ])

    await expect(window.locator('.sidebar')).not.toContainText('old-experiment')
    await expect(window.locator('.sidebar')).not.toContainText('wt-old-experiment')

    await expect(window.locator('.panes-empty')).toHaveCount(1)

    const frontendRow = workspaceRow(window, 'frontend')
    await frontendRow.click()
    await expect(window.locator('.terminal-pane')).toHaveCount(2)
    await expect(frontendRow).toHaveClass(/sidebar-row--selected/)

    const selectedColor = await frontendRow
      .locator('.sidebar-name')
      .evaluate((element) => getComputedStyle(element).color)
    expect(selectedColor).toBe('rgb(255, 255, 255)')

    // Two halves, because the middle one cannot be reached from here. The real application
    // menu is asked for the ⌃⌘] item, so the accelerator is read off the menu the app installed
    // rather than off the template. The channel is then sent, which is what the renderer — the
    // preload bridge, the sidebar subscription, the selection move — reacts to.
    //
    // What stays unproven is the item's own click handler and the native delivery of the
    // accelerator. `main.ts` sends to `BrowserWindow.getFocusedWindow()`, and an app Playwright
    // launched never becomes the active app on macOS: with the window shown and unminimised,
    // `app.focus({ steal: true })`, `BrowserWindow.focus()`, `page.bringToFront()` and a click
    // inside the window all leave `getFocusedWindow()` null (measured, not assumed). So the
    // handler would be a no-op here for a reason that never applies to a real key press, and an
    // accelerator itself is consumed by the NSMenu from an event stream Playwright never joins.
    const accelerator = await app.evaluate(({ BrowserWindow, Menu }) => {
      const view = Menu.getApplicationMenu()?.items.find((item) => item.label === 'View')
      const next = view?.submenu?.items.find((item) => item.label === 'Next Workspace')
      BrowserWindow.getAllWindows()[0]?.webContents.send('menu:selectNext')
      return next?.accelerator ?? null
    })
    expect(accelerator).toBe('Ctrl+Cmd+]')
    await expect(window.locator('.sidebar-row--selected')).toContainText('docs-site')
  } finally {
    await close()
  }
})
