import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { GitResult } from '../../../src/main/git.ts'
import { MAX_EDITABLE_BYTES } from '../../../src/shared/fileTree.ts'
import type { GitFileStatus } from '../../../src/shared/gitStatus.ts'

/**
 * What `gitDiff.test.ts`'s real repositories cannot produce on demand: git failing for a reason
 * other than a missing side, a blob over the size limit without committing 100 MiB, and proof that
 * an oversized worktree file is never read into memory.
 */

const { runGitMock, statMock, readFileMock } = vi.hoisted(() => ({ runGitMock: vi.fn(), statMock: vi.fn(), readFileMock: vi.fn() }))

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

const { buildDiff } = await import('../../../src/main/gitDiff.ts')

const modified: GitFileStatus = { kind: 'modified', path: 'a.txt', originalPath: null, pathIsValid: true }

function result(status: number, stdout: Buffer | string = '', stderr = ''): GitResult {
  return { status, stdout: Buffer.from(stdout), stderr: Buffer.from(stderr), timedOut: false }
}

/** Answers `git show` with `show`, and every numstat with a one-line text change. */
function gitAnswers(show: (args: readonly string[]) => GitResult): void {
  runGitMock.mockImplementation(async (args: readonly string[]) => (args[0] === 'show' ? show(args) : result(0, '1\t0\ta.txt\n')))
}

beforeEach(() => {
  gitAnswers(() => result(0))
  statMock.mockClear()
  readFileMock.mockClear()
})

describe('buildDiff failures', () => {
  it('a genuine git failure on the numstat call surfaces its message', async () => {
    runGitMock.mockResolvedValueOnce(result(129, '', 'fatal: ambiguous argument\n'))
    const diff = await buildDiff(modified, 'unstaged', '/repo')
    expect(diff).toEqual({ kind: 'error', message: 'Could not read diff:\nfatal: ambiguous argument' })
  })

  // Only 128 means "missing on this side". A corrupt object or an unreadable `.git` must not read
  // as "no changes".
  it('a git show failure for a reason other than 128 surfaces its own message, not an empty side', async () => {
    gitAnswers((args) => (args[1] === 'HEAD:./a.txt' ? result(129, '', 'fatal: unable to read blob object\n') : result(0, 'index\n')))
    const diff = await buildDiff(modified, 'staged', '/repo')
    expect(diff).toEqual({ kind: 'error', message: 'Could not read diff:\nfatal: unable to read blob object' })
  })
})

describe('buildDiff size limit', () => {
  it('a worktree side over MAX_EDITABLE_BYTES is never fully read (the stat pre-check)', async () => {
    statMock.mockResolvedValueOnce({ size: MAX_EDITABLE_BYTES + 1 })
    expect(await buildDiff(modified, 'unstaged', '/repo')).toEqual({ kind: 'tooLarge' })
    expect(readFileMock).not.toHaveBeenCalled()
  })

  it('a git-blob side over MAX_EDITABLE_BYTES reports kind "tooLarge"', async () => {
    gitAnswers(() => result(0, Buffer.alloc(MAX_EDITABLE_BYTES + 1)))
    expect(await buildDiff(modified, 'staged', '/repo')).toEqual({ kind: 'tooLarge' })
  })
})
