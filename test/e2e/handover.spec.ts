import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect } from '@playwright/test'
import { launchApp, paneText } from './launchApp.ts'

/**
 * A worktree made outside the app — here by `git worktree add`, as the `handover` skill does — gets
 * a sidebar row of its own, and when it holds a `handover.md` its Claude pane is sent
 * `/handover-pickup` on open. The stand-in Claude prints a marker, turns on the two modes
 * `isTUIReady` waits for, and then echoes its input, so the pane shows what was typed into it.
 */
test('a worktree made outside the app gets a row, and a handover in it is picked up on open', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stewardx-handover-')))
  const repo = join(root, 'repo')
  mkdirSync(repo)
  const git = (...args: string[]): void => {
    execFileSync(
      '/usr/bin/git',
      ['-c', 'user.name=StewardX Fixture', '-c', 'user.email=fixture@stewardx.invalid', '-c', 'commit.gpgsign=false', ...args],
      { cwd: repo, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' }, stdio: 'pipe' },
    )
  }
  git('init', '-b', 'main')
  writeFileSync(join(repo, 'README.md'), 'repo\n')
  git('add', '.')
  git('commit', '-m', 'init')

  const handle = await launchApp({
    extraWorkspaces: [
      {
        id: 'handover-repo',
        name: 'handover-repo',
        path: repo,
        // Split so the shell's echo of the typed line never reads as the marker itself.
        settings: { claudeCommand: "printf '%s-up\\n' stand-in; printf '\\033[?2004h\\033[?1000h'; exec /bin/cat" },
      },
    ],
  })
  try {
    const rows = handle.window.locator('.sidebar-row--worktree')
    const handed = rows.filter({ hasText: 'handed-off' })
    const plain = rows.filter({ hasText: 'plain-one' })
    const repoRow = handle.window.locator('.sidebar-row--workspace').filter({ hasText: 'handover-repo' })
    await repoRow.click()
    await expect(repoRow).toHaveClass(/sidebar-row--selected/)
    // The repo's watch starts with the launch's first branch refresh, which nothing on screen
    // marks; a worktree made before it would be in its snapshot and so not new.
    await handle.window.waitForTimeout(1000)

    git('worktree', 'add', '-b', 'plain-one', join(root, 'plain-one'))
    git('worktree', 'add', '-b', 'handed-off', join(root, 'handed-off'))
    writeFileSync(join(root, 'handed-off', 'handover.md'), '# Handover\n')

    await expect(handed).toHaveCount(1)
    await expect(plain).toHaveCount(1)
    // Adopted in the background: the selection stayed where it was.
    await expect(repoRow).toHaveClass(/sidebar-row--selected/)

    await handed.click()
    await expect.poll(() => paneText(handle.window, 'claude')).toContain('/handover-pickup')

    // A worktree with no handover.md is not sent it. The marker proves its stand-in is up and
    // echoing, so the check below reads a live pane rather than an empty one.
    await plain.click()
    await expect(plain).toHaveClass(/sidebar-row--selected/)
    await expect.poll(() => paneText(handle.window, 'claude')).toContain('stand-in-up')
    await handle.window.waitForTimeout(1000)
    expect(await paneText(handle.window, 'claude')).not.toContain('/handover-pickup')
  } finally {
    await handle.close()
    rmSync(root, { recursive: true, force: true })
  }
})
