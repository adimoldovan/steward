import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { GitFileStatus } from '../../../src/shared/gitStatus.ts'

/**
 * Argv-level layer beside `gitWrite.test.ts`'s real-git outcome tests, not a replacement for them:
 * `runGit` is mocked so every call's exact `args`/`cwd` can be asserted whole. This is the only way
 * to pin a flag that is behaviour-identical to omitting it (`--source=HEAD`, which `restore --staged
 * --worktree` already defaults to) or a flag whose effect an outcome test happens not to exercise
 * (`-d` on `clean -f`, `--` on `unstage`/`rm -f`/the unstaged `restore`).
 */

const { runGitCalls, runGitMock } = vi.hoisted(() => {
  const runGitCalls: Array<{ args: string[]; cwd: string }> = []
  const runGitMock = vi.fn(async (args: readonly string[], cwd: string) => {
    runGitCalls.push({ args: [...args], cwd })
    return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false }
  })
  return { runGitCalls, runGitMock }
})

vi.mock('../../../src/main/git.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/git.ts')>()
  return { ...actual, runGit: runGitMock }
})

const { discard, stage, unstage } = await import('../../../src/main/gitWrite.ts')

function fileStatus(overrides: Partial<GitFileStatus> = {}): GitFileStatus {
  return { kind: 'modified', path: 'a.txt', originalPath: null, pathIsValid: true, ...overrides }
}

beforeEach(() => {
  runGitCalls.length = 0
})

describe('gitWrite argv (whole-array assertions)', () => {
  it('stage: add -- <path>', async () => {
    await stage('a.txt', '/repo')
    expect(runGitCalls).toEqual([{ args: ['add', '--', 'a.txt'], cwd: '/repo' }])
  })

  // MUTATION: dropping '--' from unstage's argv stays green under every real-git outcome test that
  // doesn't use a leading-'-' path.
  it('unstage: restore --staged -- <path>', async () => {
    await unstage('a.txt', '/repo')
    expect(runGitCalls).toEqual([{ args: ['restore', '--staged', '--', 'a.txt'], cwd: '/repo' }])
  })

  // MUTATION: dropping '--' from `rm -f` stays green the same way.
  it('discard staged+added: rm -f -- <path>', async () => {
    await discard(fileStatus({ kind: 'added' }), true, '/repo')
    expect(runGitCalls).toEqual([{ args: ['rm', '-f', '--', 'a.txt'], cwd: '/repo' }])
  })

  // MUTATION: dropping '--source=HEAD' here is behaviour-identical (restore --staged --worktree
  // already defaults to HEAD), so no outcome test can ever catch it — only this layer can.
  it('discard staged+other: restore --source=HEAD --staged --worktree -- <path>', async () => {
    await discard(fileStatus({ kind: 'modified' }), true, '/repo')
    expect(runGitCalls).toEqual([
      { args: ['restore', '--source=HEAD', '--staged', '--worktree', '--', 'a.txt'], cwd: '/repo' },
    ])
  })

  it('discard staged+rename: originalPath appended after the -- guard', async () => {
    await discard(fileStatus({ kind: 'renamed', path: 'new.txt', originalPath: 'old.txt' }), true, '/repo')
    expect(runGitCalls).toEqual([
      {
        args: ['restore', '--source=HEAD', '--staged', '--worktree', '--', 'new.txt', 'old.txt'],
        cwd: '/repo',
      },
    ])
  })

  // MUTATION: dropping '-d' stays green under the outcome test — `git clean -f -- scratch/` deletes
  // an explicitly-named untracked directory anyway.
  it('discard unstaged+untracked: clean -f -d -- <path>', async () => {
    await discard(fileStatus({ kind: 'untracked', path: 'scratch/' }), false, '/repo')
    expect(runGitCalls).toEqual([{ args: ['clean', '-f', '-d', '--', 'scratch/'], cwd: '/repo' }])
  })

  // MUTATION: dropping '--source=HEAD' here is the same behaviour-identical case as the staged one.
  it('discard unstaged+conflicted: restore --source=HEAD --staged --worktree -- <path>', async () => {
    await discard(fileStatus({ kind: 'conflicted' }), false, '/repo')
    expect(runGitCalls).toEqual([
      { args: ['restore', '--source=HEAD', '--staged', '--worktree', '--', 'a.txt'], cwd: '/repo' },
    ])
  })

  // MUTATION: dropping '--' from the unstaged default `restore` stays green the same way as unstage.
  it('discard unstaged+other: restore -- <path>', async () => {
    await discard(fileStatus({ kind: 'modified' }), false, '/repo')
    expect(runGitCalls).toEqual([{ args: ['restore', '--', 'a.txt'], cwd: '/repo' }])
  })
})
