import { test, expect, type Page } from '@playwright/test'
import { launchApp, workspaceRow } from './launchApp.ts'

/** `toBeVisible` passes for an element something else is drawn over, so ask what the columns' centre hits. */
async function homeIsOnTop(window: Page): Promise<boolean> {
  return window.evaluate(() => {
    const box = document.querySelector('.workspace-columns')!.getBoundingClientRect()
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
    return hit?.closest('.home-view') != null
  })
}

test('Home shows while nothing is selected, and the settings button opens the settings menu', async () => {
  const { window, close } = await launchApp()
  try {
    const home = window.locator('.home-view')
    const homeButton = window.locator('.sidebar-nav .sidebar-nav-item')
    const settingsButton = window.locator('.sidebar-footer [aria-label="Settings"]')
    const items = window.locator('.file-tree-menu__item')
    await expect(home).toContainText('Welcome')
    expect(await homeIsOnTop(window)).toBe(true)
    await expect(homeButton).toHaveAttribute('aria-current', 'true')

    await settingsButton.click()
    await expect(items).toHaveText(['Workspace Settings…', 'Default Claude Command…'])
    await expect(items.first()).toHaveAttribute('aria-disabled', 'true')
    expect(await window.evaluate(() => {
      const box = document.querySelector('.sidebar-footer [aria-label="Settings"]')!.getBoundingClientRect()
      return document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)?.closest('.file-tree-menu') == null
    }), 'the menu leaves the gear uncovered').toBe(true)
    await items.nth(1).click()
    await expect(window.locator('.file-tree-menu')).toHaveCount(0)
    await expect(window.locator('.name-prompt__field')).toBeVisible()
    await window.keyboard.press('Escape')
    await expect(window.locator('.name-prompt__field')).toHaveCount(0)

    const frontendRow = workspaceRow(window, 'frontend')
    await frontendRow.click()
    await expect(frontendRow).toHaveClass(/sidebar-row--selected/)
    await expect(home).toBeHidden()
    await expect(homeButton).toHaveAttribute('aria-current', 'false')

    await settingsButton.click()
    await items.first().click()
    await expect(window.locator('.settings-prompt__field--claude')).toBeVisible()
    await window.keyboard.press('Escape')
    await expect(window.locator('.settings-prompt__field--claude')).toHaveCount(0)

    // The rail keeps both buttons, at one glyph each.
    await window.locator('.titlebar__sidebar-toggle').click()
    await expect(window.locator('.app-layout')).toHaveClass(/app-layout--sidebar-collapsed/)
    await expect(window.locator('.sidebar-nav-item__label')).toBeHidden()
    await homeButton.click()
    await expect(home).toBeVisible()
    expect(await homeIsOnTop(window)).toBe(true)
    await expect(frontendRow).not.toHaveClass(/sidebar-row--selected/)
    await settingsButton.click()
    await expect(items).toHaveCount(2)
  } finally {
    await close()
  }
})
