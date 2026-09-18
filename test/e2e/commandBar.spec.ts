import { test, expect } from '@playwright/test'
import { expectPaneText, expectPaneTextUnwrapped, launchApp, paneText, workspaceRow, type FixtureWorkspace } from './launchApp.ts'

// task 10b: the command bar between the two terminals, and its commands' keyboard shortcuts.
// `frontend` (alpha1) carries the palette's own fixture command with no shortcut, so it is what
// proves the bar's click path; `billing-api` (beta1) carries the two shortcut-bound fixture
// commands, so it is what proves the keyboard path — and the ⇧⌘K one doubles as the task 9b
// palette-collision fix, closed here.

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

    const button = window.locator('.command-bar__command', { hasText: 'Print Marker' })
    await expect(button).toBeVisible()
    await button.click()

    await expectPaneTextUnwrapped(window, 'shell', `( cd '${frontend.path}' && echo PALETTE-MARKER )`)
    await expectPaneText(window, 'shell', 'PALETTE-MARKER')
    // The bar's own button, not the palette, did this.
    await expect(window.locator('.command-palette')).toBeHidden()
  } finally {
    await close()
  }
})

test('an empty command list shows the bar\'s empty state, not a blank strip', async () => {
  const { window, close } = await launchApp()

  try {
    // `scratch` (lonely) carries no fixture commands.
    await workspaceRow(window, 'scratch').click()
    await expect(window.locator('.command-bar__empty')).toHaveText('No commands — add one with +')
  } finally {
    await close()
  }
})

test('a bound shortcut runs its command from the keyboard, with no click at all', async () => {
  const { window, workspaces, close } = await launchApp()
  const billing = fixtureWorkspace(workspaces, 'beta1')

  try {
    await workspaceRow(window, 'billing-api').click()
    await expect.poll(() => paneText(window, 'shell'), { timeout: 20_000 }).not.toMatch(/^\s*$/)

    await window.keyboard.press('Meta+Shift+9')

    await expectPaneTextUnwrapped(window, 'shell', `( cd '${billing.path}' && echo SHORTCUT-MARKER )`)
    await expectPaneText(window, 'shell', 'SHORTCUT-MARKER')
  } finally {
    await close()
  }
})

test('⇧⌘K runs its bound command instead of opening the palette (task 9b collision, closed by 10b)', async () => {
  const { window, workspaces, close } = await launchApp()
  const billing = fixtureWorkspace(workspaces, 'beta1')

  try {
    await workspaceRow(window, 'billing-api').click()
    await expect.poll(() => paneText(window, 'shell'), { timeout: 20_000 }).not.toMatch(/^\s*$/)

    await window.keyboard.press('Meta+Shift+K')

    await expectPaneTextUnwrapped(window, 'shell', `( cd '${billing.path}' && echo SHIFTCMDK-MARKER )`)
    await expectPaneText(window, 'shell', 'SHIFTCMDK-MARKER')
    await expect(window.locator('.command-palette')).toBeHidden()

    // Bare ⌘K is unaffected: it still opens the palette, not a command.
    await window.keyboard.press('Meta+K')
    await expect(window.locator('.command-palette')).toBeVisible()
    await window.keyboard.press('Escape')
    await expect(window.locator('.command-palette')).toBeHidden()
  } finally {
    await close()
  }
})
