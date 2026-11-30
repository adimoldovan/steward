import { test, expect } from '@playwright/test'
import { expectPaneText, expectPaneTextUnwrapped, launchApp, paneText, workspaceRow, type FixtureWorkspace } from './launchApp.ts'

// The command bar between the two terminals, and its commands' keyboard shortcuts.
// `frontend` (alpha1) carries the palette's own fixture command with no shortcut, so it is what
// proves the bar's click path; `billing-api` (beta1) carries the shortcut-bound fixture commands,
// so it is what proves the keyboard path and the ⇧⌘K palette-collision check.

function fixtureWorkspace(workspaces: readonly FixtureWorkspace[], id: string): FixtureWorkspace {
  const found = workspaces.find((workspace) => workspace.id === id)
  if (found === undefined) throw new Error(`The fixture no longer has a workspace ${id}`)
  return found
}

test('clicking a command-bar button runs it in the shell pane, the same rooted line the palette writes', async () => {
  const { window, workspaces, close } = await launchApp()
  const frontend = fixtureWorkspace(workspaces, 'alpha1')

  try {
    await workspaceRow(window, 'frontend').click()
    await expect.poll(() => paneText(window, 'shell'), { timeout: 20_000 }).not.toMatch(/^\s*$/)

    const button = window.getByRole('group', { name: 'Commands' }).getByRole('button', { name: 'Print Marker' })
    await expect(button).toBeVisible()
    await button.click()

    await expectPaneTextUnwrapped(window, 'shell', `( cd '${frontend.path}' && echo PALETTE-MARKER )`)
    await expectPaneText(window, 'shell', 'PALETTE-MARKER')
    // The bar's own button, not the palette, did this.
    await expect(window.getByRole('dialog', { name: 'Command Palette' })).toBeHidden()
  } finally {
    await close()
  }
})

test('⇧⌘K runs its bound command instead of opening the palette', async () => {
  const { window, workspaces, close } = await launchApp()
  const billing = fixtureWorkspace(workspaces, 'beta1')

  try {
    await workspaceRow(window, 'billing-api').click()
    await expect.poll(() => paneText(window, 'shell'), { timeout: 20_000 }).not.toMatch(/^\s*$/)

    await window.keyboard.press('Meta+Shift+K')

    await expectPaneTextUnwrapped(window, 'shell', `( cd '${billing.path}' && echo SHIFTCMDK-MARKER )`)
    await expectPaneText(window, 'shell', 'SHIFTCMDK-MARKER')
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
