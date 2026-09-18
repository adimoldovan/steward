import { test, expect } from '@playwright/test'
import { launchApp, tokenColor } from './launchApp.ts'

test('the app launches and renders the shell', async () => {
  const { window, close } = await launchApp()

  try {
    await expect(window.locator('#root')).toBeVisible()
    await expect(window.locator('.app-layout')).toBeVisible()
    expect(await window.title()).toBe('StewardX')

    const bodyBackground = await window.evaluate(() => getComputedStyle(document.body).backgroundColor)
    expect(bodyBackground).toBe(await tokenColor(window, '--bg'))
  } finally {
    await close()
  }
})
