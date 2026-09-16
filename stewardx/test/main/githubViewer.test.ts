import { EventEmitter } from 'node:events'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import { readGitHubViewerLogin } from '../../src/main/githubViewer.ts'
import type { Spawn } from '../../src/main/externalApps.ts'

const CWD = realpathSync(tmpdir())

interface FakeChild extends EventEmitter {
  stdout: EventEmitter
  stderr: EventEmitter
  kill: () => void
}

function fakeSpawn(): { spawn: Spawn; calls: Array<{ file: string; args: string[]; options: unknown }>; child: FakeChild } {
  const child = new EventEmitter() as FakeChild
  Object.assign(child, { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => undefined })
  const calls: Array<{ file: string; args: string[]; options: unknown }> = []
  const spawn = ((file: string, args: readonly string[], options: unknown) => {
    calls.push({ file, args: [...args], options })
    return child as unknown as ReturnType<Spawn>
  }) as Spawn
  return { spawn, calls, child }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve()
}

/**
 * The thin reader half of `GitHubViewerReader`. The parser itself (every failure mode, blank-login
 * rejection, the two-stage parse) is pinned in `test/shared/githubViewer.test.ts`; this just checks
 * the reader spawns the right command in the right place and threads the result through.
 */
describe('readGitHubViewerLogin', () => {
  it('runs `gh api user` in cwd and returns the parsed login', async () => {
    const { spawn, calls, child } = fakeSpawn()
    const result = readGitHubViewerLogin(CWD, 'gh', { spawn })
    await settle()
    expect(calls[0]!.args[3]).toBe('gh api user')
    expect((calls[0]!.options as { cwd: string }).cwd).toBe(CWD)

    child.stdout.emit('data', Buffer.from(JSON.stringify({ login: 'adimoldovan' })))
    child.emit('close', 0)
    expect(await result).toBe('adimoldovan')
  })

  it('swaps in an overridden gh token', async () => {
    const { spawn, calls, child } = fakeSpawn()
    const result = readGitHubViewerLogin(CWD, 'ghe', { spawn })
    await settle()
    expect(calls[0]!.args[3]).toBe('ghe api user')
    child.emit('close', 1)
    await result
  })

  it('returns null when the process never launches', async () => {
    const { spawn, child } = fakeSpawn()
    const result = readGitHubViewerLogin(CWD, 'gh', { spawn })
    await settle()
    child.emit('error', new Error('spawn ENOENT'))
    expect(await result).toBeNull()
  })
})
