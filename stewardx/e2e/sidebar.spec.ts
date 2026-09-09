import { test, expect } from '@playwright/test'
import { launchApp } from './launchApp.ts'

test('the sidebar renders fixture order and nesting, hides archived rows, and responds to clicks and menu:selectNext', async () => {
  const { app, window, close } = await launchApp()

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
      'frontend~/dev/acme/frontend',
      'docs-site~/dev/acme/docs-site',
      'wt-fix-nav',
      'wt-redesign',
      'Beta (2)',
      'billing-api~/dev/acme/billing-api',
      'billing-worker~/dev/acme/billing-worker',
      'scratch~/dev/scratch',
    ])

    await expect(window.locator('.sidebar')).not.toContainText('old-experiment')
    await expect(window.locator('.sidebar')).not.toContainText('wt-old-experiment')

    await expect(window.locator('.panes-empty')).toHaveCount(1)

    const frontendRow = window.locator('.sidebar-row--workspace').first()
    await frontendRow.click()
    await expect(window.locator('.terminal-pane')).toHaveCount(2)
    await expect(frontendRow).toHaveClass(/sidebar-row--selected/)

    const selectedColor = await frontendRow
      .locator('.sidebar-name')
      .evaluate((element) => getComputedStyle(element).color)
    expect(selectedColor).toBe('rgb(255, 255, 255)')

    // ⌃⌘] is a menu accelerator now, and the native menu is what consumes it: neither a synthetic
    // keydown nor Playwright's CDP key input reaches it. So this drives the channel the menu item
    // sends, which is what the renderer half — preload bridge, sidebar subscription, selection
    // move — actually reacts to. The accelerator-to-channel binding is covered by
    // `test/main/menu.test.ts`; what stays unproven here is the native delivery itself.
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.webContents.send('menu:selectNext')
    })
    await expect(window.locator('.sidebar-row--selected')).toContainText('docs-site')
  } finally {
    await close()
  }
})
