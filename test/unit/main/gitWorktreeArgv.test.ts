import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Spawn } from '../../../src/main/externalApps.ts'

/**
 * What `gitWorktree.test.ts`'s real repositories cannot show: the timeout a remove runs with, a
 * hook list that cannot be read, and where each step of a remote workspace's pull-request checkout runs.
 */

const { runGitCalls, nextResult } = vi.hoisted(() => ({
  runGitCalls: [] as Array<{ args: string[]; cwd: string; options: unknown }>,
  nextResult: { value: null as { status: number | null; stdout: Buffer; stderr: Buffer; timedOut: boolean } | null },
}))

vi.mock('../../../src/main/git.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/git.ts')>()
  return {
    ...actual,
    runGit: async (args: readonly string[], cwd: string, options?: unknown) => {
      runGitCalls.push({ args: [...args], cwd, options })
      const result = nextResult.value ?? { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false }
      nextResult.value = null
      return result
    },
  }
})

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, mkdir: vi.fn(async () => undefined) }
})

const { addPullRequestWorktree, addWorktree, readBranch, removeWorktree, REMOVE_TIMEOUT_MS } = await import('../../../src/main/gitWorktree.ts')

beforeEach(() => {
  runGitCalls.length = 0
  nextResult.value = null
})

// Real git prints nothing to stdout when this read fails, so only a stubbed result can show it.
it('readBranch: a non-zero exit is absent even if stdout is somehow non-empty', async () => {
  nextResult.value = { status: 1, stdout: Buffer.from('feature\n'), stderr: Buffer.alloc(0), timedOut: false }
  expect(await readBranch('/repo-worktrees/feature')).toEqual({ type: 'absent' })
})

// MUTATION: dropping the option puts the remove back on the 30 s default, which a monorepo's
// node_modules outlasts.
it('removeWorktree runs with the long remove timeout, not the read default', async () => {
  await removeWorktree('/repo-worktrees/feature', '/repo', true)
  expect(runGitCalls[0]?.options).toEqual({ timeoutMs: REMOVE_TIMEOUT_MS })
})

describe('addWorktree, when it lists the hooks to turn off', () => {
  const add = () => addWorktree('feature', '/no/such/repo-worktrees/feature', '/no/such/repo')

  it.each([
    ['times out', { status: null, timedOut: true }],
    ['does not start', { status: null, timedOut: false }],
    ['fails', { status: 128, timedOut: false }],
  ])('makes no worktree if git %s', async (_name, result) => {
    nextResult.value = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), ...result }
    expect((await add()).ok).toBe(false)
    expect(runGitCalls.map((c) => c.args[0])).toEqual(['config'])
  })

  // Git exits 1 when no key matches.
  it('makes the worktree if the config names no hook', async () => {
    nextResult.value = { status: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false }
    expect(await add()).toEqual({ ok: true })
    expect(runGitCalls.at(-1)?.args).toContain('worktree')
  })
})

describe('addPullRequestWorktree, remote workspace', () => {
  it("adds the worktree Mac-side, and runs only gh in the VM, rooted at the worktree's VM path", async () => {
    const shells: Array<{ line: string | undefined; cwd: unknown }> = []
    const spawn = ((_file: string, args: readonly string[], options: { cwd?: unknown }) => {
      shells.push({ line: args[3], cwd: options.cwd })
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true })
      setTimeout(() => child.emit('close', 0), 0)
      return child
    }) as unknown as Spawn
    const path = '/Users/me/OrbStack/vm/srv/repo-worktrees/pr-12'

    expect(await addPullRequestWorktree(12, path, '/Users/me/OrbStack/vm/srv/repo', 'gh', 'orb -m vm', null, { spawn })).toEqual({ ok: true })

    expect(runGitCalls.map((c) => [c.args, c.cwd])).toEqual([[['worktree', 'add', '--detach', path], '/Users/me/OrbStack/vm/srv/repo']])
    expect(shells).toEqual([{ line: "orb -m vm sh -c 'cd '\\''/srv/repo-worktrees/pr-12'\\'' && exec gh pr checkout 12'", cwd: path }])
  })
})
