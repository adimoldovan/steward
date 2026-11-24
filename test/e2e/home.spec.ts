import { test, expect, type Locator, type Page } from '@playwright/test'
import { SIDEBAR_MIN_PX } from '../../src/shared/sidebarWidth.ts'
import { clickMenuItem, launchApp, workspaceRow } from './launchApp.ts'

/** `toBeVisible` passes for an element something else is drawn over, so ask what the columns' centre hits. */
async function homeIsOnTop(window: Page): Promise<boolean> {
  return window.evaluate(() => {
    const box = document.querySelector('.workspace-columns')!.getBoundingClientRect()
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
    return hit?.closest('.home-view') != null
  })
}

test('Home shows while nothing is selected, and the settings button opens the settings menu', async () => {
  const { app, window, close } = await launchApp()
  const nativeTitle = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getTitle())
  try {
    const home = window.locator('.home-view')
    const homeButton = window.locator('.sidebar-nav [title="Home"]')
    const settingsButton = window.locator('.sidebar-footer [aria-label="Settings"]')
    const items = window.locator('.file-tree-menu__item')
    await expect(home).toContainText('Welcome')
    expect(await homeIsOnTop(window)).toBe(true)
    await expect(homeButton).toHaveAttribute('aria-current', 'true')

    await settingsButton.click()
    await expect(items).toHaveText(['Workspace Settings…', 'Steward Settings…'])
    await expect(items.first()).toHaveAttribute('aria-disabled', 'true')
    expect(await window.evaluate(() => {
      const box = document.querySelector('.sidebar-footer [aria-label="Settings"]')!.getBoundingClientRect()
      return document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)?.closest('.file-tree-menu') == null
    }), 'the menu leaves the gear uncovered').toBe(true)
    await items.nth(1).click()
    await expect(window.locator('.file-tree-menu')).toHaveCount(0)
    await expect(window.locator('.app-settings input').first()).toBeFocused()
    await expect(window.locator('.app-settings')).toBeInViewport()

    const frontendRow = workspaceRow(window, 'frontend')
    await frontendRow.click()
    await expect(frontendRow).toHaveClass(/sidebar-row--selected/)
    await expect(home).toBeHidden()
    await expect(homeButton).toHaveAttribute('aria-current', 'false')
    await expect(window.locator('.titlebar__title')).toHaveText('frontend')
    await expect.poll(nativeTitle).toBe('frontend')

    await settingsButton.click()
    await items.first().click()
    await expect(window.locator('.settings-prompt__field--claude')).toBeVisible()
    await window.keyboard.press('Escape')
    await expect(window.locator('.settings-prompt__field--claude')).toHaveCount(0)

    // The rail keeps both buttons, at one glyph each.
    await window.locator('.titlebar__sidebar-toggle').click()
    await expect(window.locator('.app-layout')).toHaveClass(/app-layout--sidebar-collapsed/)
    await expect(homeButton.locator('.sidebar-nav-item__label')).toBeHidden()
    await homeButton.click()
    await expect(home).toBeVisible()
    await expect.poll(nativeTitle).toBe('Steward')
    expect(await homeIsOnTop(window)).toBe(true)
    await expect(frontendRow).not.toHaveClass(/sidebar-row--selected/)
    await settingsButton.click()
    await expect(items).toHaveCount(2)
  } finally {
    await close()
  }
})

test('Home, Pull Requests and Tasks are three tiles side by side, stacked on the rail', async () => {
  const { window, close } = await launchApp()
  try {
    const box = async (locator: Locator) => (await locator.boundingBox())!
    const homeTile = window.locator('.sidebar-nav [title="Home"]')
    const pullsTile = window.locator('.sidebar-nav [title="Pull Requests"]')
    await expect(pullsTile).toBeVisible()

    const home = await box(homeTile)
    const pulls = await box(pullsTile)
    const row = await box(workspaceRow(window, 'frontend'))
    expect(pulls.y).toBe(home.y)
    // The short labels get equal tiles. The long one is never narrower, and never cut.
    expect(pulls.width).toBeGreaterThanOrEqual(home.width)
    const tasks = await box(window.locator('.sidebar-nav [title="Tasks"]'))
    expect(tasks.y).toBe(home.y)
    expect(tasks.width).toBeCloseTo(home.width, 1)
    expect(tasks.x - (pulls.x + pulls.width)).toBeGreaterThan(0)
    expect(pulls.x - (home.x + home.width)).toBeGreaterThan(0)
    expect(home.height).toBeGreaterThanOrEqual(row.height)
    expect((await box(window.locator('.sidebar-footer [aria-label="Settings"]'))).height, 'the footer keeps its small buttons').toBe(28)

    await window.locator('.app-layout').evaluate((layout: HTMLElement, width) => layout.style.setProperty('--sidebar-width', `${width}px`), SIDEBAR_MIN_PX)
    expect((await box(window.locator('.sidebar-shell'))).width, 'the sidebar is at its minimum width').toBe(SIDEBAR_MIN_PX)
    // Fractional widths: scrollWidth rounds, and hides an ellipsis that a sub-pixel overflow brings.
    expect(await pullsTile.locator('.sidebar-nav-item__label').evaluate((label) => {
      const text = document.createRange()
      text.selectNodeContents(label)
      return text.getBoundingClientRect().width <= label.getBoundingClientRect().width
    }), 'the label fits').toBe(true)

    await window.locator('.titlebar__sidebar-toggle').click()
    await expect(window.locator('.app-layout')).toHaveClass(/app-layout--sidebar-collapsed/)
    await expect(homeTile.locator('.sidebar-nav-item__label')).toBeHidden()
    const railHome = await box(homeTile)
    const railPulls = await box(pullsTile)
    expect(railPulls.y).toBeGreaterThanOrEqual(railHome.y + railHome.height)
    expect(railHome.x + railHome.width).toBeLessThanOrEqual(44)
  } finally {
    await close()
  }
})

test('Home counts the workspaces and lists the archived worktrees, and the View menu opens it there', async () => {
  const { app, window, close } = await launchApp()
  try {
    const home = window.locator('.home-view')
    const stats = window.locator('.home-stat__value')
    const archivedRows = window.locator('.archived-row__name')
    await expect(window.locator('.home-stat__label')).toHaveText(['Workspaces', 'Worktrees', 'Parked'])
    await expect(stats).toHaveText(['5', '2', '0'])
    await expect(archivedRows).toHaveText(['old-experiment'])
    await expect(window.locator('.home-view__add')).toHaveText('Add Workspace…')

    await workspaceRow(window, 'frontend').click()
    await expect(home).toBeHidden()
    await clickMenuItem(app, ['View', 'Show Archived Worktrees'])
    await expect(home).toBeVisible()
    expect(await homeIsOnTop(window)).toBe(true)
    await expect(window.locator('.archived-section')).toBeInViewport()
    await expect(window.locator('.archived-modal')).toHaveCount(0)

    await window.locator('.archived-row__action', { hasText: 'Unarchive' }).click()
    await expect(archivedRows).toHaveCount(0)
    await expect(window.locator('.archived-empty__title')).toHaveText('No Archived Worktrees')
    await expect(stats).toHaveText(['5', '3', '0'])
    await expect(window.locator('.sidebar-row--worktree').filter({ hasText: 'wt-old-experiment' })).toBeVisible()
  } finally {
    await close()
  }
})
