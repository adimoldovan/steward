import { test, expect } from '@playwright/test'
import { clickMenuItem, launchApp } from './launchApp.ts'

/**
 * The title bar's button and View ▸ Show Sidebar drive one setting, from one owner: main writes the
 * file, ticks its own checkbox and echoes the new value back. Both halves are proved here, because
 * either could be wired to a state of its own and still look right on its own.
 *
 * The widths are the other half. A collapse leaves a rail — narrow, still there — and the panes
 * beside it keep the rest of the window: an earlier version dropped the sidebar out of the grid
 * altogether, which slid the panes into its empty track and emptied the window.
 */
test('the sidebar collapses to a rail from the title bar and the menu, and comes back collapsed after a relaunch', async () => {
  let handle = await launchApp()
  const railWidth = async (): Promise<number> =>
    (await handle.window.getByRole('region', { name: 'Workspaces', exact: true }).boundingBox())?.width ?? 0
  const panesWidth = async (): Promise<number> =>
    (await handle.window.locator('.workspace-columns').boundingBox())?.width ?? 0

  try {
    const layout = handle.window.locator('.app-layout')
    const sidebar = handle.window.getByRole('region', { name: 'Workspaces', exact: true })
    await expect(sidebar).toBeVisible()
    const openWidth = await railWidth()
    const panesBefore = await panesWidth()
    expect(openWidth).toBeGreaterThan(100)

    await handle.window.getByRole('button', { name: 'Toggle Sidebar' }).click()
    await expect(layout).toHaveClass(/app-layout--sidebar-collapsed/)

    // The rail: still visible, a fraction of the width, and the names it has no room for are gone.
    await expect(sidebar).toBeVisible()
    expect(await railWidth()).toBeLessThan(openWidth / 2)
    await expect(sidebar.locator('[data-kind="workspace"] [data-state]').first()).toBeHidden()

    // The panes took the width the sidebar gave up, rather than disappearing with it.
    expect(await panesWidth()).toBeGreaterThan(panesBefore)

    // The menu item the button did not touch directly: main ticks it, so it reads back unchecked.
    const checkedAfterButton = await handle.app.evaluate(({ Menu }) => {
      const item = Menu.getApplicationMenu()?.getMenuItemById('view-show-sidebar')
      if (item === undefined || item === null) throw new Error('View ▸ Show Sidebar is not in the menu')
      return item.checked
    })
    expect(checkedAfterButton).toBe(false)

    await clickMenuItem(handle.app, ['View', 'Show Sidebar'])
    await expect(layout).not.toHaveClass(/app-layout--sidebar-collapsed/)
    await expect(sidebar.locator('[data-kind="workspace"] [data-state]').first()).toBeVisible()

    // Collapsed again, then relaunched: the setting is on disk, not only in the window.
    await clickMenuItem(handle.app, ['View', 'Show Sidebar'])
    await expect(layout).toHaveClass(/app-layout--sidebar-collapsed/)

    handle = await handle.relaunch()
    await expect(handle.window.locator('.app-layout')).toHaveClass(/app-layout--sidebar-collapsed/)
    await expect(handle.window.getByRole('region', { name: 'Workspaces', exact: true })).toBeVisible()
    expect(await panesWidth()).toBeGreaterThan(panesBefore)
  } finally {
    await handle.close()
  }
})
