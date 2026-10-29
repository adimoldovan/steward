import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_EDITABLE_BYTES } from '../../../src/shared/fileTree.ts'
import type { GitFileStatus } from '../../../src/shared/gitStatus.ts'

/**
 * Argv-level layer beside `gitDiff.test.ts`'s real-git outcome tests, not a replacement for them:
 * `runGit` is mocked so every call's exact `args`/`cwd` can be asserted whole. This is the only way
 * to pin the rename row's blob-to-blob numstat (behaviour-identical, on a machine with
 * `diff.renames=true`, to a pathspec-restricted `--cached --numstat -- <path>` — an outcome test on
 * such a machine could never catch the difference) and the `./`/`--` guard placement, which a
 * path-content assertion can't see either. `node:fs/promises`'s `stat`/`readFile` are wrapped the
 * same way (delegating to the real implementation by default), so a handful of tests below can prove
 * a call did or didn't happen without needing a real oversized file on disk.
 */

const { runGitCalls, runGitMock, statMock, readFileMock } = vi.hoisted(() => {
  const runGitCalls: Array<{ args: string[]; cwd: string }> = []
  const runGitMock = vi.fn(async (args: readonly string[], cwd: string) => {
    runGitCalls.push({ args: [...args], cwd })
    // Empty numstat output ("no differences") and an empty `git show` blob are both a fine default;
    // individual tests override via runGitMock.mockImplementation when they need real output.
    return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false }
  })
  return { runGitCalls, runGitMock, statMock: vi.fn(), readFileMock: vi.fn() }
})

vi.mock('../../../src/main/git.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/git.ts')>()
  return { ...actual, runGit: runGitMock }
})

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  statMock.mockImplementation(actual.stat)
  readFileMock.mockImplementation(actual.readFile)
  return { ...actual, stat: statMock, readFile: readFileMock }
})

const { buildCommitDiff, buildDiff } = await import('../../../src/main/gitDiff.ts')

function fileStatus(overrides: Partial<GitFileStatus> = {}): GitFileStatus {
  return { kind: 'modified', path: 'a.txt', originalPath: null, pathIsValid: true, ...overrides }
}

beforeEach(() => {
  runGitCalls.length = 0
  runGitMock.mockImplementation(async (args: readonly string[], cwd: string) => {
    runGitCalls.push({ args: [...args], cwd })
    return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false }
  })
  statMock.mockClear()
  readFileMock.mockClear()
})

describe('gitDiff argv (whole-array assertions)', () => {
  it('unstaged, tracked: numstat then show :./<path>, no worktree git call', async () => {
    await buildDiff(fileStatus({ kind: 'modified' }), 'unstaged', '/repo')
    expect(runGitCalls).toEqual([
      { args: ['diff', '--numstat', '--', 'a.txt'], cwd: '/repo' },
      { args: ['show', ':./a.txt'], cwd: '/repo' },
    ])
  })

  // MUTATION: reading the worktree side via `git show` instead of the filesystem would stay green
  // under an outcome test that never diffs against a dirty worktree file with no committed sibling.
  it('unstaged, deleted in worktree: only the index side is a git call', async () => {
    await buildDiff(fileStatus({ kind: 'deleted' }), 'unstaged', '/repo')
    expect(runGitCalls).toEqual([
      { args: ['diff', '--numstat', '--', 'a.txt'], cwd: '/repo' },
      { args: ['show', ':./a.txt'], cwd: '/repo' },
    ])
  })

  it('staged, modified: --cached numstat, then show HEAD:./<path> and :./<path>', async () => {
    await buildDiff(fileStatus({ kind: 'modified' }), 'staged', '/repo')
    expect(runGitCalls).toEqual([
      { args: ['diff', '--cached', '--numstat', '--', 'a.txt'], cwd: '/repo' },
      { args: ['show', 'HEAD:./a.txt'], cwd: '/repo' },
      { args: ['show', ':./a.txt'], cwd: '/repo' },
    ])
  })

  // MUTATION: always reading the HEAD side (dropping the `added` check) stays green under any
  // outcome test whose fixture has no HEAD entry that happens to collide with the new path.
  it('staged, added: no git show for the HEAD side', async () => {
    await buildDiff(fileStatus({ kind: 'added' }), 'staged', '/repo')
    expect(runGitCalls).toEqual([
      { args: ['diff', '--cached', '--numstat', '--', 'a.txt'], cwd: '/repo' },
      { args: ['show', ':./a.txt'], cwd: '/repo' },
    ])
  })

  // MUTATION: always reading the index side (dropping the `deleted` check) stays green the same way.
  it('staged, deleted: no git show for the index side', async () => {
    await buildDiff(fileStatus({ kind: 'deleted' }), 'staged', '/repo')
    expect(runGitCalls).toEqual([
      { args: ['diff', '--cached', '--numstat', '--', 'a.txt'], cwd: '/repo' },
      { args: ['show', 'HEAD:./a.txt'], cwd: '/repo' },
    ])
  })

  // MUTATION: swapping the rename's blob-to-blob numstat for a pathspec-restricted `--cached
  // --numstat -- <path>` is behaviour-identical on a machine with `diff.renames=true` (this one) and
  // only this argv layer can tell them apart.
  it('staged, renamed: blob-to-blob numstat, HEAD:./<originalPath> and :./<path>', async () => {
    await buildDiff(fileStatus({ kind: 'renamed', path: 'new.txt', originalPath: 'old.txt' }), 'staged', '/repo')
    expect(runGitCalls).toEqual([
      { args: ['diff', '--numstat', 'HEAD:./old.txt', ':./new.txt'], cwd: '/repo' },
      { args: ['show', 'HEAD:./old.txt'], cwd: '/repo' },
      { args: ['show', ':./new.txt'], cwd: '/repo' },
    ])
  })

  it('untracked: --no-index numstat against /dev/null, no git call for the worktree side', async () => {
    await buildDiff(fileStatus({ kind: 'untracked' }), 'unstaged', '/repo')
    expect(runGitCalls).toEqual([{ args: ['diff', '--no-index', '--numstat', '--', '/dev/null', 'a.txt'], cwd: '/repo' }])
  })

  // MUTATION: treating --no-index's exit 1 (a normal "these differ") as a failure would report every
  // non-empty untracked file as an error.
  it('untracked: numstat exit 1 (differences found) is not an error', async () => {
    runGitMock.mockImplementationOnce(async (args: readonly string[], cwd: string) => {
      runGitCalls.push({ args: [...args], cwd })
      return { status: 1, stdout: Buffer.from('1\t0\t/dev/null => a.txt\n'), stderr: Buffer.alloc(0), timedOut: false }
    })
    const result = await buildDiff(fileStatus({ kind: 'untracked' }), 'unstaged', '/repo')
    expect(result.kind).not.toBe('error')
  })

  // MUTATION: skipping the numstat binary check entirely (going straight to reading both sides)
  // stays green under any outcome test that never feeds it binary content. The
  // original version of this test only proved the git side (the original, an index blob) was
  // skipped — the modified side here is a *filesystem* read (the worktree), so the fs assertions are
  // what prove "neither side is read", not just "neither git call happened".
  it('binary numstat ("-\\t-") short-circuits before either side is read', async () => {
    runGitMock.mockImplementationOnce(async (args: readonly string[], cwd: string) => {
      runGitCalls.push({ args: [...args], cwd })
      return { status: 0, stdout: Buffer.from('-\t-\ta.txt\n'), stderr: Buffer.alloc(0), timedOut: false }
    })
    const result = await buildDiff(fileStatus({ kind: 'modified' }), 'unstaged', '/repo')
    expect(result).toEqual({ kind: 'binary' })
    expect(runGitCalls).toHaveLength(1)
    expect(statMock).not.toHaveBeenCalled()
    expect(readFileMock).not.toHaveBeenCalled()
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
    const result = await buildDiff(fileStatus({ kind: 'modified' }), 'staged', '/repo')
    expect(result).toEqual({ kind: 'diff', original: { title: 'HEAD', text: '' }, modified: { title: 'index', text: 'new\n' } })
  })

  // A real (non-128) git failure carries git's own message, unchanged.
  it('a genuine git failure on the numstat call surfaces its message', async () => {
    runGitMock.mockImplementationOnce(async (args: readonly string[], cwd: string) => {
      runGitCalls.push({ args: [...args], cwd })
      return { status: 129, stdout: Buffer.alloc(0), stderr: Buffer.from('fatal: ambiguous argument\n'), timedOut: false }
    })
    const result = await buildDiff(fileStatus({ kind: 'modified' }), 'unstaged', '/repo')
    expect(result.kind).toBe('error')
    expect(result.kind === 'error' && result.message).toContain('fatal: ambiguous argument')
  })

  // The only prior failure tests fail on the *numstat* call, which returns before
  // either side is read — `if (side.kind === 'error') return {kind:'error', ...}` had no test of its
  // own, and mutating it to `return {kind:'empty'}` stayed green across all 909 tests. A `git show`
  // that fails for a reason other than 128 (a corrupt object, an unreadable `.git`, ...) must surface
  // git's message, not read as "no changes".
  it('a git show failure for a reason other than 128 surfaces its own message, not an empty side', async () => {
    runGitMock.mockImplementation(async (args: readonly string[], cwd: string) => {
      runGitCalls.push({ args: [...args], cwd })
      if (args[0] === 'show' && args[1] === 'HEAD:./a.txt') {
        return { status: 129, stdout: Buffer.alloc(0), stderr: Buffer.from('fatal: unable to read blob object\n'), timedOut: false }
      }
      if (args[0] === 'show') {
        return { status: 0, stdout: Buffer.from('index content\n'), stderr: Buffer.alloc(0), timedOut: false }
      }
      return { status: 0, stdout: Buffer.from('1\t0\ta.txt\n'), stderr: Buffer.alloc(0), timedOut: false }
    })
    const result = await buildDiff(fileStatus({ kind: 'modified' }), 'staged', '/repo')
    expect(result.kind).toBe('error')
    expect(result.kind === 'error' && result.message).toContain('fatal: unable to read blob object')
  })

  // Mutation E (deleting `if (info.size > MAX_EDITABLE_BYTES)`) stayed green
  // because the post-`readFile` check next to it catches the same case — so the pre-check's whole
  // point, "an oversized file is never fully read into memory", went unobserved. Asserted here by
  // proving `readFile` is never called, which the outcome alone can't show.
  it('a worktree side over MAX_EDITABLE_BYTES is never fully read (the stat pre-check)', async () => {
    statMock.mockResolvedValueOnce({ size: MAX_EDITABLE_BYTES + 1 })
    const result = await buildDiff(fileStatus({ kind: 'modified' }), 'unstaged', '/repo')
    expect(result).toEqual({ kind: 'tooLarge' })
    expect(readFileMock).not.toHaveBeenCalled()
  })

  // The git-blob side of "over MAX_EDITABLE_BYTES" moves here from a real
  // committed 100+ MiB blob (slow) to a mocked `stdout` (an instant `Buffer.alloc`, same outcome).
  it('a git-blob side over MAX_EDITABLE_BYTES reports kind "tooLarge"', async () => {
    runGitMock.mockImplementation(async (args: readonly string[], cwd: string) => {
      runGitCalls.push({ args: [...args], cwd })
      if (args[0] === 'show') {
        return { status: 0, stdout: Buffer.alloc(MAX_EDITABLE_BYTES + 1), stderr: Buffer.alloc(0), timedOut: false }
      }
      return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false }
    })
    const result = await buildDiff(fileStatus({ kind: 'modified' }), 'staged', '/repo')
    expect(result).toEqual({ kind: 'tooLarge' })
  })

  // A numstat 128 (the rename row, when the recorded `originalPath` doesn't
  // resolve in HEAD) must fall through to reading both sides rather than short-circuit to `error` —
  // the same rule a missing `git show` side already follows. Pinned here at the argv level: both
  // `show` calls must still happen.
  it('a stale rename numstat (128) still issues both show calls rather than short-circuiting', async () => {
    runGitMock.mockImplementation(async (args: readonly string[], cwd: string) => {
      runGitCalls.push({ args: [...args], cwd })
      if (args[0] === 'diff') {
        return { status: 128, stdout: Buffer.alloc(0), stderr: Buffer.from("fatal: path 'old.txt' does not exist in 'HEAD'\n"), timedOut: false }
      }
      return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false }
    })
    const result = await buildDiff(fileStatus({ kind: 'renamed', path: 'new.txt', originalPath: 'old.txt' }), 'staged', '/repo')
    expect(runGitCalls).toEqual([
      { args: ['diff', '--numstat', 'HEAD:./old.txt', ':./new.txt'], cwd: '/repo' },
      { args: ['show', 'HEAD:./old.txt'], cwd: '/repo' },
      { args: ['show', ':./new.txt'], cwd: '/repo' },
    ])
    expect(result.kind).not.toBe('error')
  })

  // `gitDiff.test.ts` pins this with a real merge conflict; here just the
  // argv, since an unmerged path has no stage-0 entry (`git show :./<path>` would always exit 128).
  it('conflicted: numstat and show both against stage 2 ("ours"), worktree side is not a git call', async () => {
    await buildDiff(fileStatus({ kind: 'conflicted' }), 'unstaged', '/repo')
    expect(runGitCalls).toEqual([
      { args: ['diff', '--numstat', ':2:./a.txt', '--', 'a.txt'], cwd: '/repo' },
      { args: ['show', ':2:./a.txt'], cwd: '/repo' },
    ])
  })

  // Pins the `--` guard that keeps the pathspec form safe: without it, git would try to parse
  // `-dash.txt` as an option.
  it('a path beginning with "-" is threaded through as a literal, untracked (--no-index) case', async () => {
    await buildDiff(fileStatus({ kind: 'untracked', path: '-dash.txt' }), 'unstaged', '/repo')
    expect(runGitCalls).toEqual([{ args: ['diff', '--no-index', '--numstat', '--', '/dev/null', '-dash.txt'], cwd: '/repo' }])
  })

  // Pins the exact literal strings only: `rev:./path` is already safe with a
  // dash-leading path with or without `./` (the `HEAD:`/`:` prefix means the argument is never
  // re-parsed as an option), so this isn't proving dash-safety the way the `--no-index` test above
  // is. What it does prove is that the path passes through the argv array unmangled.
  it('a path beginning with "-" is threaded through as a literal, staged rename (rev:./path) case', async () => {
    await buildDiff(fileStatus({ kind: 'renamed', path: '-new.txt', originalPath: '-old.txt' }), 'staged', '/repo')
    expect(runGitCalls).toEqual([
      { args: ['diff', '--numstat', 'HEAD:./-old.txt', ':./-new.txt'], cwd: '/repo' },
      { args: ['show', 'HEAD:./-old.txt'], cwd: '/repo' },
      { args: ['show', ':./-new.txt'], cwd: '/repo' },
    ])
  })
})

describe('buildCommitDiff argv', () => {
  const sha = 'abcdef1234567890abcdef1234567890abcdef12'
  it('rename: name-status lookup, plumbing numstat with both paths, then the two blobs', async () => {
    runGitMock.mockImplementation(async (args: readonly string[], cwd: string) => {
      runGitCalls.push({ args: [...args], cwd })
      const stdout = args.includes('--name-status') ? Buffer.from('R100\0old.txt\0new.txt\0') : Buffer.alloc(0)
      return { status: 0, stdout, stderr: Buffer.alloc(0), timedOut: false }
    })
    await buildCommitDiff(sha, 'new.txt', '/repo')
    expect(runGitCalls.map((c) => c.args)).toEqual([
      ['diff-tree', '-r', '-z', '-M', '--name-status', '--no-commit-id', '--root', '--diff-merges=first-parent', sha, '--'],
      ['diff-tree', '--numstat', '-r', '-M', '--no-commit-id', '--root', '--diff-merges=first-parent', sha, '--', 'old.txt', 'new.txt'],
      ['show', `${sha}^:./old.txt`],
      ['show', `${sha}:./new.txt`],
    ])
    expect(runGitCalls.every((c) => c.cwd === '/repo')).toBe(true)
  })
})
