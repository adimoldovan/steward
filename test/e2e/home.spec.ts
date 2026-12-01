import { test, expect, type Page } from '@playwright/test'
import { clickMenuItem, launchApp, workspaceRow } from './launchApp.ts'

/** `toBeVisible` passes for an element something else is drawn over, so ask what the columns' centre hits. */
async function homeIsOnTop(window: Page): Promise<boolean> {
  return window.evaluate(() => {
    const box = document.querySelector('.workspace-columns')!.getBoundingClientRect()
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
    return hit?.closest('[role="region"][aria-label="Home"]') != null
  })
}

test('Home shows while nothing is selected, and the settings button opens the settings menu', async () => {
  const { app, window, close } = await launchApp()
  const nativeTitle = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getTitle())
  try {
    const home = window.getByRole('region', { name: 'Home', exact: true })
    const homeButton = window.getByRole('navigation').getByRole('button', { name: 'Home', exact: true })
    const settingsButton = window.getByRole('button', { name: 'Settings', exact: true })
    const items = window.getByRole('menuitem')
    await expect(home).toContainText('Welcome')
    expect(await homeIsOnTop(window)).toBe(true)
    await expect(homeButton).toHaveAttribute('aria-current', 'true')

    await settingsButton.click()
    await expect(items).toHaveText(['Workspace Settings…', 'Steward Settings…'])
    await expect(items.first()).toHaveAttribute('aria-disabled', 'true')
    expect(await settingsButton.evaluate((button) => {
      const box = button.getBoundingClientRect()
      return document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)?.closest('[role="menu"]') == null
    }), 'the menu leaves the gear uncovered').toBe(true)
    await items.nth(1).click()
    await expect(window.getByRole('menu', { includeHidden: true })).toHaveCount(0)
    const appSettings = window.getByRole('region', { name: 'Steward Settings' })
    await expect(appSettings.getByRole('textbox').first()).toBeFocused()
    await expect(appSettings).toBeInViewport()

    const frontendRow = workspaceRow(window, 'frontend')
    await frontendRow.click()
    await expect(frontendRow).toHaveAttribute('aria-current', 'true')
    await expect(home).toBeHidden()
    await expect(homeButton).toHaveAttribute('aria-current', 'false')
    await expect(window.locator('.titlebar__title')).toHaveText('frontend')
    await expect.poll(nativeTitle).toBe('frontend')

    await settingsButton.click()
    await items.first().click()
    await expect(window.getByLabel('Claude Command', { exact: true })).toBeVisible()
    await window.keyboard.press('Escape')
    await expect(window.getByLabel('Claude Command', { exact: true })).toHaveCount(0)

    // The rail keeps both buttons, at one glyph each.
    await window.locator('.titlebar__sidebar-toggle').click()
    await expect(window.locator('.app-layout')).toHaveClass(/app-layout--sidebar-collapsed/)
    await expect(homeButton.getByText('Home', { exact: true })).toBeHidden()
    await homeButton.click()
    await expect(home).toBeVisible()
    await expect.poll(nativeTitle).toBe('Steward')
    expect(await homeIsOnTop(window)).toBe(true)
    await expect(frontendRow).not.toHaveAttribute('aria-current', 'true')
    await settingsButton.click()
    await expect(items).toHaveCount(2)
  } finally {
    await close()
  }
})

test('Home counts the workspaces and lists the archived worktrees, and the View menu opens it there', async () => {
  const { app, window, close } = await launchApp()
  try {
    const home = window.getByRole('region', { name: 'Home', exact: true })
    const archived = window.getByRole('region', { name: 'Archived Worktrees' })
    const stats = home.getByRole('definition')
    const archivedRows = archived.locator('.archived-row__name')
    await expect(home.getByRole('term')).toHaveText(['Workspaces', 'Worktrees', 'Parked'])
    await expect(stats).toHaveText(['5', '2', '0'])
    await expect(archivedRows).toHaveText(['old-experiment'])
    await expect(home.getByRole('button', { name: 'Add Workspace' })).toHaveText('Add Workspace…')

    await workspaceRow(window, 'frontend').click()
    await expect(home).toBeHidden()
    await clickMenuItem(app, ['View', 'Show Archived Worktrees'])
    await expect(home).toBeVisible()
    expect(await homeIsOnTop(window)).toBe(true)
    await expect(archived).toBeInViewport()
    await expect(window.locator('.archived-modal')).toHaveCount(0)

    await archived.getByRole('button', { name: 'Unarchive' }).click()
    await expect(archivedRows).toHaveCount(0)
    await expect(archived.getByRole('heading', { level: 3 })).toHaveText('No Archived Worktrees')
    await expect(stats).toHaveText(['5', '3', '0'])
    await expect(window.locator('[data-kind="worktree"]').filter({ hasText: 'wt-old-experiment' })).toBeVisible()
  } finally {
    await close()
  }
})
