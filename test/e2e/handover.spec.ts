import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect } from '@playwright/test'
import { launchApp, paneText, runInPane } from './launchApp.ts'

/**
 * A worktree made outside the app — here by `git worktree add`, as the `handover` skill does — gets
 * a sidebar row of its own, and when it holds a `handover.md` its Claude pane is sent
 * the Handover Command on open — unless git tracks that file, since then it came with the branch. The stand-in Claude prints a marker, turns on the two modes
 * `isTUIReady` waits for, and then echoes its input, so the pane shows what was typed into it.
 */
test('a worktree made outside the app gets a row, and a handover in it is picked up on open', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'steward-handover-')))
  const repo = join(root, 'repo')
  mkdirSync(repo)
  const git = (...args: string[]): void => {
    execFileSync(
      '/usr/bin/git',
      ['-c', 'user.name=Steward Fixture', '-c', 'user.email=fixture@steward.invalid', '-c', 'commit.gpgsign=false', ...args],
      { cwd: repo, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' }, stdio: 'pipe' },
    )
  }
  git('init', '-b', 'main')
  writeFileSync(join(repo, 'README.md'), 'repo\n')
  git('add', '.')
  git('commit', '-m', 'init')
  // A branch that carries a handover.md of its own, as someone else's branch could. Committed as
  // `Handover.md`: macOS opens it as handover.md, so the tracked check must ignore case.
  git('checkout', '-b', 'tracked-one')
  writeFileSync(join(repo, 'Handover.md'), '# Not yours\n')
  git('add', 'Handover.md')
  git('commit', '-m', 'carry a handover')
  git('checkout', 'main')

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
  // Not the default, so a pane that shows it proves the setting reached the send.
  const pickup = '/custom-pickup'
  writeFileSync(join(handle.configDir, 'start-commands.json'), JSON.stringify({ issue: '', pullRequest: '', handover: pickup }))
  try {
    const rows = handle.window.locator('[data-kind="worktree"]')
    const handed = rows.filter({ hasText: 'handed-off' })
    const plain = rows.filter({ hasText: 'plain-one' })
    const tracked = rows.filter({ hasText: 'tracked-one' })
    const repoRow = handle.window.locator('[data-kind="workspace"]').filter({ hasText: 'handover-repo' })
    await repoRow.click()
    await expect(repoRow).toHaveAttribute('aria-current', 'true')
    // The repo's watch starts with the launch's first branch refresh, which nothing on screen
    // marks; a worktree made before it would be in its snapshot and so not new.
    await handle.window.waitForTimeout(1000)

    git('worktree', 'add', '-b', 'plain-one', join(root, 'plain-one'))
    git('worktree', 'add', '-b', 'handed-off', join(root, 'handed-off'))
    git('worktree', 'add', join(root, 'tracked-one'), 'tracked-one')
    writeFileSync(join(root, 'handed-off', 'handover.md'), '# Handover\n')

    await expect(handed).toHaveCount(1)
    await expect(plain).toHaveCount(1)
    await expect(tracked).toHaveCount(1)
    // Adopted in the background: the selection stayed where it was.
    await expect(repoRow).toHaveAttribute('aria-current', 'true')

    await handed.click()
    await expect.poll(() => paneText(handle.window, 'claude')).toContain(pickup)

    // A worktree with no handover.md is not sent it, and neither is one whose handover.md git
    // tracks. Each pane is first proved live and its own: the stand-in is up, it echoes a probe
    // typed into it, and it holds no probe from the pane before — a view still showing that pane
    // would read clean for free.
    let previous = 'handed-probe'
    await runInPane(handle.window, 'claude', previous)
    for (const [row, name] of [[plain, 'plain'], [tracked, 'tracked']] as const) {
      await row.click()
      await expect(row).toHaveAttribute('aria-current', 'true')
      await expect.poll(() => paneText(handle.window, 'claude')).toContain('stand-in-up')
      await handle.window.waitForTimeout(1000)
      await runInPane(handle.window, 'claude', `${name}-probe`)
      await expect.poll(() => paneText(handle.window, 'claude')).toContain(`${name}-probe`)
      const text = await paneText(handle.window, 'claude')
      expect(text).not.toContain(previous)
      expect(text).not.toContain(pickup)
      previous = `${name}-probe`
    }
  } finally {
    await handle.close()
    rmSync(root, { recursive: true, force: true })
  }
})
