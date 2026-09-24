import { test, expect } from '@playwright/test'
import { launchApp } from './launchApp.ts'

/**
 * The worktree row's details sheet (g-106). Four things a unit test cannot reach are proved here:
 * the real three-second wait, a real pointer moving between real rows, the card landing inside the
 * window rather than off its edge, and the pointer passing straight through it.
 *
 * The fixture has no `gh`, so the PR half reads "None" — the point of this spec is the gesture and
 * the geometry. What the card says about a pull request is held in `worktreeHoverSheet.test.ts`.
 *
 * That a workspace row has no card at all, and that a rebuild re-anchors an open one, are held in
 * `sidebar.test.ts` — both need a clock the app does not give a real pointer.
 *
 * `docs-site` is the fixture's one workspace with worktrees (`wt-fix-nav`, `wt-redesign`).
 */
test('a worktree row shows its details after a long hover, and takes them away again', async () => {
  const handle = await launchApp()

  try {
    const sheet = handle.window.locator('.worktree-sheet')
    const fixNav = handle.window.locator('.sidebar-row--worktree').filter({ hasText: 'wt-fix-nav' })

    // Nothing at all while the pointer is merely passing: the whole point of the three seconds. The
    // waits are real, not a `toHaveCount(0)` that would resolve on its first poll and pass against
    // any delay at all.
    await fixNav.hover()
    await handle.window.waitForTimeout(1200)
    await expect(sheet).toHaveCount(0)
    await handle.window.locator('.sidebar-row--worktree').filter({ hasText: 'wt-redesign' }).hover()
    await handle.window.waitForTimeout(1200)
    await expect(sheet).toHaveCount(0)

    await fixNav.hover()
    await expect(sheet).toHaveCount(1, { timeout: 10_000 })
    // The workspace's own name — `fix-nav` — not the row's label, which is the folder `wt-fix-nav`
    // while this fixture worktree has no branch.
    await expect(sheet.locator('.worktree-sheet__name')).toHaveText('fix-nav')
    await expect(sheet.locator('.worktree-sheet__branch')).toHaveText('No branch')
    // No `gh` in the fixture, so there is nothing to report about a pull request — and the card
    // says so rather than leaving the section blank.
    await expect(sheet.locator('.worktree-sheet__empty')).toHaveText('None')

    // Inside the window on every edge. The card is anchored to the row's right, which on a narrow
    // window would otherwise put it past the far edge.
    const box = (await sheet.boundingBox())!
    // Not `viewportSize()`: `electron.launch()` runs with `noDefaultViewport`, so it is always null.
    const size = await handle.window.evaluate(() => ({ width: innerWidth, height: innerHeight }))
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.y).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(size.width + 1)
    expect(box.y + box.height).toBeLessThanOrEqual(size.height + 1)

    // `pointer-events: none`: the card hangs over the panes, and hit-testing its own middle finds
    // what is underneath rather than the card — so a click meant for a pane still reaches it.
    const centre: [number, number] = [box.x + box.width / 2, box.y + box.height / 2]
    const under = await handle.window.evaluate(([x, y]) => document.elementFromPoint(x, y)?.className ?? '', centre)
    expect(under).not.toContain('worktree-sheet')

    // Moving there takes the pointer off the row, which closes the card.
    await handle.window.mouse.move(centre[0], centre[1])
    await expect(sheet).toHaveCount(0)
  } finally {
    await handle.close()
  }
})
