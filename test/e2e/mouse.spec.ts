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
  withClipboard,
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

/** Drags across one row, optionally with ⌥ held for the whole gesture. */
async function dragRow(
  window: Page,
  row: number,
  from: number,
  to: number,
  cols: number,
  rows: number,
  option: boolean,
): Promise<void> {
  const start = await cellPoint(window, from, row, cols, rows)
  const end = await cellPoint(window, to, row, cols, rows)
  if (option) await window.keyboard.down('Alt')
  try {
    await window.mouse.move(start.x, start.y)
    await window.mouse.down()
    // Moved in steps: xterm builds a selection from move events, and one jump can read as a click.
    await window.mouse.move(end.x, end.y, { steps: 10 })
    await window.mouse.up()
  } finally {
    if (option) await window.keyboard.up('Alt')
  }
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

/**
 * ⌥-drag and copy on selection, the pair that makes terminal text reachable again. xterm's
 * `shouldForceSelection` is `macOptionClickForcesSelection && altKey` on macOS, so without the
 * option nothing overrides a program's mouse grab and the text cannot be selected at all — which
 * is what the plain drag below asserts is no longer merely assumed. The clipboard is read from
 * Electron's own module, so this proves the whole route: xterm selection → `onSelectionChange` →
 * `navigator.clipboard` → the system pasteboard.
 */
test('⌥-drag selects through a mouse-tracking program, and the selection lands on the clipboard', async () => {
  await withClipboard(async () => {
    const { app, window, probePath, close } = await launchApp()
    const clipboard = (): Promise<string> => app.evaluate(({ clipboard: board }) => board.readText())
    // Read inside the try: a throw out here would leak both the app and the fixture directory.
    let priorClipboard = ''

    try {
      priorClipboard = await clipboard()
      await workspaceRow(window, 'frontend').click()
      await clickMenuItem(app, ['View', 'Show File Tree'])
      await expect(window.getByRole('tree', { includeHidden: true })).toHaveCount(0)
      await narrowViewerToMinimum(window)

      await runInPane(window, 'shell', `command -v node > /dev/null && echo HAS''NODE || echo NO''NODE`)
      await expect.poll(() => paneText(window, 'shell'), { timeout: 20_000 }).toMatch(/HASNODE|NONODE/)
      expect(await paneText(window, 'shell'), 'the login shell has no node: use the /bin/sh probe').toContain('HASNODE')

      await runInPane(window, 'shell', `node ${probePath}`)
      await expectPaneText(window, 'shell', 'PROBE-READY')
      const { cols, rows } = readySize(await paneText(window, 'shell'))
      expect(rows).toBeGreaterThan(8)

      // The probe's own banner is the text to select: it is on screen, and its columns are known.
      const bannerRow = 1 + (await paneText(window, 'shell')).split('\n').findIndex((line) => line.includes('PROBE-READY'))
      expect(bannerRow, 'the probe banner is not on screen').toBeGreaterThan(0)

      await app.evaluate(({ clipboard: board }) => {
        board.writeText('SENTINEL-BEFORE-ANY-DRAG')
      })

      // Without ⌥ the probe owns the drag: it reports the press, and nothing is selected or copied.
      await dragRow(window, bannerRow, 3, 11, cols, rows, false)
      await expectPaneText(window, 'shell', `PROBE-CLICK X10 0 3 ${bannerRow} M`)
      expect(await clipboard(), 'a plain drag selected text a mouse-tracking program should have taken').toBe(
        'SENTINEL-BEFORE-ANY-DRAG',
      )

      // With ⌥ held, xterm keeps the drag: the text is selected and copy-on-select writes it.
      await dragRow(window, bannerRow, 3, 11, cols, rows, true)
      await expect
        .poll(clipboard, { message: '⌥-drag never put the selection on the clipboard' })
        .not.toBe('SENTINEL-BEFORE-ANY-DRAG')
      // Columns 3 to 10 of `PROBE-READY …`: the gesture ends in the left half of cell 11, so that
      // cell is not in the selection. Independent of the size the banner reports.
      expect(await clipboard(), 'the clipboard holds something other than the cells dragged over').toBe('OBE-READ')

      await focusPane(window, 'shell')
      await window.keyboard.type('q')
    } finally {
      try {
        // The machine's own clipboard is not the test's to keep, and this one ends holding a drag.
        await app.evaluate(async (electron, text: string) => {
          if (text === '') electron.clipboard.clear()
          else await electron.clipboard.writeText(text)
        }, priorClipboard)
      } catch {
        // An app that already died cannot restore it, and must still be closed.
      }
      await close()
    }
  })
})
