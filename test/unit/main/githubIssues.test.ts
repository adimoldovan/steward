import { EventEmitter } from 'node:events'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import { readGitHubIssues } from '../../../src/main/githubIssues.ts'
import type { Spawn } from '../../../src/main/externalApps.ts'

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
 * The thin reader half of `GitHubIssuesReader`. Command shape and error/parse branching are pinned
 * in `test/shared/githubIssue.test.ts`; this checks wiring — the right command, in `cwd`, threaded
 * through to `decodeGitHubIssuesResult`.
 */
describe('readGitHubIssues', () => {
  it('runs the issues command in cwd and returns the decoded list', async () => {
    const { spawn, calls, child } = fakeSpawn()
    const result = readGitHubIssues(CWD, 'gh', { spawn })
    await settle()
    expect(calls[0]!.args[3]).toBe('gh issue list --json number,title,state,url,labels --state open --limit 100')
    expect((calls[0]!.options as { cwd: string }).cwd).toBe(CWD)

    const issue = { number: 1, title: 'T', state: 'OPEN', url: 'https://x/1', labels: [] }
    child.stdout.emit('data', Buffer.from(JSON.stringify([issue])))
    child.emit('close', 0)
    expect(await result).toEqual({ status: 'ok', value: [issue] })
  })

  it('runs a remote workspace\'s call through its prefix, rooted at the VM path', async () => {
    const { spawn, calls } = fakeSpawn()
    void readGitHubIssues('/Users/me/OrbStack/dev-vm/srv/app', 'gh', { spawn }, 'orb -m dev-vm')
    await settle()
    expect(calls[0]!.args[3]).toBe(
      "orb -m dev-vm sh -c 'cd '\\''/srv/app'\\'' && exec gh issue list --json number,title,state,url,labels --state open --limit 100'",
    )
  })

  it('reports the launch-failure message when gh never starts', async () => {
    const { spawn, child } = fakeSpawn()
    const result = readGitHubIssues(CWD, 'gh', { spawn })
    await settle()
    child.emit('error', new Error('spawn ENOENT'))
    expect(await result).toEqual({ status: 'unavailable', message: "Couldn't run gh. Is the GitHub CLI installed?" })
  })
})
