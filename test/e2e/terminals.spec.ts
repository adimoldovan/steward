import { test, expect } from '@playwright/test'
import { expectPaneText, expectPaneTextUnwrapped, expectPaneVisible, focusPane, launchApp, terminalPanes, openedExternally, pane, paneText, runInPane, stubOpenExternal, tokenColor, UNSANDBOXED, withClipboard, workspaceRow } from './launchApp.ts'

// `echo MARK''ER` prints `MARKER` while the line the shell echoes back keeps the quotes, so a
// match on the marker is a match on the command's *output*, never on the keystrokes.
const MARKER = "MARK''ER"

test('both panes run in the workspace directory, and a live workspace reads running in the sidebar', async () => {
  const { window, workspaces, close } = await launchApp()
  const frontend = workspaces.find((workspace) => workspace.id === 'alpha1')!

  try {
    await workspaceRow(window, 'frontend').click()
    await expect(terminalPanes(window)).toHaveCount(2)

    await expectPaneVisible(window, 'claude')
    await expectPaneVisible(window, 'shell')

    // The claude pane runs the fixture's stand-in command, typed into its login shell by the
    // session manager — so seeing it is proof the auto-run path fired, not just that a shell came up.
    await expectPaneText(window, 'claude', '/bin/cat')

    // Behind a marker the prompt cannot supply: a developer's own PS1 may well print the cwd, and
    // then a bare `pwd -P` would pass without ever running.
    //
    // Skipped under STEWARD_E2E_NO_SANDBOX, which is the agent sandbox and nowhere else: a `-l -i`
    // shell there loads a profile that `cd`s on startup whatever directory it was spawned in, so
    // the pane reports the repo root. That is the environment's shell, not the app's cwd.
    if (!UNSANDBOXED) {
      await runInPane(window, 'shell', 'echo PWD-$(pwd -P)')
      // The temp path is long enough to wrap in a narrow pane.
      await expectPaneTextUnwrapped(window, 'shell', `PWD-${frontend.path}`)
    }

    // Off the selection, so the running colour is the row's own rather than the selection's.
    await workspaceRow(window, 'docs-site').click()
    const frontendName = workspaceRow(window, 'frontend').locator('[data-state]')
    await expect(frontendName).toHaveAttribute('data-state', 'running')
    await expect(frontendName).toHaveCSS('color', await tokenColor(window, '--fg'))

    const idleName = workspaceRow(window, 'billing-api').locator('[data-state]')
    await expect(idleName).toHaveAttribute('data-state', 'idle')
    await expect(idleName).toHaveCSS('color', await tokenColor(window, '--fg-muted'))
  } finally {
    await close()
  }
})

test('leaving a workspace and coming back replays its output and the pane still takes input', async () => {
  const { window, close } = await launchApp()

  try {
    await workspaceRow(window, 'frontend').click()
    await runInPane(window, 'shell', `echo ${MARKER}-ONE`)
    await expectPaneText(window, 'shell', 'MARKER-ONE')

    // The other workspace's own panes, not the first one's: its stand-in has to come up before
    // the absence below means anything.
    await workspaceRow(window, 'docs-site').click()
    await expectPaneVisible(window, 'claude')
    await expectPaneText(window, 'claude', '/bin/cat')
    expect(await paneText(window, 'shell')).not.toContain('MARKER-ONE')

    await workspaceRow(window, 'frontend').click()
    await expectPaneText(window, 'shell', 'MARKER-ONE')

    await runInPane(window, 'shell', `echo ${MARKER}-TWO`)
    await expectPaneText(window, 'shell', 'MARKER-TWO')
  } finally {
    await close()
  }
})

test('a pane whose process exits offers the restart affordance and comes back live', async () => {
  const { window, close } = await launchApp()

  try {
    await workspaceRow(window, 'frontend').click()
    await runInPane(window, 'shell', 'exit')
    await expectPaneText(window, 'shell', '[process exited')

    const dead = await paneText(window, 'shell')
    await focusPane(window, 'shell')
    await window.keyboard.press('Enter')
    // The replacement shell's first output, so the marker below is typed into a live line editor.
    await expect.poll(() => paneText(window, 'shell'), { timeout: 20_000 }).not.toBe(dead)

    await runInPane(window, 'shell', `echo ${MARKER}-BACK`)
    await expectPaneText(window, 'shell', 'MARKER-BACK')
  } finally {
    await close()
  }
})

test('a real launch installs the WebGL renderer on both panes, and it is still there after the context-loss grace', async () => {
  const { window, close } = await launchApp({ webglTerminal: true })

  try {
    await workspaceRow(window, 'frontend').click()
    const kinds = ['claude', 'shell'] as const
    for (const kind of kinds) {
      await expectPaneVisible(window, kind)
      await expect(pane(window, kind).locator('canvas').first()).toBeAttached()
      await expect(pane(window, kind).locator('.xterm-rows')).toHaveCount(0)
    }
    // The addon waits 3s after a lost context before it gives up, and the pane then goes back to
    // DOM rows. A check made only at mount would pass through that.
    await window.waitForTimeout(3_500)
    for (const kind of kinds) await expect(pane(window, kind).locator('.xterm-rows')).toHaveCount(0)
  } finally {
    await close()
  }
})

const PUNYCODE_LINK = new URL('https://ex\u0430mple.invalid/term').href

test('clicking an OSC 8 link in a pane opens it in the default browser, with no confirm dialog', async () => {
  // The drag below selects text, and a selection is copied to the system pasteboard.
  await withClipboard(async () => {
    const { app, window, close } = await launchApp()

    try {
      await stubOpenExternal(app)
      const dialogs: string[] = []
      window.on('dialog', (dialog) => {
        dialogs.push(dialog.message())
        void dialog.dismiss()
      })

      await workspaceRow(window, 'frontend').click()
      // The quotes split the marker, so only the printed link reads `LINKTEXT`, not the echoed command.
      // `\320\260` is a Cyrillic "а" in UTF-8: the tooltip has to show the punycode host the browser opens.
      await runInPane(window, 'shell', String.raw`printf '\033]8;;https://ex\320\260mple.invalid/term\033\\%s\033]8;;\033\\\n' LINK''TEXT`)
      await expectPaneText(window, 'shell', 'LINKTEXT')

      const row = pane(window, 'shell').locator('.xterm-rows > div', { hasText: /^LINKTEXT/ })
      // The row sits under `.xterm-screen`, which takes the pointer events, so click by coordinates.
      const box = (await row.boundingBox())!
      const y = box.y + box.height / 2
      await window.mouse.move(box.x + 10, y)
      await expect(pane(window, 'shell')).toHaveAttribute('title', PUNYCODE_LINK)

      // A drag inside the link selects text instead of opening it.
      await window.mouse.down()
      await window.mouse.move(box.x + 40, y, { steps: 4 })
      await window.mouse.up()
      // A click away from the link clears the selection, so only the button check stops the middle-click.
      await window.mouse.click(box.x + 200, y + box.height)
      await window.mouse.move(box.x + 10, y)
      await window.mouse.down({ button: 'middle' })
      await window.mouse.up({ button: 'middle' })
      await window.mouse.down()
      await window.mouse.up()

      // The plain click is the positive control: it opens the link, and the drag and middle-click did not.
      await expect.poll(() => openedExternally(app)).toEqual([PUNYCODE_LINK])
      expect(dialogs).toEqual([])
    } finally {
      await close()
    }
  })
})
