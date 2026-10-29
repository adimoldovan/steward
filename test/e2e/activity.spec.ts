import { test, expect } from '@playwright/test'
import { launchApp, workspaceRow } from './launchApp.ts'

/**
 * Opening a git workspace reaches `runGit` (the `git:status` read), which records into
 * the Activity pane's in-memory log through its one chokepoint. This proves the whole chain end to
 * end — main-process recording, the `activity:entries` read, and the pane's render — not just the
 * unit-tested pieces in isolation.
 */
test('opening a git workspace records a runGit call the Activity pane can show', async () => {
  const app = await launchApp()
  try {
    await workspaceRow(app.window, 'scratch').click()
    await expect(app.window.locator('.changed-files')).toBeVisible()
    await expect(app.window.locator('.changed-file-row')).toHaveCount(3)

    await app.window.locator('.activity-pane__header').click()
    await expect(app.window.locator('.activity-row')).not.toHaveCount(0)
    await expect(app.window.locator('.activity-row__command', { hasText: 'status' }).first()).toBeVisible()
  } finally {
    await app.close()
  }
})
