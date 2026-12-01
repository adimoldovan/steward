import { test, expect } from '@playwright/test'
import { launchApp, workspaceRow } from './launchApp.ts'

/**
 * Opening a git workspace reaches `runGit` (the `git:status` read), which appends to the
 * workspace's activity log file through its one chokepoint. This proves the whole chain end to
 * end — main-process writing, the `activity:log` read, and the pane's render — not just the
 * unit-tested pieces in isolation.
 */
test('opening a git workspace records a runGit call the Activity pane can show', async () => {
  const app = await launchApp()
  try {
    await workspaceRow(app.window, 'scratch').click()
    const changedFiles = app.window.getByRole('region', { name: 'Changed files' })
    await expect(changedFiles).toBeVisible()
    await expect(changedFiles.locator('[data-side]')).toHaveCount(3)

    await app.window.getByRole('button', { name: 'Activity', exact: true }).click()
    const log = app.window.getByRole('region', { name: 'Activity log' })
    await expect(log.getByRole('note', { name: 'Log file' })).toContainText('/activity/')
    await expect(log.locator('pre')).toContainText(' status --porcelain')
  } finally {
    await app.close()
  }
})
