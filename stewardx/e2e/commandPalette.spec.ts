import { test, expect } from '@playwright/test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  expectPaneText,
  expectPaneTextUnwrapped,
  launchApp,
  paneText,
  workspaceRow,
  type FixtureWorkspace,
} from './launchApp.ts'

// `frontend` (alpha1) is the one fixture workspace `launchApp.ts` gives a command (#87/#29).
const WORKSPACE = { id: 'alpha1', name: 'frontend' }

function fixtureWorkspace(workspaces: readonly FixtureWorkspace[]): FixtureWorkspace {
  const found = workspaces.find((workspace) => workspace.id === WORKSPACE.id)
  if (found === undefined) throw new Error(`The fixture no longer has a workspace ${WORKSPACE.id}`)
  return found
}

test('Cmd+K lists the workspace commands, filters by typing, runs the highlighted one on Enter, and Escape closes it', async () => {
  const { window, workspaces, close } = await launchApp()
  const frontend = fixtureWorkspace(workspaces)

  try {
    await workspaceRow(window, 'frontend').click()
    // A live pane, so the write below lands in a running shell rather than nowhere.
    await expect.poll(() => paneText(window, 'shell'), { timeout: 20_000 }).not.toMatch(/^\s*$/)

    await window.keyboard.press('Meta+K')
    const palette = window.locator('.command-palette')
    await expect(palette).toBeVisible()
    await expect(palette.locator('.command-palette__row-title')).toHaveText(['Print Marker'])

    const field = palette.locator('.command-palette__field')
    await field.fill('nomatch-xyz')
    await expect(palette.locator('.command-palette__empty')).toHaveText('No matching commands or files.')

    await field.fill('Print')
    await expect(palette.locator('.command-palette__row-title')).toHaveText(['Print Marker'])
    await field.press('Enter')

    await expect(palette).toBeHidden()
    // The exact composed line (fact 11): a cd-scoped subshell, typed into the pty rather than
    // spawned — proof the palette wrote what `commandLine.ts` builds, not just something that runs.
    // Unwrapped: the fixture's temp-dir path routinely runs past the pane's column width, and xterm
    // hard-wraps mid-path rather than reflowing, so a plain `expectPaneText` needle can never match.
    await expectPaneTextUnwrapped(window, 'shell', `( cd '${frontend.path}' && echo PALETTE-MARKER )`)
    await expectPaneText(window, 'shell', 'PALETTE-MARKER')

    // Cmd+K opens again, and a second press closes it without activating anything.
    await window.keyboard.press('Meta+K')
    await expect(palette).toBeVisible()
    await window.keyboard.press('Meta+K')
    await expect(palette).toBeHidden()

    // Escape closes it too.
    await window.keyboard.press('Meta+K')
    await expect(palette).toBeVisible()
    await window.keyboard.press('Escape')
    await expect(palette).toBeHidden()
  } finally {
    await close()
  }
})

test('a file result opens and pins it, the same path as the file browser double-click', async () => {
  const { window, workspaces, close } = await launchApp()
  const frontend = fixtureWorkspace(workspaces)
  writeFileSync(join(frontend.path, 'notes.md'), '# Palette Notes\n', 'utf8')

  try {
    await workspaceRow(window, 'frontend').click()
    await expect.poll(() => paneText(window, 'shell'), { timeout: 20_000 }).not.toMatch(/^\s*$/)

    await window.keyboard.press('Meta+K')
    const palette = window.locator('.command-palette')
    await palette.locator('.command-palette__field').fill('notes')
    await expect(palette.locator('.command-palette__row-title')).toHaveText(['notes.md'])
    await palette.locator('.command-palette__field').press('Enter')

    await expect(palette).toBeHidden()
    const tab = window.locator('.tab', { hasText: 'notes.md' })
    await expect(tab).toBeVisible()
    // Pinned, not the file browser's single-click preview tab.
    await expect(tab).not.toHaveClass(/tab--preview/)
  } finally {
    await close()
  }
})
