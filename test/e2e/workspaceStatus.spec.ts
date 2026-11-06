import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { sessionKey } from '../../src/shared/session.ts'
import { expectPaneText, expectPaneVisible, focusPane, launchApp, workspaceRow } from './launchApp.ts'

test('a worktree shows working, blocked and done from the status reports of its claude pane', async () => {
  const root = mkdtempSync(join(tmpdir(), 'steward-status-'))
  // A worktree row shows its folder's name.
  const path = join(root, 'status-wt')
  mkdirSync(path)
  const { window, close } = await launchApp({
    extraWorkspaces: [
      {
        id: 'status-wt',
        name: 'status-wt',
        path,
        settings: { parentID: 'alpha2', claudeCommand: `node '${join(dirname(fileURLToPath(import.meta.url)), 'statusProbe.cjs')}'` },
      },
    ],
  })
  try {
    const row = window.locator('.sidebar-row--worktree').filter({ hasText: 'status-wt' })
    const name = row.locator('.sidebar-name')
    const icon = row.locator('.sidebar-row__icon')
    await row.click()
    await expectPaneVisible(window, 'claude')
    await expectPaneText(window, 'claude', 'STATUS-REPLY')
    await focusPane(window, 'claude')
    await expect(name).toHaveClass(/name-running/)
    await expect(icon).not.toHaveClass(/sidebar-row__icon--working/)

    await window.keyboard.press('w')
    await expect(icon).toHaveClass(/sidebar-row__icon--working/)
    await expect.poll(() => icon.evaluate((el) => el.getAnimations().length)).toBeGreaterThan(0)
    await expect(row.locator('.sidebar-row-spinner')).toHaveCount(0)

    await window.keyboard.press('t')
    await expectPaneText(window, 'claude', 'TASK-SENT')
    await expect(name).not.toHaveClass(/name-attention/)
    await expect(icon).toHaveClass(/sidebar-row__icon--working/)

    await window.keyboard.press('b')
    await expect(name).toHaveClass(/name-attention/)
    await expect(icon).not.toHaveClass(/sidebar-row__icon--working/)

    // `blocked` stays through a visit: looking at a question does not answer it.
    await workspaceRow(window, 'frontend').click()
    await expect(row).not.toHaveClass(/sidebar-row--selected/)
    const yellow = await name.evaluate((el) => getComputedStyle(el).color)
    await row.click()
    await expect(row).toHaveClass(/sidebar-row--selected/)
    await expectPaneVisible(window, 'claude')
    await expect(name).toHaveClass(/name-attention/)
    await expect(name).toHaveCSS('color', yellow)

    // `done` that lands while the workspace is selected has already been seen.
    await focusPane(window, 'claude')
    await window.keyboard.press('d')
    await expect(name).toHaveClass(/name-running/)
    await expect(icon).not.toHaveClass(/sidebar-row__icon--working/)

    const runningColour = await name.evaluate((el) => getComputedStyle(el).color)
    await workspaceRow(window, 'frontend').click()
    await expect(row).not.toHaveClass(/sidebar-row--selected/)
    await window.evaluate(
      (key) => (window as unknown as { steward: { terminals: { write(key: string, data: string): void } } }).steward.terminals.write(key, 'd'),
      sessionKey('status-wt', 'claude'),
    )
    await expect(name).toHaveClass(/name-done/)
    await expect(name).toHaveCSS('color', runningColour)
    await expect(icon).not.toHaveClass(/sidebar-row__icon--working/)
    await row.click()
    await expect(name).toHaveClass(/name-running/)

    // Claude quit inside the pane's login shell, so the pty lives on and only `clear` says so.
    await expectPaneVisible(window, 'claude')
    await focusPane(window, 'claude')
    await window.keyboard.press('b')
    await expect(name).toHaveClass(/name-attention/)
    await window.keyboard.press('x')
    await expect(name).toHaveClass(/name-running/)
  } finally {
    await close()
    rmSync(root, { recursive: true, force: true })
  }
})
