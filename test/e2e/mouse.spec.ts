import { test, expect, type Page } from '@playwright/test'
import {
  clickMenuItem,
  expectPaneText,
  focusPane,
  launchApp,
  narrowViewerToMinimum,
  pane,
  paneText,
  runInPane,
  workspaceRow,
} from './launchApp.ts'

/** The last size the probe announced — it re-announces on every resize. */
function readySize(text: string): { cols: number; rows: number } {
  const matches = [...text.matchAll(/PROBE-READY (\d+) (\d+)/g)]
  const last = matches.at(-1)
  if (last === undefined) throw new Error(`No PROBE-READY line in:\n${text}`)
  return { cols: Number(last[1]), rows: Number(last[2]) }
}

/**
 * `.xterm-screen` is sized to exactly `cols × cell width` and `rows × cell height`, and xterm
 * reports the cell a click lands in relative to that same element — so dividing its box by the
 * size the probe read off the pty gives the cell grid xterm itself uses. Clicks land mid-cell.
 */
async function cellPoint(
  window: Page,
  col: number,
  row: number,
  cols: number,
  rows: number,
): Promise<{ x: number; y: number }> {
  const box = await pane(window, 'shell').locator('.xterm-screen').boundingBox()
  if (box === null) throw new Error('The shell pane has no screen element')
  return { x: box.x + ((col - 0.5) * box.width) / cols, y: box.y + ((row - 0.5) * box.height) / rows }
}

async function clickCell(window: Page, col: number, row: number, cols: number, rows: number): Promise<void> {
  const { x, y } = await cellPoint(window, col, row, cols, rows)
  await window.mouse.click(x, y)
}

/**
 * A mouse-tracking probe has to receive the click *at the cell it was clicked in* — a report
 * that merely arrived would prove nothing.
 *
 * Both encodings are exercised. X10 carries the column as a raw `32 + col` byte, so a click past
 * column 95 is a byte above 127: the renderer→pty route that was once a UTF-8 string, which
 * turned exactly those clicks into a wrong column plus a stray keystroke.
 */
test('a mouse-tracking program receives a click at the cell it was clicked in, in both encodings', async () => {
  const { app, window, probePath, close } = await launchApp()

  try {
    await workspaceRow(window, 'frontend').click()
    // The three columns leave the terminals about 54 columns of the 1600px window —
    // narrower than the column 95 the X10 high byte needs. Hiding the file tree and giving the
    // viewer its minimum width hands the rest to the terminals, which is what a reader driving a
    // full-screen program would do too.
    await clickMenuItem(app, ['View', 'Show File Tree'])
    await expect(window.getByRole('tree', { includeHidden: true })).toHaveCount(0)
    await narrowViewerToMinimum(window)

    // The probe is a node script, and the login shell is the developer's own. Without this the
    // phase's acceptance test would fail as a 20-second poll timeout on a missing banner.
    await runInPane(window, 'shell', `command -v node > /dev/null && echo HAS''NODE || echo NO''NODE`)
    await expect
      .poll(() => paneText(window, 'shell'), { timeout: 20_000 })
      .toMatch(/HASNODE|NONODE/)
    expect(await paneText(window, 'shell'), 'the login shell has no node: use the /bin/sh probe').toContain('HASNODE')

    await runInPane(window, 'shell', `node ${probePath}`)
    await expectPaneText(window, 'shell', 'PROBE-READY')

    const { cols, rows } = readySize(await paneText(window, 'shell'))
    // The near click is a plain byte; the far one is what the old string route mangled.
    const near = 12
    const far = Math.min(cols - 2, 120)
    expect(far).toBeGreaterThan(95)
    expect(rows).toBeGreaterThan(8)

    await clickCell(window, near, 3, cols, rows)
    await expectPaneText(window, 'shell', `PROBE-CLICK X10 0 ${near} 3 M`)

    await clickCell(window, far, 5, cols, rows)
    await expectPaneText(window, 'shell', `PROBE-CLICK X10 0 ${far} 5 M`)

    await focusPane(window, 'shell')
    await window.keyboard.type('S')
    await expectPaneText(window, 'shell', 'PROBE-MODE SGR')

    await clickCell(window, near, 4, cols, rows)
    await expectPaneText(window, 'shell', `PROBE-CLICK SGR 0 ${near} 4 M`)

    await clickCell(window, far, 6, cols, rows)
    await expectPaneText(window, 'shell', `PROBE-CLICK SGR 0 ${far} 6 M`)

    // Leaves the pane at a shell prompt with mouse tracking off, rather than at a probe the
    // teardown has to kill.
    await focusPane(window, 'shell')
    await window.keyboard.type('q')
  } finally {
    await close()
  }
})
