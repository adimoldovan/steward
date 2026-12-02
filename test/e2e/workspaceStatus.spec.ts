import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { sessionKey } from '../../src/shared/session.ts'
import { expectPaneText, expectPaneVisible, focusPane, launchApp, workspaceRow } from './launchApp.ts'

test('a worktree shows working, blocked and done from its claude pane, and a top-level workspace pulses its letter box or its logo', async () => {
  const root = mkdtempSync(join(tmpdir(), 'steward-status-'))
  // A worktree row shows its folder's name.
  const path = join(root, 'status-wt')
  mkdirSync(path)
  const topPath = join(root, 'status-top')
  mkdirSync(topPath)
  const claudeCommand = `node '${join(dirname(fileURLToPath(import.meta.url)), 'statusProbe.cjs')}'`
  const { window, close } = await launchApp({
    extraWorkspaces: [
      { id: 'status-wt', name: 'status-wt', path, settings: { parentID: 'alpha2', claudeCommand } },
      { id: 'status-top', name: 'status-top', path: topPath, settings: { claudeCommand } },
    ],
  })
  try {
    const row = window.locator('[data-kind="worktree"]').filter({ hasText: 'status-wt' })
    const name = row.locator('[data-state]')
    const icon = row.locator('.sidebar-row__icon')
    await row.click()
    await expectPaneVisible(window, 'claude')
    await expectPaneText(window, 'claude', 'STATUS-REPLY')
    await focusPane(window, 'claude')
    await expect(name).toHaveAttribute('data-state', 'running')
    await expect(row).not.toHaveAttribute('data-working')

    await window.keyboard.press('w')
    await expect(row).toHaveAttribute('data-working')
    await expect.poll(() => icon.evaluate((el) => el.getAnimations().length)).toBeGreaterThan(0)
    await expect(row.getByRole('progressbar')).toHaveCount(0)
    await expect(icon).toHaveCSS('outline-style', 'none')
    await window.emulateMedia({ reducedMotion: 'reduce' })
    await expect(icon).toHaveCSS('outline-style', 'solid')
    await window.emulateMedia({ reducedMotion: 'no-preference' })
    await expect(icon).toHaveCSS('outline-style', 'none')

    await window.keyboard.press('t')
    await expectPaneText(window, 'claude', 'TASK-SENT')
    await expect(name).not.toHaveAttribute('data-state', 'attention')
    await expect(row).toHaveAttribute('data-working')

    await window.keyboard.press('b')
    await expect(name).toHaveAttribute('data-state', 'attention')
    await expect(row).not.toHaveAttribute('data-working')

    // `blocked` stays through a visit: looking at a question does not answer it.
    await workspaceRow(window, 'frontend').click()
    await expect(row).not.toHaveAttribute('aria-current', 'true')
    const yellow = await name.evaluate((el) => getComputedStyle(el).color)
    await row.click()
    await expect(row).toHaveAttribute('aria-current', 'true')
    await expectPaneVisible(window, 'claude')
    await expect(name).toHaveAttribute('data-state', 'attention')
    await expect(name).toHaveCSS('color', yellow)

    // `done` that lands while the workspace is selected has already been seen.
    await focusPane(window, 'claude')
    await window.keyboard.press('d')
    await expect(name).toHaveAttribute('data-state', 'running')
    await expect(row).not.toHaveAttribute('data-working')

    const runningColour = await name.evaluate((el) => getComputedStyle(el).color)
    await workspaceRow(window, 'frontend').click()
    await expect(row).not.toHaveAttribute('aria-current', 'true')
    await window.evaluate(
      (key) => (window as unknown as { steward: { terminals: { write(key: string, data: string): void } } }).steward.terminals.write(key, 'd'),
      sessionKey('status-wt', 'claude'),
    )
    await expect(name).toHaveAttribute('data-state', 'done')
    await expect(name).toHaveCSS('color', runningColour)
    await expect(row).not.toHaveAttribute('data-working')
    await row.click()
    await expect(name).toHaveAttribute('data-state', 'running')

    // Claude quit inside the pane's login shell, so the pty lives on and only `clear` says so.
    await expectPaneVisible(window, 'claude')
    await focusPane(window, 'claude')
    await window.keyboard.press('b')
    await expect(name).toHaveAttribute('data-state', 'attention')
    await window.keyboard.press('x')
    await expect(name).toHaveAttribute('data-state', 'running')

    // A top-level workspace has no icon of its own: its letter box, the row's `::before`, pulses.
    const top = workspaceRow(window, 'status-top')
    const pulses = () =>
      top.evaluate((el) =>
        el.getAnimations({ subtree: true }).some((animation) => (animation as CSSAnimation).animationName === 'sidebar-icon-pulse'),
      )
    await top.click()
    await expectPaneVisible(window, 'claude')
    await expectPaneText(window, 'claude', 'STATUS-REPLY')
    await focusPane(window, 'claude')
    expect(await pulses()).toBe(false)
    await window.keyboard.press('w')
    await expect.poll(pulses).toBe(true)

    // The fixture has no owner logo to load, so this puts one in the row to test the CSS rule.
    await top.evaluate((el) => {
      const logo = document.createElement('img')
      logo.className = 'sidebar-logo'
      el.prepend(logo)
    })
    const logo = top.locator('.sidebar-logo')
    await expect(logo).toHaveCSS('animation-name', 'sidebar-icon-pulse')
    await expect(logo).toHaveCSS('outline-style', 'none')
    await window.emulateMedia({ reducedMotion: 'reduce' })
    await expect(logo).toHaveCSS('outline-style', 'solid')
    await window.emulateMedia({ reducedMotion: 'no-preference' })
    await top.evaluate((el) => el.querySelector('.sidebar-logo')?.remove())

    await expect(top).toHaveCSS('outline-style', 'none', { pseudo: 'before' })
    await window.emulateMedia({ reducedMotion: 'reduce' })
    await expect.poll(pulses).toBe(false)
    await expect(top).toHaveCSS('outline-style', 'solid', { pseudo: 'before' })

    // Still under Reduce Motion: the mark must go when the work ends.
    await window.keyboard.press('d')
    await expect(top).toHaveCSS('outline-style', 'none', { pseudo: 'before' })
  } finally {
    await close()
    rmSync(root, { recursive: true, force: true })
  }
})
