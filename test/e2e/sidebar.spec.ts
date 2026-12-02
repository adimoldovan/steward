import { test, expect } from '@playwright/test'
import { launchApp, terminalPanes, tokenColor, workspaceRow } from './launchApp.ts'

test('the sidebar renders fixture order and nesting, hides archived rows, and responds to clicks and the Next Workspace menu item', async () => {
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
      'frontend',
      'docs-site',
      'wt-fix-nav',
      'redesign',
      'Beta (2)',
      'billing-api',
      'billing-worker',
      'scratch',
    ])
    // The path left the row for its tooltip.
    await expect(window.locator('[data-kind="workspace"]').filter({ hasText: 'frontend' })).toHaveAttribute('title', `frontend\n${path('alpha1')}`)

    await expect(window.getByRole('region', { name: 'Workspaces', exact: true })).not.toContainText('old-experiment')
    await expect(window.getByRole('region', { name: 'Workspaces', exact: true })).not.toContainText('wt-old-experiment')

    await expect(window.getByText('No workspace selected', { exact: true })).toHaveCount(1)

    const frontendRow = workspaceRow(window, 'frontend')
    await frontendRow.click()
    await expect(terminalPanes(window)).toHaveCount(2)
    await expect(frontendRow).toHaveAttribute('aria-current', 'true')

    const selectedColor = await frontendRow
      .locator('[data-state]')
      .evaluate((element) => getComputedStyle(element).color)
    expect(selectedColor).toBe(await tokenColor(window, '--fg'))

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
