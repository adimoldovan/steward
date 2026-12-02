import { test, expect, type Page } from '@playwright/test'
import { launchApp, workspaceRow } from './launchApp.ts'

/** `toBeVisible` passes for an element something else is drawn over, so ask what the columns' centre hits. */
async function homeIsOnTop(window: Page): Promise<boolean> {
  return window.evaluate(() => {
    const box = document.querySelector('.workspace-columns')!.getBoundingClientRect()
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
    return hit?.closest('[role="region"][aria-label="Home"]') != null
  })
}

test('Home shows while nothing is selected, and the settings button opens Steward Settings there', async () => {
  const { app, window, close } = await launchApp()
  const nativeTitle = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getTitle())
  try {
    const home = window.getByRole('region', { name: 'Home', exact: true })
    const homeButton = window.getByRole('navigation').getByRole('button', { name: 'Home', exact: true })
    const settingsButton = window.getByRole('button', { name: 'Settings', exact: true })
    await expect(home.getByRole('heading', { level: 1 })).toHaveText(/^Good (morning|afternoon|evening)(, .+)?$/)
    expect(await homeIsOnTop(window)).toBe(true)
    await expect(homeButton).toHaveAttribute('aria-current', 'true')

    await settingsButton.click()
    await expect(window.getByRole('menu', { includeHidden: true })).toHaveCount(0)
    const appSettings = window.getByRole('region', { name: 'Steward Settings' })
    await expect(appSettings.getByRole('textbox').first()).toBeFocused()
    await expect(appSettings).toBeInViewport()

    const frontendRow = workspaceRow(window, 'frontend')
    await frontendRow.click()
    await expect(frontendRow).toHaveAttribute('aria-current', 'true')
    await expect(home).toBeHidden()
    await expect(homeButton).toHaveAttribute('aria-current', 'false')
    await expect(window.getByRole('banner').getByRole('heading', { level: 1 })).toHaveText('frontend')
    await expect.poll(nativeTitle).toBe('frontend')

    // From a workspace too, the gear leaves it for Home's settings.
    await settingsButton.click()
    await expect(home).toBeVisible()
    await expect(appSettings).toBeInViewport()
    await expect(frontendRow).not.toHaveAttribute('aria-current', 'true')
    await frontendRow.click()

    // The rail keeps both buttons, at one glyph each.
    const toggle = window.getByRole('button', { name: 'Toggle Sidebar', exact: true })
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await expect(homeButton.getByText('Home', { exact: true })).toBeHidden()
    await homeButton.click()
    await expect(home).toBeVisible()
    await expect.poll(nativeTitle).toBe('Steward')
    expect(await homeIsOnTop(window)).toBe(true)
    await expect(frontendRow).not.toHaveAttribute('aria-current', 'true')
    await settingsButton.click()
    await expect(appSettings).toBeInViewport()
  } finally {
    await close()
  }
})
