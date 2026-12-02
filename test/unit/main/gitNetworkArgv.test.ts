import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { GitResult } from '../../../src/main/git.ts'

/**
 * `gitNetwork.test.ts` proves the outcomes against a real remote. A healthy local remote cannot
 * show the stall, prompt and timeout guards, so this layer mocks `runGit` and checks only those.
 */

const { runGitCalls } = vi.hoisted(() => ({ runGitCalls: [] as Array<{ args: string[]; options: unknown }> }))

vi.mock('../../../src/main/git.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/git.ts')>()
  return {
    ...actual,
    runGit: async (args: readonly string[], _cwd: string, options?: unknown): Promise<GitResult> => {
      runGitCalls.push({ args: [...args], options })
      return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false }
    },
  }
})

const { fetchBranch, pullBranch, pushBranch } = await import('../../../src/main/gitNetwork.ts')

async function withSshCommand(value: string | undefined, run: () => Promise<unknown>): Promise<void> {
  const original = process.env.GIT_SSH_COMMAND
  if (value === undefined) delete process.env.GIT_SSH_COMMAND
  else process.env.GIT_SSH_COMMAND = value
  try {
    await run()
  } finally {
    if (original === undefined) delete process.env.GIT_SSH_COMMAND
    else process.env.GIT_SSH_COMMAND = original
  }
}

beforeEach(() => {
  runGitCalls.length = 0
})

describe('every network command', () => {
  it.each([
    ['fetch', fetchBranch, ['fetch']],
    ['pull', pullBranch, ['pull', '--ff-only']],
    ['push', pushBranch, ['push']],
  ] as const)('%s aborts a stalled transfer, never prompts, and has a two-minute limit', async (verb, command, tail) => {
    await withSshCommand(undefined, () => command('/repo'))
    const call = runGitCalls.find((c) => c.args.includes(verb))!
    expect(call.args).toEqual(['-c', 'http.lowSpeedLimit=1', '-c', 'http.lowSpeedTime=15', ...tail])
    expect(call.options).toEqual({
      timeoutMs: 2 * 60_000,
      env: { GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o ConnectTimeout=10' },
    })
  })

  it('layers onto an inherited GIT_SSH_COMMAND rather than replacing it', async () => {
    await withSshCommand('custom-ssh -F /tmp/conf', () => fetchBranch('/repo'))
    expect((runGitCalls[0]!.options as { env: Record<string, string> }).env.GIT_SSH_COMMAND).toBe(
      'custom-ssh -F /tmp/conf -o BatchMode=yes -o ConnectTimeout=10',
    )
  })
})
