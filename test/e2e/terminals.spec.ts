import { test, expect } from '@playwright/test'
import { expectPaneText, expectPaneTextUnwrapped, expectPaneVisible, focusPane, launchApp, pane, paneText, runInPane, tokenColor, UNSANDBOXED, workspaceRow } from './launchApp.ts'

// `echo MARK''ER` prints `MARKER` while the line the shell echoes back keeps the quotes, so a
// match on the marker is a match on the command's *output*, never on the keystrokes.
const MARKER = "MARK''ER"

test('both panes run in the workspace directory, and a live workspace reads running in the sidebar', async () => {
  const { window, workspaces, close } = await launchApp()
  const frontend = workspaces.find((workspace) => workspace.id === 'alpha1')!

  try {
    await workspaceRow(window, 'frontend').click()
    await expect(window.locator('.terminal-pane')).toHaveCount(2)

    await expectPaneVisible(window, 'claude')
    await expectPaneVisible(window, 'shell')

    // The claude pane runs the fixture's stand-in command, typed into its login shell by the
    // session manager — so seeing it is proof the auto-run path fired, not just that a shell came up.
    await expectPaneText(window, 'claude', '/bin/cat')

    // Behind a marker the prompt cannot supply: a developer's own PS1 may well print the cwd, and
    // then a bare `pwd -P` would pass without ever running.
    //
    // Skipped under STEWARDX_E2E_NO_SANDBOX, which is the agent sandbox and nowhere else: a `-l -i`
    // shell there loads a profile that `cd`s on startup whatever directory it was spawned in, so
    // the pane reports the repo root. That is the environment's shell, not the app's cwd.
    if (!UNSANDBOXED) {
      await runInPane(window, 'shell', 'echo PWD-$(pwd -P)')
      // The temp path is long enough to wrap in a narrow pane.
      await expectPaneTextUnwrapped(window, 'shell', `PWD-${frontend.path}`)
    }

    // Off the selection, so the running colour is the row's own rather than the selection's.
    await workspaceRow(window, 'docs-site').click()
    const frontendName = workspaceRow(window, 'frontend').locator('.sidebar-name')
    await expect(frontendName).toHaveClass(/name-running/)
    await expect(frontendName).toHaveCSS('color', await tokenColor(window, '--fg'))

    const idleName = workspaceRow(window, 'billing-api').locator('.sidebar-name')
    await expect(idleName).toHaveClass(/name-idle/)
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
