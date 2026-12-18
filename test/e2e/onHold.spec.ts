import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import type { TerminalState } from '../../src/shared/session.ts'
import { launchApp, workspaceRow } from './launchApp.ts'

function running(window: Page): Promise<string[]> {
  return window.evaluate(async () => {
    const api = (window as unknown as { steward: { terminals: { state(): Promise<TerminalState> } } }).steward
    return [...(await api.terminals.state()).running]
  })
}

test('On Hold moves a worktree into its own group without stopping it, and the group stays open across a relaunch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'steward-on-hold-'))
  const extraWorkspaces = ['hold-active', 'hold-waiting'].map((id) => {
    const path = join(root, id)
    mkdirSync(path)
    return { id, name: id, path, settings: { parentID: 'alpha2' } }
  })
  let launched = await launchApp({ extraWorkspaces })
  try {
    let { window } = launched
    const worktree = (name: string) => window.locator('[data-kind="worktree"]').filter({ hasText: name })
    const group = () => window.locator('[data-kind="onHold"]').filter({ hasText: 'On Hold (1)' })
    const pickOnHold = async () => {
      await worktree('hold-waiting').click({ button: 'right' })
      await window.getByRole('menuitem', { name: 'State ▸', exact: true }).click()
      await window.getByRole('menuitem', { name: 'On Hold', exact: true }).click()
    }

    await worktree('hold-waiting').click()
    await expect.poll(() => running(window), { timeout: 20_000 }).toContain('hold-waiting')
    await pickOnHold()

    // Closed, the group still shows the selected worktree, and hides it once another row is selected.
    await expect(group()).toHaveAttribute('aria-expanded', 'false')
    await expect(worktree('hold-waiting')).toHaveCount(1)
    await workspaceRow(window, 'frontend').click()
    await expect(worktree('hold-waiting')).toHaveCount(0)
    await expect(worktree('hold-active')).toHaveCount(1)
    expect(await running(window)).toContain('hold-waiting')

    await group().click()
    await expect(worktree('hold-waiting')).toHaveCount(1)

    launched = await launched.relaunch()
    window = launched.window
    await expect(group()).toHaveAttribute('aria-expanded', 'true')
    await pickOnHold()
    await expect(group()).toHaveCount(0)
    await expect(worktree('hold-waiting')).toHaveCount(1)
  } finally {
    await launched.close()
    rmSync(root, { recursive: true, force: true })
  }
})
