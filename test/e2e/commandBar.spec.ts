import { test, expect } from '@playwright/test'
import { expectPaneText, launchApp, pane, paneText, runInPane, terminalPanes, workspaceRow } from './launchApp.ts'

// The shell's tab strip, and its commands' keyboard shortcuts.
// `frontend` (alpha1) carries the palette's own fixture command with no shortcut, so it is what
// proves the bar's click path; `billing-api` (beta1) carries the shortcut-bound fixture commands,
// so it is what proves the keyboard path and the ⇧⌘K palette-collision check.

test('a command tab runs its command in its own pane, shows its status, and zsh shows the shell again', async () => {
  const { window, close } = await launchApp()

  try {
    await workspaceRow(window, 'frontend').click()
    await expect.poll(() => paneText(window, 'shell'), { timeout: 20_000 }).not.toMatch(/^\s*$/)

    const tabs = window.getByRole('tablist', { name: 'Terminals' })
    const tab = tabs.getByRole('tab', { name: 'Print Marker' })
    await expect(tab).toHaveAttribute('data-status', 'idle')
    await tab.click()

    await expect(tab).toHaveAttribute('aria-selected', 'true')
    await expectPaneText(window, 'command', 'PALETTE-MARKER')
    await expect(tab).toHaveAttribute('data-status', 'succeeded')
    await expect(pane(window, 'shell')).toBeHidden()
    await expect(window.getByRole('dialog', { name: 'Command Palette' })).toBeHidden()

    await tabs.getByRole('tab', { name: 'zsh' }).click()
    await expect(pane(window, 'shell')).toBeVisible()
    await expect(terminalPanes(window)).toHaveCount(2)
    // Fresh output first: xterm does not repaint a hidden pane, so its rows may still be the old ones.
    await runInPane(window, 'shell', "echo SHELL''-BACK")
    await expectPaneText(window, 'shell', 'SHELL-BACK')
    expect(await paneText(window, 'shell')).not.toContain('PALETTE-MARKER')
  } finally {
    await close()
  }
})

test('⇧⌘K runs its bound command instead of opening the palette', async () => {
  const { window, close } = await launchApp()

  try {
    await workspaceRow(window, 'billing-api').click()
    await expect.poll(() => paneText(window, 'shell'), { timeout: 20_000 }).not.toMatch(/^\s*$/)

    await window.keyboard.press('Meta+Shift+K')

    await expectPaneText(window, 'command', 'SHIFTCMDK-MARKER')
    await expect(window.getByRole('dialog', { name: 'Command Palette' })).toBeHidden()

    // Bare ⌘K is unaffected: it still opens the palette, not a command.
    await window.keyboard.press('Meta+K')
    await expect(window.getByRole('dialog', { name: 'Command Palette' })).toBeVisible()
    await window.keyboard.press('Escape')
    await expect(window.getByRole('dialog', { name: 'Command Palette' })).toBeHidden()
  } finally {
    await close()
  }
})
