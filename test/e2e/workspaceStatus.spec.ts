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
    const row = window.locator('[data-kind="worktree"]').filter({ hasText: 'status-wt' })
    const name = row.locator('[data-state]')
    const icon = row.locator('.sidebar-row__icon')
    await row.click()
    await expectPaneVisible(window, 'claude')
    await expectPaneText(window, 'claude', 'STATUS-REPLY')
    await focusPane(window, 'claude')
    await expect(name).toHaveAttribute('data-state', 'running')
    await expect(row).not.toHaveClass(/sidebar-row--working/)

    await window.keyboard.press('w')
    await expect(row).toHaveClass(/sidebar-row--working/)
    await expect.poll(() => icon.evaluate((el) => el.getAnimations().length)).toBeGreaterThan(0)
    await expect(row.locator('.sidebar-row-spinner')).toHaveCount(0)
    await expect(icon).toHaveCSS('outline-style', 'none')
    await window.emulateMedia({ reducedMotion: 'reduce' })
    await expect(icon).toHaveCSS('outline-style', 'solid')
    await window.emulateMedia({ reducedMotion: 'no-preference' })
    await expect(icon).toHaveCSS('outline-style', 'none')

    await window.keyboard.press('t')
    await expectPaneText(window, 'claude', 'TASK-SENT')
    await expect(name).not.toHaveAttribute('data-state', 'attention')
    await expect(row).toHaveClass(/sidebar-row--working/)

    await window.keyboard.press('b')
    await expect(name).toHaveAttribute('data-state', 'attention')
    await expect(row).not.toHaveClass(/sidebar-row--working/)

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
    await expect(row).not.toHaveClass(/sidebar-row--working/)

    const runningColour = await name.evaluate((el) => getComputedStyle(el).color)
    await workspaceRow(window, 'frontend').click()
    await expect(row).not.toHaveAttribute('aria-current', 'true')
    await window.evaluate(
      (key) => (window as unknown as { steward: { terminals: { write(key: string, data: string): void } } }).steward.terminals.write(key, 'd'),
      sessionKey('status-wt', 'claude'),
    )
    await expect(name).toHaveAttribute('data-state', 'done')
    await expect(name).toHaveCSS('color', runningColour)
    await expect(row).not.toHaveClass(/sidebar-row--working/)
    await row.click()
    await expect(name).toHaveAttribute('data-state', 'running')

    // Claude quit inside the pane's login shell, so the pty lives on and only `clear` says so.
    await expectPaneVisible(window, 'claude')
    await focusPane(window, 'claude')
    await window.keyboard.press('b')
    await expect(name).toHaveAttribute('data-state', 'attention')
    await window.keyboard.press('x')
    await expect(name).toHaveAttribute('data-state', 'running')
  } finally {
    await close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('a top-level workspace pulses its letter box or its logo while Claude works', async () => {
  const root = mkdtempSync(join(tmpdir(), 'steward-status-'))
  const path = join(root, 'status-top')
  mkdirSync(path)
  const { window, close } = await launchApp({
    extraWorkspaces: [
      {
        id: 'status-top',
        name: 'status-top',
        path,
        settings: { claudeCommand: `node '${join(dirname(fileURLToPath(import.meta.url)), 'statusProbe.cjs')}'` },
      },
    ],
  })
  const pulses = (selector: string | null) =>
    workspaceRow(window, 'status-top').evaluate((row, selector) => {
      const target = selector === null ? row : row.querySelector(selector)
      const animations = target?.getAnimations({ subtree: selector === null }) ?? []
      return animations.some((animation) => (animation as CSSAnimation).animationName === 'sidebar-icon-pulse')
    }, selector)
  try {
    const row = workspaceRow(window, 'status-top')
    await row.click()
    await expectPaneVisible(window, 'claude')
    await expectPaneText(window, 'claude', 'STATUS-REPLY')
    await focusPane(window, 'claude')
    expect(await pulses(null)).toBe(false)

    await window.keyboard.press('w')
    await expect.poll(() => pulses(null)).toBe(true)

    // The fixture has no owner logo to load, so this puts one in the row to test the CSS rule.
    await row.evaluate((el) => {
      const logo = document.createElement('img')
      logo.className = 'sidebar-logo'
      el.prepend(logo)
    })
    await expect.poll(() => pulses('.sidebar-logo')).toBe(true)
    await expect(row.locator('.sidebar-logo')).toHaveCSS('outline-style', 'none')
    await window.emulateMedia({ reducedMotion: 'reduce' })
    await expect(row.locator('.sidebar-logo')).toHaveCSS('outline-style', 'solid')
    await window.emulateMedia({ reducedMotion: 'no-preference' })
    await row.evaluate((el) => el.querySelector('.sidebar-logo')?.remove())

    await expect(row).toHaveCSS('outline-style', 'none', { pseudo: 'before' })
    await window.emulateMedia({ reducedMotion: 'reduce' })
    await expect.poll(() => pulses(null)).toBe(false)
    await expect(row).toHaveCSS('outline-style', 'solid', { pseudo: 'before' })

    // Still under Reduce Motion: the mark must go when the work ends.
    await window.keyboard.press('d')
    await expect(row).toHaveCSS('outline-style', 'none', { pseudo: 'before' })
    await window.emulateMedia({ reducedMotion: 'no-preference' })
    await expect.poll(() => pulses(null)).toBe(false)
  } finally {
    await close()
    rmSync(root, { recursive: true, force: true })
  }
})
