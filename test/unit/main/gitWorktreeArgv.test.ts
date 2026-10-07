import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Spawn } from '../../../src/main/externalApps.ts'

/**
 * Argv-level layer beside `gitWorktree.test.ts`'s real-git outcome tests, not a replacement for
 * them: `runGit` is mocked so every call's exact `args`/`cwd` can be asserted whole. This is the
 * only way to pin a flag that a real-git outcome test can't tell apart from omitting it —
 * `--no-optional-locks` doesn't change `status --porcelain`'s output on an uncontended repo, and
 * `existingBranchNames`'s `for-each-ref` format string has no outcome-visible substitute either.
 */

const { runGitCalls, runGitMock } = vi.hoisted(() => {
  const runGitCalls: Array<{ args: string[]; cwd: string }> = []
  const runGitMock = vi.fn(async (args: readonly string[], cwd: string, _options?: unknown) => {
    runGitCalls.push({ args: [...args], cwd })
    return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false }
  })
  return { runGitCalls, runGitMock }
})

vi.mock('../../../src/main/git.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/git.ts')>()
  return { ...actual, runGit: runGitMock }
})

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, mkdir: vi.fn(async () => undefined), realpath: vi.fn(async (p: string) => p) }
})

const { addPullRequestWorktree, addWorktree, existingBranchNames, existingWorktrees, hasUncommittedChanges, readBranch, removeWorktree, renameBranch, REMOVE_TIMEOUT_MS } =
  await import('../../../src/main/gitWorktree.ts')

beforeEach(() => {
  runGitCalls.length = 0
})

describe('gitWorktree argv (whole-array assertions)', () => {
  it('addWorktree, fresh branch: worktree add -b <branch> <path>, run in the repo', async () => {
    await addWorktree('feature', '/repo-worktrees/feature', '/repo')
    expect(runGitCalls).toEqual([{ args: ['worktree', 'add', '-b', 'feature', '/repo-worktrees/feature'], cwd: '/repo' }])
  })

  it('addWorktree, attach: worktree add <path> <branch>, run in the repo', async () => {
    await addWorktree('feature', '/repo-worktrees/feature', '/repo', false)
    expect(runGitCalls).toEqual([{ args: ['worktree', 'add', '/repo-worktrees/feature', 'feature'], cwd: '/repo' }])
  })

  // MUTATION: dropping '--force' when force is true stays green under any real-git test on a clean worktree.
  it('removeWorktree, force: worktree remove --force <path>', async () => {
    await removeWorktree('/repo-worktrees/feature', '/repo', true)
    expect(runGitCalls).toEqual([{ args: ['worktree', 'remove', '--force', '/repo-worktrees/feature'], cwd: '/repo' }])
  })

  // MUTATION: dropping the option puts the remove back on the 30 s default, which a monorepo's
  // node_modules outlasts.
  it('removeWorktree: runs with the long remove timeout, not the read default', async () => {
    await removeWorktree('/repo-worktrees/feature', '/repo', true)
    expect(runGitMock.mock.lastCall?.[2]).toEqual({ timeoutMs: REMOVE_TIMEOUT_MS })
    expect(REMOVE_TIMEOUT_MS).toBeGreaterThan(60_000)
  })

  it('removeWorktree, non-force: worktree remove <path>, no --force', async () => {
    await removeWorktree('/repo-worktrees/feature', '/repo', false)
    expect(runGitCalls).toEqual([{ args: ['worktree', 'remove', '/repo-worktrees/feature'], cwd: '/repo' }])
  })

  // MUTATION: dropping '--no-optional-locks' is invisible to every outcome test on an uncontended repo.
  it('hasUncommittedChanges: --no-optional-locks status --porcelain, run in the worktree', async () => {
    await hasUncommittedChanges('/repo-worktrees/feature')
    expect(runGitCalls).toEqual([{ args: ['--no-optional-locks', 'status', '--porcelain'], cwd: '/repo-worktrees/feature' }])
  })

  it('readBranch: symbolic-ref --short HEAD, run in the worktree', async () => {
    await readBranch('/repo-worktrees/feature')
    expect(runGitCalls).toEqual([{ args: ['symbolic-ref', '--short', 'HEAD'], cwd: '/repo-worktrees/feature' }])
  })

  // A non-zero exit is a definitive "no branch" regardless of what stdout happens to carry.
  // `symbolic-ref` never actually prints to stdout on failure (its message goes to stderr), so a
  // real-git test can't tell this guard apart from just falling through to "empty stdout -> absent" —
  // only a mock that hands back a non-zero status with non-empty stdout can.
  it('readBranch: a non-zero exit is absent even if stdout is somehow non-empty', async () => {
    runGitMock.mockResolvedValueOnce({ status: 1, stdout: Buffer.from('feature\n'), stderr: Buffer.alloc(0), timedOut: false })
    expect(await readBranch('/repo-worktrees/feature')).toEqual({ type: 'absent' })
  })

  it('existingBranchNames: for-each-ref --format=%(refname:short) refs/heads, run in the repo', async () => {
    await existingBranchNames('/repo')
    expect(runGitCalls).toEqual([{ args: ['for-each-ref', '--format=%(refname:short)', 'refs/heads'], cwd: '/repo' }])
  })

  it('existingWorktrees: worktree list --porcelain, run in the repo', async () => {
    await existingWorktrees('/repo')
    expect(runGitCalls).toEqual([{ args: ['worktree', 'list', '--porcelain'], cwd: '/repo' }])
  })

  it('renameBranch, when it actually shells out: branch -m <old> <new>, run in the repo', async () => {
    // No colliding branch: for-each-ref (existingBranchNames) then branch -m.
    await renameBranch('old-name', 'new-name', '/repo')
    expect(runGitCalls).toEqual([
      { args: ['for-each-ref', '--format=%(refname:short)', 'refs/heads'], cwd: '/repo' },
      { args: ['branch', '-m', 'old-name', 'new-name'], cwd: '/repo' },
    ])
  })

  it('renameBranch: unchanged name is a no-op success, no argv at all', async () => {
    const outcome = await renameBranch('same', 'same', '/repo')
    expect(outcome).toEqual({ ok: true })
    expect(runGitCalls).toEqual([])
  })

  it('renameBranch: an empty trimmed name refuses before any argv', async () => {
    const outcome = await renameBranch('old-name', '   ', '/repo')
    expect(outcome).toEqual({ ok: false, message: "The branch name can't be empty." })
    expect(runGitCalls).toEqual([])
  })

  // MUTATION: skipping the collision check stays green under the two tests above, and would let this
  // one through to `branch -m`, which git would then also refuse — but with git's own wording, not
  // this module's friendlier one.
  it('renameBranch: a name already in refs/heads refuses before `branch -m`', async () => {
    runGitMock.mockImplementationOnce(async (args: readonly string[], cwd: string) => {
      runGitCalls.push({ args: [...args], cwd })
      return { status: 0, stdout: Buffer.from('old-name\ntaken\n'), stderr: Buffer.alloc(0), timedOut: false }
    })
    const outcome = await renameBranch('old-name', 'taken', '/repo')
    expect(outcome).toEqual({ ok: false, message: 'A branch named "taken" already exists.' })
    expect(runGitCalls).toEqual([{ args: ['for-each-ref', '--format=%(refname:short)', 'refs/heads'], cwd: '/repo' }])
  })
})

type FakeChild = EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => void }

/** A shell that never runs: each test decides how the `gh pr checkout` "process" ends. */
function fakeShell(end: (child: FakeChild) => void): { spawn: Spawn; calls: Array<{ args: string[]; cwd: unknown }> } {
  const calls: Array<{ args: string[]; cwd: unknown }> = []
  const spawn = ((_file: string, args: readonly string[], options: { cwd?: unknown }) => {
    calls.push({ args: [...args], cwd: options.cwd })
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: () => child.emit('close', null),
    }) as FakeChild
    setTimeout(() => end(child), 0)
    return child as unknown as ReturnType<Spawn>
  }) as Spawn
  return { spawn, calls }
}

const exitsWith = (code: number, stderr = '') => (child: FakeChild) => {
  if (stderr !== '') child.stderr.emit('data', Buffer.from(stderr))
  child.emit('close', code)
}

describe('addPullRequestWorktree', () => {
  const PATH = '/repo-worktrees/pr-12'

  it('adds the worktree detached, Mac-side in the repo, then runs <gh> pr checkout <n> in the worktree', async () => {
    const { spawn, calls } = fakeShell(exitsWith(0))
    const outcome = await addPullRequestWorktree(12, PATH, '/repo', 'ghe', null, { spawn })

    expect(outcome).toEqual({ ok: true })
    expect(runGitCalls).toEqual([{ args: ['worktree', 'add', '--detach', PATH], cwd: '/repo' }])
    expect(calls.map((call) => [call.args[3], call.cwd])).toEqual([['ghe pr checkout 12', PATH]])
  })

  it("prefixes only the gh step for a remote workspace, rooted at the worktree's VM path", async () => {
    const { spawn, calls } = fakeShell(exitsWith(0))
    const path = '/Users/me/OrbStack/vm/srv/repo-worktrees/pr-12'
    await addPullRequestWorktree(12, path, '/Users/me/OrbStack/vm/srv/repo', 'gh', 'orb -m vm', { spawn })

    expect(runGitCalls).toEqual([{ args: ['worktree', 'add', '--detach', path], cwd: '/Users/me/OrbStack/vm/srv/repo' }])
    expect(calls.map((call) => [call.args[3], call.cwd])).toEqual([
      ["orb -m vm sh -c 'cd '\\''/srv/repo-worktrees/pr-12'\\'' && exec gh pr checkout 12'", path],
    ])
  })

  it('runs no gh when the worktree add fails, and reports git', async () => {
    runGitMock.mockImplementationOnce(async (args: readonly string[], cwd: string) => {
      runGitCalls.push({ args: [...args], cwd })
      return { status: 128, stdout: Buffer.alloc(0), stderr: Buffer.from('fatal: already exists\n'), timedOut: false }
    })
    const { spawn, calls } = fakeShell(exitsWith(0))
    const outcome = await addPullRequestWorktree(12, PATH, '/repo', 'gh', null, { spawn })

    expect(outcome.ok).toBe(false)
    expect(calls).toEqual([])
    expect(runGitCalls).toHaveLength(1)
  })

  const rollback = { args: ['worktree', 'remove', '--force', PATH], cwd: '/repo' }

  it("force-removes the worktree and reports gh's first stderr line when the checkout exits non-zero", async () => {
    const { spawn } = fakeShell(exitsWith(1, '\n  could not find pull request  \nmore\n'))
    const outcome = await addPullRequestWorktree(12, PATH, '/repo', 'gh', null, { spawn })

    expect(outcome).toEqual({ ok: false, message: 'Could not check out PR #12:\ncould not find pull request' })
    expect(runGitCalls[1]).toEqual(rollback)
  })

  it('falls back to the fixed text when gh exits non-zero with a blank stderr', async () => {
    const { spawn } = fakeShell(exitsWith(1, '   \n'))
    const outcome = await addPullRequestWorktree(12, PATH, '/repo', 'gh', null, { spawn })

    expect(outcome).toEqual({ ok: false, message: 'Could not check out PR #12:\ngh pr checkout exited with an error.' })
    expect(runGitCalls[1]).toEqual(rollback)
  })

  it('force-removes the worktree when gh cannot be launched', async () => {
    const { spawn } = fakeShell((child) => child.emit('error', new Error('ENOENT')))
    const outcome = await addPullRequestWorktree(12, PATH, '/repo', 'gh', null, { spawn })

    expect(outcome).toEqual({ ok: false, message: 'Could not check out PR #12: could not launch gh.' })
    expect(runGitCalls[1]).toEqual(rollback)
  })

  it('force-removes the worktree when gh times out', async () => {
    const { spawn } = fakeShell(() => undefined)
    const outcome = await addPullRequestWorktree(12, PATH, '/repo', 'gh', null, { spawn, timeoutMs: 5 })

    expect(outcome).toEqual({ ok: false, message: 'Could not check out PR #12: gh timed out.' })
    expect(runGitCalls[1]).toEqual(rollback)
  })
})
