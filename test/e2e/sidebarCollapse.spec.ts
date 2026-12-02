import { test, expect } from '@playwright/test'
import { clickMenuItem, launchApp } from './launchApp.ts'

/**
 * The title bar's button and View ▸ Show Sidebar drive one setting, from one owner: main writes the
 * file, ticks its own checkbox and echoes the new value back (`ipc.test.ts`). Both entry points are
 * driven here, because either could be wired to a state of its own and still look right on its own.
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
    const sidebar = handle.window.getByRole('region', { name: 'Workspaces', exact: true })
    await expect(sidebar).toBeVisible()
    const openWidth = await railWidth()
    const panesBefore = await panesWidth()
    expect(openWidth).toBeGreaterThan(100)

    await handle.window.getByRole('button', { name: 'Toggle Sidebar' }).click()

    // The rail: still visible, a fraction of the width, and the names it has no room for are gone.
    await expect.poll(railWidth).toBeLessThan(openWidth / 2)
    await expect(sidebar).toBeVisible()
    await expect(sidebar.locator('[data-kind="workspace"] [data-state]').first()).toBeHidden()

    // The panes took the width the sidebar gave up, rather than disappearing with it.
    expect(await panesWidth()).toBeGreaterThan(panesBefore)

    await clickMenuItem(handle.app, ['View', 'Show Sidebar'])
    await expect.poll(railWidth).toBeCloseTo(openWidth, 0)
    await expect(sidebar.locator('[data-kind="workspace"] [data-state]').first()).toBeVisible()

    // Collapsed again, then relaunched: the setting is on disk, not only in the window.
    await clickMenuItem(handle.app, ['View', 'Show Sidebar'])
    await expect.poll(railWidth).toBeLessThan(openWidth / 2)

    handle = await handle.relaunch()
    await expect(handle.window.getByRole('region', { name: 'Workspaces', exact: true })).toBeVisible()
    await expect.poll(railWidth).toBeLessThan(openWidth / 2)
    expect(await panesWidth()).toBeGreaterThan(panesBefore)
  } finally {
    await handle.close()
  }
})
