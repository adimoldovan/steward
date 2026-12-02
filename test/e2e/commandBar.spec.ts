import { test, expect } from '@playwright/test'
import { expectPaneText, launchApp, pane, paneText, runInPane, terminalPanes, workspaceRow } from './launchApp.ts'

// The shell's tab strip. `frontend` (alpha1) carries the fixture's one command. The palette's
// filtering, Escape and ⌘K toggle are `commandPalette.test.ts`'s; ⇧⌘K is `main.test.ts`'s.

test('a command tab runs its command in its own pane, zsh shows the shell again, and Cmd+K runs a command by name', async () => {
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

    await window.keyboard.press('Meta+K')
    const palette = window.getByRole('dialog', { name: 'Command Palette' })
    await expect(palette).toBeVisible()
    await expect(palette.getByRole('option')).toHaveCount(1)
    await expect(palette.getByRole('option')).toHaveAccessibleName('Print Marker')
    const field = palette.getByLabel('Search commands & files')
    await field.fill('Print')
    await field.press('Enter')
    await expect(palette).toBeHidden()
    await expect(tab).toHaveAttribute('aria-selected', 'true')
    await expect(pane(window, 'shell')).toBeHidden()
  } finally {
    await close()
  }
})
