import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { GitResult } from '../../../src/main/git.ts'

/**
 * Argv-level layer beside `gitNetwork.test.ts`'s real-git outcome tests, not a replacement for
 * them: `runGit` is mocked so every call's exact `args`/`cwd`/`options` can be asserted whole. This
 * is the only way to pin the `-c http.lowSpeedLimit=1 -c http.lowSpeedTime=15` prefix, the exact
 * `GIT_SSH_COMMAND` composition, the two-minute timeout, and the pull preflight's skip-on-failure —
 * none of which a real-git outcome test on a healthy local repository can tell apart from dropping
 * the flag entirely.
 */

const { runGitCalls, runGitMock } = vi.hoisted(() => {
  const runGitCalls: Array<{ args: string[]; cwd: string; options: unknown }> = []
  const runGitMock = vi.fn(
    async (args: readonly string[], cwd: string, options?: unknown): Promise<import('../../../src/main/git.ts').GitResult> => {
      runGitCalls.push({ args: [...args], cwd, options })
      return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false }
    },
  )
  return { runGitCalls, runGitMock }
})

vi.mock('../../../src/main/git.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/git.ts')>()
  return { ...actual, runGit: runGitMock }
})

const { fetchBranch, pullBranch, pushBranch } = await import('../../../src/main/gitNetwork.ts')

const LOW_SPEED_PREFIX = ['-c', 'http.lowSpeedLimit=1', '-c', 'http.lowSpeedTime=15']
const NETWORK_TIMEOUT_MS = 2 * 60_000
const PREFLIGHT_ARGS = ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']

function withSshCommand(value: string | undefined, run: () => Promise<void>): Promise<void> {
  const original = process.env.GIT_SSH_COMMAND
  if (value === undefined) delete process.env.GIT_SSH_COMMAND
  else process.env.GIT_SSH_COMMAND = value
  return run().finally(() => {
    if (original === undefined) delete process.env.GIT_SSH_COMMAND
    else process.env.GIT_SSH_COMMAND = original
  })
}

beforeEach(() => {
  runGitCalls.length = 0
  runGitMock.mockImplementation(async (args: readonly string[], cwd: string, options?: unknown) => {
    runGitCalls.push({ args: [...args], cwd, options })
    return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false }
  })
})

describe('fetchBranch', () => {
  it('runs the exact low-speed argv, cwd, timeout, and a GIT_SSH_COMMAND of "ssh ..." when nothing is inherited', async () => {
    await withSshCommand(undefined, async () => {
      const outcome = await fetchBranch('/repo')
      expect(outcome).toEqual({ ok: true })
      expect(runGitCalls).toEqual([
        {
          args: [...LOW_SPEED_PREFIX, 'fetch'],
          cwd: '/repo',
          options: {
            timeoutMs: NETWORK_TIMEOUT_MS,
            env: { GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o ConnectTimeout=10' },
          },
        },
      ])
    })
  })

  // MUTATION: replacing (rather than layering onto) the inherited GIT_SSH_COMMAND stays green under
  // the "nothing inherited" test above — only a distinct inherited value catches it.
  it('layers onto an inherited GIT_SSH_COMMAND rather than replacing it', async () => {
    await withSshCommand('custom-ssh -F /tmp/conf', async () => {
      await fetchBranch('/repo')
      const call = runGitCalls[0]!
      expect((call.options as { env: Record<string, string> }).env.GIT_SSH_COMMAND).toBe(
        'custom-ssh -F /tmp/conf -o BatchMode=yes -o ConnectTimeout=10',
      )
    })
  })
})

describe('pullBranch', () => {
  it('runs only the local preflight when it fails, never the network pull, with the app-authored message', async () => {
    runGitMock.mockImplementationOnce(async (args: readonly string[], cwd: string, options?: unknown) => {
      runGitCalls.push({ args: [...args], cwd, options })
      return { status: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false }
    })

    const outcome = await pullBranch('/repo')

    expect(outcome).toEqual({
      ok: false,
      skipped: true,
      message: 'Nothing to pull: the current branch has no upstream configured.',
    })
    // MUTATION: running `pull` regardless of the preflight result stays green under any real-git
    // outcome test on a repo where `pull --ff-only` happens to also fail — only counting calls (or
    // asserting the exact skip message) pins that `pull` never ran at all.
    expect(runGitCalls).toEqual([{ args: PREFLIGHT_ARGS, cwd: '/repo', options: undefined }])
  })

  it('runs the preflight (no low-speed prefix, no special env/timeout) then the exact pull argv/env/timeout on success', async () => {
    await withSshCommand(undefined, async () => {
      const outcome = await pullBranch('/repo')
      expect(outcome).toEqual({ ok: true })
      expect(runGitCalls).toEqual([
        { args: PREFLIGHT_ARGS, cwd: '/repo', options: undefined },
        {
          args: [...LOW_SPEED_PREFIX, 'pull', '--ff-only'],
          cwd: '/repo',
          options: {
            timeoutMs: NETWORK_TIMEOUT_MS,
            env: { GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o ConnectTimeout=10' },
          },
        },
      ])
    })
  })
})

describe('pushBranch', () => {
  it('runs the exact low-speed argv, cwd, timeout and env — no -u/--set-upstream', async () => {
    await withSshCommand(undefined, async () => {
      const outcome = await pushBranch('/repo')
      expect(outcome).toEqual({ ok: true })
      expect(runGitCalls).toEqual([
        {
          args: [...LOW_SPEED_PREFIX, 'push'],
          cwd: '/repo',
          options: {
            timeoutMs: NETWORK_TIMEOUT_MS,
            env: { GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o ConnectTimeout=10' },
          },
        },
      ])
    })
  })
})

describe('timeout reporting', () => {
  it('reports a killed process as a timeout, distinctly from a git failure, for each of the three commands', async () => {
    runGitMock.mockImplementation(async (args: readonly string[], cwd: string, options?: unknown): Promise<GitResult> => {
      runGitCalls.push({ args: [...args], cwd, options })
      // The preflight (pull's first call) still succeeds locally; only the network call times out.
      if (args[0] === 'rev-parse') return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false }
      return { status: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: true }
    })

    expect(await fetchBranch('/repo')).toEqual({ ok: false, message: 'Could not fetch: timed out.' })
    expect(await pullBranch('/repo')).toEqual({ ok: false, message: 'Could not pull: timed out.' })
    expect(await pushBranch('/repo')).toEqual({ ok: false, message: 'Could not push: timed out.' })
  })
})
