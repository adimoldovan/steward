import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { GitFileStatus } from '../../src/shared/gitStatus.ts'

/**
 * Argv-level layer beside `gitDiff.test.ts`'s real-git outcome tests, not a replacement for them:
 * `runGit` is mocked so every call's exact `args`/`cwd` can be asserted whole. This is the only way
 * to pin the rename row's blob-to-blob numstat (behaviour-identical, on a machine with
 * `diff.renames=true`, to a pathspec-restricted `--cached --numstat -- <path>` — an outcome test on
 * such a machine could never catch the difference) and the `./`/`--` guard placement, which a
 * path-content assertion can't see either.
 */

const { runGitCalls, runGitMock } = vi.hoisted(() => {
  const runGitCalls: Array<{ args: string[]; cwd: string }> = []
  const runGitMock = vi.fn(async (args: readonly string[], cwd: string) => {
    runGitCalls.push({ args: [...args], cwd })
    // Empty numstat output ("no differences") and an empty `git show` blob are both a fine default;
    // individual tests override via runGitMock.mockImplementation when they need real output.
    return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false }
  })
  return { runGitCalls, runGitMock }
})

vi.mock('../../src/main/git.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/git.ts')>()
  return { ...actual, runGit: runGitMock }
})

const { buildDiff } = await import('../../src/main/gitDiff.ts')

function fileStatus(overrides: Partial<GitFileStatus> = {}): GitFileStatus {
  return { kind: 'modified', path: 'a.txt', originalPath: null, pathIsValid: true, ...overrides }
}

beforeEach(() => {
  runGitCalls.length = 0
  runGitMock.mockImplementation(async (args: readonly string[], cwd: string) => {
    runGitCalls.push({ args: [...args], cwd })
    return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false }
  })
})

describe('gitDiff argv (whole-array assertions)', () => {
  it('unstaged, tracked: numstat then show :./<path>, no worktree git call', async () => {
    await buildDiff(fileStatus({ kind: 'modified' }), false, '/repo')
    expect(runGitCalls).toEqual([
      { args: ['diff', '--numstat', '--', 'a.txt'], cwd: '/repo' },
      { args: ['show', ':./a.txt'], cwd: '/repo' },
    ])
  })

  // MUTATION: reading the worktree side via `git show` instead of the filesystem would stay green
  // under an outcome test that never diffs against a dirty worktree file with no committed sibling.
  it('unstaged, deleted in worktree: only the index side is a git call', async () => {
    await buildDiff(fileStatus({ kind: 'deleted' }), false, '/repo')
    expect(runGitCalls).toEqual([
      { args: ['diff', '--numstat', '--', 'a.txt'], cwd: '/repo' },
      { args: ['show', ':./a.txt'], cwd: '/repo' },
    ])
  })

  it('staged, modified: --cached numstat, then show HEAD:./<path> and :./<path>', async () => {
    await buildDiff(fileStatus({ kind: 'modified' }), true, '/repo')
    expect(runGitCalls).toEqual([
      { args: ['diff', '--cached', '--numstat', '--', 'a.txt'], cwd: '/repo' },
      { args: ['show', 'HEAD:./a.txt'], cwd: '/repo' },
      { args: ['show', ':./a.txt'], cwd: '/repo' },
    ])
  })

  // MUTATION: always reading the HEAD side (dropping the `added` check) stays green under any
  // outcome test whose fixture has no HEAD entry that happens to collide with the new path.
  it('staged, added: no git show for the HEAD side', async () => {
    await buildDiff(fileStatus({ kind: 'added' }), true, '/repo')
    expect(runGitCalls).toEqual([
      { args: ['diff', '--cached', '--numstat', '--', 'a.txt'], cwd: '/repo' },
      { args: ['show', ':./a.txt'], cwd: '/repo' },
    ])
  })

  // MUTATION: always reading the index side (dropping the `deleted` check) stays green the same way.
  it('staged, deleted: no git show for the index side', async () => {
    await buildDiff(fileStatus({ kind: 'deleted' }), true, '/repo')
    expect(runGitCalls).toEqual([
      { args: ['diff', '--cached', '--numstat', '--', 'a.txt'], cwd: '/repo' },
      { args: ['show', 'HEAD:./a.txt'], cwd: '/repo' },
    ])
  })

  // MUTATION: swapping the rename's blob-to-blob numstat for a pathspec-restricted `--cached
  // --numstat -- <path>` is behaviour-identical on a machine with `diff.renames=true` (this one) and
  // only this argv layer can tell them apart.
  it('staged, renamed: blob-to-blob numstat, HEAD:./<originalPath> and :./<path>', async () => {
    await buildDiff(fileStatus({ kind: 'renamed', path: 'new.txt', originalPath: 'old.txt' }), true, '/repo')
    expect(runGitCalls).toEqual([
      { args: ['diff', '--numstat', 'HEAD:./old.txt', ':./new.txt'], cwd: '/repo' },
      { args: ['show', 'HEAD:./old.txt'], cwd: '/repo' },
      { args: ['show', ':./new.txt'], cwd: '/repo' },
    ])
  })

  it('untracked: --no-index numstat against /dev/null, no git call for the worktree side', async () => {
    await buildDiff(fileStatus({ kind: 'untracked' }), false, '/repo')
    expect(runGitCalls).toEqual([{ args: ['diff', '--no-index', '--numstat', '--', '/dev/null', 'a.txt'], cwd: '/repo' }])
  })

  // MUTATION: treating --no-index's exit 1 (a normal "these differ") as a failure would report every
  // non-empty untracked file as an error.
  it('untracked: numstat exit 1 (differences found) is not an error', async () => {
    runGitMock.mockImplementationOnce(async (args: readonly string[], cwd: string) => {
      runGitCalls.push({ args: [...args], cwd })
      return { status: 1, stdout: Buffer.from('1\t0\t/dev/null => a.txt\n'), stderr: Buffer.alloc(0), timedOut: false }
    })
    const result = await buildDiff(fileStatus({ kind: 'untracked' }), false, '/repo')
    expect(result.kind).not.toBe('error')
  })

  // MUTATION: skipping the numstat binary check entirely (going straight to reading both sides)
  // stays green under any outcome test that never feeds it binary content.
  it('binary numstat ("-\\t-") short-circuits before either side is read', async () => {
    runGitMock.mockImplementationOnce(async (args: readonly string[], cwd: string) => {
      runGitCalls.push({ args: [...args], cwd })
      return { status: 0, stdout: Buffer.from('-\t-\ta.txt\n'), stderr: Buffer.alloc(0), timedOut: false }
    })
    const result = await buildDiff(fileStatus({ kind: 'modified' }), false, '/repo')
    expect(result).toEqual({ kind: 'binary' })
    expect(runGitCalls).toHaveLength(1)
  })

  // MUTATION: treating a `git show` exit 128 as an error (instead of an empty side) would surface
  // "not a git repository" noise instead of a diff. Uses `kind: 'modified'` (not `added`) so the
  // 128 genuinely comes back through a `readGitBlob` call `planFor` actually issues — `added`'s HEAD
  // side is already planned as `empty` and never calls `git show` at all, so mocking 128 on it there
  // would pass without ever exercising the fallback (caught the hard way: that was this test's first
  // draft, and it stayed green under the real `=== 129` mutation below).
  it('git show exit 128 reads as the empty side, not an error', async () => {
    runGitMock.mockImplementation(async (args: readonly string[], cwd: string) => {
      runGitCalls.push({ args: [...args], cwd })
      if (args[0] === 'show' && args[1] === 'HEAD:./a.txt') {
        return { status: 128, stdout: Buffer.alloc(0), stderr: Buffer.from("fatal: path 'a.txt' does not exist in 'HEAD'\n"), timedOut: false }
      }
      if (args[0] === 'show') {
        return { status: 0, stdout: Buffer.from('new\n'), stderr: Buffer.alloc(0), timedOut: false }
      }
      return { status: 0, stdout: Buffer.from('1\t0\ta.txt\n'), stderr: Buffer.alloc(0), timedOut: false }
    })
    const result = await buildDiff(fileStatus({ kind: 'modified' }), true, '/repo')
    expect(result).toEqual({ kind: 'diff', original: { title: 'HEAD', text: '' }, modified: { title: 'index', text: 'new\n' } })
  })

  // A real (non-128) git failure carries git's own message, unchanged.
  it('a genuine git failure on the numstat call surfaces its message', async () => {
    runGitMock.mockImplementationOnce(async (args: readonly string[], cwd: string) => {
      runGitCalls.push({ args: [...args], cwd })
      return { status: 129, stdout: Buffer.alloc(0), stderr: Buffer.from('fatal: ambiguous argument\n'), timedOut: false }
    })
    const result = await buildDiff(fileStatus({ kind: 'modified' }), false, '/repo')
    expect(result.kind).toBe('error')
    expect(result.kind === 'error' && result.message).toContain('fatal: ambiguous argument')
  })

  it('a path beginning with "-" is threaded through as a literal, untracked (--no-index) case', async () => {
    await buildDiff(fileStatus({ kind: 'untracked', path: '-dash.txt' }), false, '/repo')
    expect(runGitCalls).toEqual([{ args: ['diff', '--no-index', '--numstat', '--', '/dev/null', '-dash.txt'], cwd: '/repo' }])
  })

  it('a path beginning with "-" is threaded through as a literal, staged rename (rev:./path) case', async () => {
    await buildDiff(fileStatus({ kind: 'renamed', path: '-new.txt', originalPath: '-old.txt' }), true, '/repo')
    expect(runGitCalls).toEqual([
      { args: ['diff', '--numstat', 'HEAD:./-old.txt', ':./-new.txt'], cwd: '/repo' },
      { args: ['show', 'HEAD:./-old.txt'], cwd: '/repo' },
      { args: ['show', ':./-new.txt'], cwd: '/repo' },
    ])
  })
})
