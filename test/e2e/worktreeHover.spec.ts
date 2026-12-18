import { test, expect } from '@playwright/test'
import { HOVER_SHEET_DELAY_MS } from '../../src/renderer/worktreeHoverSheet.ts'
import { launchApp } from './launchApp.ts'

interface HoverTiming {
  readonly entered: Record<string, number>
  readonly shown: Record<string, number>
}

/**
 * The worktree row's details sheet (g-106). Four things a unit test cannot reach are proved here:
 * the real one-second wait, a real pointer moving between real rows, the card landing inside the
 * window rather than off its edge, and the pointer crossing onto the card without closing it.
 *
 * The fixture has no `gh`, so the PR half reads "None" — the point of this spec is the gesture and
 * the geometry. What the card says about a pull request is held in `worktreeHoverSheet.test.ts`.
 *
 * That a workspace row has no card at all, and that a rebuild re-anchors an open one, are held in
 * `sidebar.test.ts` — both need a clock the app does not give a real pointer.
 *
 * `docs-site` is the fixture's one workspace with worktrees (`wt-fix-nav`, and the plain worktree `redesign`).
 */
test('a worktree row shows its details after a long hover, and takes them away again', async () => {
  const handle = await launchApp()

  try {
    const sheet = handle.window.getByRole('tooltip', { includeHidden: true })
    const fixNav = handle.window.locator('[data-kind="worktree"]').filter({ hasText: 'wt-fix-nav' })

    // When the pointer first entered each row, and when each row's card went up. Both are read in the
    // renderer, so a slow run moves neither: the first row's card may then open before the pointer
    // reaches the second, and each card still has to keep its own row waiting the full delay.
    await handle.window.evaluate(() => {
      const timing: HoverTiming = { entered: {}, shown: {} }
      Object.assign(window, { hoverTiming: timing })
      document.addEventListener(
        'mouseover',
        (event) => {
          const label = (event.target as Element).closest('[data-kind="worktree"]')?.textContent ?? ''
          for (const name of ['redesign', 'fix-nav']) if (label.includes(name)) timing.entered[name] ??= event.timeStamp
        },
        { capture: true },
      )
      new MutationObserver(() => {
        const name = document.querySelector('[role="tooltip"] [role="heading"]')?.textContent
        if (name != null) timing.shown[name] ??= performance.now()
      }).observe(document.body, { childList: true, subtree: true })
    })

    // The pointer rests on one row for less than the delay, then moves on: a delay that did not
    // restart, or no delay at all, shows the second card too early.
    await handle.window.locator('[data-kind="worktree"]').filter({ hasText: 'redesign' }).hover()
    await handle.window.waitForTimeout(600)
    await fixNav.hover()
    await expect(sheet.getByRole('heading', { name: 'fix-nav', exact: true, includeHidden: true })).toHaveCount(1, { timeout: 10_000 })
    const { entered, shown } = await handle.window.evaluate(() => (window as unknown as { hoverTiming: HoverTiming }).hoverTiming)
    expect(Object.keys(entered), 'a row saw no mouseover').toEqual(['redesign', 'fix-nav'])
    expect(shown, 'the card was not timed').toHaveProperty('fix-nav')
    for (const [name, at] of Object.entries(shown)) {
      expect(at - entered[name]!, `the ${name} card came before the one-second delay`).toBeGreaterThanOrEqual(HOVER_SHEET_DELAY_MS)
    }
    // The workspace's own name — `fix-nav` — not the row's label, which is the folder `wt-fix-nav`
    // while this fixture worktree has no branch.
    await expect(sheet.getByRole('heading')).toHaveText('fix-nav')
    await expect(sheet.getByRole('group', { name: 'Branch' }).getByRole('definition')).toHaveText('No branch')
    // No `gh` in the fixture, so there is nothing to report about a pull request — and the card
    // says so rather than leaving the section blank.
    await expect(sheet.getByRole('group', { name: 'Pull request' }).getByRole('definition')).toHaveText('None')

    // Inside the window on every edge. The card is anchored to the row's right, which on a narrow
    // window would otherwise put it past the far edge.
    const box = (await sheet.boundingBox())!
    // Not `viewportSize()`: `electron.launch()` runs with `noDefaultViewport`, so it is always null.
    const size = await handle.window.evaluate(() => ({ width: innerWidth, height: innerHeight }))
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.y).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(size.width + 1)
    expect(box.y + box.height).toBeLessThanOrEqual(size.height + 1)

    // The pointer crosses from the row onto the card, and the card stays for as long as it rests
    // there — long past the 300 ms grace period — so its text can be selected. The rest is the
    // gesture itself: nothing marks a card that did not close.
    // One move, not steps: a slow run could spend the grace period between two of them.
    await handle.window.mouse.move(box.x + box.width / 2, box.y + 12)
    await handle.window.waitForTimeout(1000)
    await expect(sheet).toHaveCount(1)
    await sheet.getByRole('heading').selectText()
    expect(await handle.window.evaluate(() => getSelection()?.toString())).toBe('fix-nav')

    // Leaving the card for the panes takes it away.
    await handle.window.mouse.move(box.x + box.width / 2, box.y + box.height + 40, { steps: 5 })
    await expect(sheet).toHaveCount(0)
  } finally {
    await handle.close()
  }
})
