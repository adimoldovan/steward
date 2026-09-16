import { EventEmitter } from 'node:events'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import type { Spawn } from '../../src/main/externalApps.ts'
import { readCIPoll } from '../../src/main/worktreeCIStatusDetector.ts'
import { until } from '../helpers/wait.ts'

const CWD = realpathSync(tmpdir())

function fakeSpawn() {
  const calls: Array<{ args: string[]; cwd: unknown }> = []
  const children: Array<EventEmitter & { stdout: EventEmitter; stderr: EventEmitter }> = []
  const spawn = ((_file: string, args: readonly string[], options: { cwd?: unknown }) => {
    calls.push({ args: [...args], cwd: options.cwd })
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true })
    children.push(child)
    return child as unknown as ReturnType<Spawn>
  }) as Spawn
  return { spawn, calls, children }
}

describe('readCIPoll', () => {
  it('runs gh pr view in the worktree path and parses what comes back', async () => {
    const { spawn, calls, children } = fakeSpawn()
    const result = readCIPoll({ id: 'w1', number: 42, path: CWD, remoteCommand: null, gh: 'ghe' }, { spawn })
    await until(() => children.length === 1)

    expect(calls[0]!.args[3]).toBe('ghe pr view 42 --json number,title,url,headRefName,state,author,statusCheckRollup,reviews')
    expect(calls[0]!.cwd).toBe(CWD)
    const view = { number: 42, title: 't', url: 'u', headRefName: 'b', state: 'OPEN', author: null, statusCheckRollup: [], reviews: [] }
    children[0]!.stdout.emit('data', Buffer.from(JSON.stringify(view)))
    children[0]!.emit('close', 0)
    expect(await result).toEqual({ pullRequest: { number: 42, title: 't', url: 'u', headRefName: 'b', state: 'OPEN', author: null }, ciStatus: null, reviews: [] })
  })

  it('prefixes the line for a remote worktree, and reads a failed exit as null', async () => {
    const { spawn, calls, children } = fakeSpawn()
    const result = readCIPoll({ id: 'w1', number: 42, path: CWD, remoteCommand: 'orb -m vm', gh: 'gh' }, { spawn })
    await until(() => children.length === 1)
    expect(calls[0]!.args[3]!.startsWith('orb -m vm gh pr view 42 ')).toBe(true)
    children[0]!.emit('close', 1)
    expect(await result).toBeNull()
  })
})
