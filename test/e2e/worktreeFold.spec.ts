import { test, expect } from '@playwright/test'
import { launchApp, workspaceRow } from './launchApp.ts'

/**
 * The chevron on a workspace row folds its worktrees away. Three things the unit tests cannot
 * reach are proved here: the chevron's click does not also select the row it sits on, the fold
 * survives a relaunch because it is on disk rather than in the window, and a folded workspace
 * still shows the worktree the panes are open on.
 *
 * `docs-site` is the fixture's one workspace with worktrees (`wt-fix-nav`, and the plain worktree `redesign`).
 */
test('a workspace folds its worktrees away, keeps the selected one, and comes back folded', async () => {
  let handle = await launchApp()

  try {
    const worktrees = handle.window.locator('.sidebar-row--worktree')
    const docsSite = workspaceRow(handle.window, 'docs-site')
    await expect(worktrees).toHaveCount(2)

    // A workspace with no worktrees gets no chevron at all.
    await expect(workspaceRow(handle.window, 'scratch').locator('.sidebar-fold')).toHaveCount(0)

    await docsSite.locator('.sidebar-fold').click()
    await expect(worktrees).toHaveCount(0)
    // The click stopped at the chevron: the row it sits on is not now selected.
    await expect(docsSite).not.toHaveClass(/sidebar-row--selected/)
    await expect(handle.window.locator('.panes-empty')).toHaveCount(1)
    await expect(docsSite.locator('.sidebar-fold .codicon-chevron-right')).toHaveCount(1)

    // The positive control for the two assertions above: a click on the row itself does select it
    // and does fill the panes, so neither of them is merely reading the launch state back.
    await docsSite.click()
    await expect(docsSite).toHaveClass(/sidebar-row--selected/)
    await expect(handle.window.locator('.panes-empty')).toHaveCount(0)

    // Unfolded again, so the count above is not something the fixture would show either way.
    await docsSite.locator('.sidebar-fold').click()
    await expect(worktrees).toHaveCount(2)

    // A worktree open in the panes stays on screen through its parent's fold — otherwise the
    // sidebar would show no row for what the window is actually displaying.
    const fixNav = handle.window.locator('.sidebar-row--worktree').filter({ hasText: 'wt-fix-nav' })
    await fixNav.click()
    await expect(fixNav).toHaveClass(/sidebar-row--selected/)
    await docsSite.locator('.sidebar-fold').click()
    await expect(worktrees).toHaveCount(1)
    await expect(worktrees.first()).toContainText('wt-fix-nav')

    // On disk, not only in the window. The selection does not survive a relaunch, so the fold
    // now hides both.
    handle = await handle.relaunch()
    await expect(handle.window.locator('.sidebar-row--worktree')).toHaveCount(0)
    await expect(
      workspaceRow(handle.window, 'docs-site').locator('.sidebar-fold .codicon-chevron-right'),
    ).toHaveCount(1)
  } finally {
    await handle.close()
  }
})
