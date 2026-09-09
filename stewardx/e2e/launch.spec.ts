import { test, expect, _electron as electron } from '@playwright/test'

test('the app launches and renders the shell', async () => {
  const app = await electron.launch({ args: ['.'] })
  const window = await app.firstWindow()

  try {
    await expect(window.locator('#root')).toBeVisible()
    await expect(window.locator('.codicon')).toBeVisible()
    expect(await window.title()).toBe('StewardX')
  } finally {
    await app.close()
  }
})
