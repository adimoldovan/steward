import { test, expect } from '@playwright/test'
import { expectPaneText, expectPaneVisible, focusPane, launchApp, pane, runInPane, withClipboard, workspaceRow } from './launchApp.ts'

// Printed by the shell, so the marker never appears in the line the user typed.
const MARKER = 'COPYMARKER-42'

/**
 * Copy out of a terminal pane is the one Edit-menu role the app cannot do without, and nothing so
 * far had confirmed that Blink treats Copy as available when the only selection is xterm's own.
 * The selection here is made with the real mouse, and the copy and paste are `webContents.copy()`
 * and `webContents.paste()` — the two calls Electron's `copy` and `paste` roles make, and the only
 * reachable half of them: a role runs through the native menu delegate, so a role item's `click()`
 * does nothing when called from the main process. That leaves the native leg unproven — the items'
 * presence is asserted here, their accelerators by `test/main/menu.test.ts`, and the NSMenu's
 * handling of a real key press by neither, because an accelerator is consumed from an event stream
 * Playwright's synthesised input never joins.
 */
test('a selection in one terminal pane copies through the Edit menu and pastes into the other', async () => {
  await withClipboard(async () => {
    const { app, window, close } = await launchApp()
    // Read inside the try: a throw out here would leak both the app and the fixture directory.
    let priorClipboard = ''

    try {
      priorClipboard = await app.evaluate(({ clipboard }) => clipboard.readText())
      await workspaceRow(window, 'frontend').click()
      await runInPane(window, 'shell', `echo COPY''MARKER-42`)
      await expectPaneText(window, 'shell', MARKER)

      // Triple-click is xterm's own select-the-line gesture, so the selection is the terminal's.
      // Driven through the raw mouse: xterm's row divs sit under the screen element, which
      // Playwright's actionability check reads as an interception.
      const rows = pane(window, 'shell').locator('.xterm-rows > div')
      const line = await rows.filter({ hasText: MARKER }).first().boundingBox()
      if (line === null) throw new Error('The marker line is not rendered')
      await window.mouse.click(line.x + line.width / 4, line.y + line.height / 2, { clickCount: 3 })

      const hasCopyItem = await app.evaluate(({ BrowserWindow, Menu, clipboard }) => {
        clipboard.clear()
        const edit = Menu.getApplicationMenu()?.items.find((item) => item.label === 'Edit')
        const copyItem = edit?.submenu?.items.find((item) => item.role === 'copy')
        BrowserWindow.getAllWindows()[0]?.webContents.copy()
        return copyItem !== undefined
      })
      expect(hasCopyItem).toBe(true)
      await expect
        .poll(() => app.evaluate(async ({ clipboard }) => (await clipboard.readText()).trim()), { timeout: 10_000 })
        .toBe(MARKER)

      // The other pane runs the fixture's `/bin/cat`, so anything pasted into it comes straight back.
      await focusPane(window, 'claude')
      const hasPasteItem = await app.evaluate(({ BrowserWindow, Menu }) => {
        const edit = Menu.getApplicationMenu()?.items.find((item) => item.label === 'Edit')
        const pasteItem = edit?.submenu?.items.find((item) => item.role === 'paste')
        BrowserWindow.getAllWindows()[0]?.webContents.paste()
        return pasteItem !== undefined
      })
      expect(hasPasteItem).toBe(true)
      await expectPaneVisible(window, 'claude')
      await expectPaneText(window, 'claude', MARKER)
    } finally {
      try {
        // The machine's own clipboard is not the test's to keep.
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
