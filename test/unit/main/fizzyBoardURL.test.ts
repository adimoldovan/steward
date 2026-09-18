import { EventEmitter } from 'node:events'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CLI_TIMEOUT_MS } from '../../../src/main/cli.ts'
import { readFizzyBoardURL } from '../../../src/main/fizzyBoardURL.ts'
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
 * The thin reader half of `FizzyBoardURL.read`. Parse branching is pinned in
 * `test/shared/fizzyBoardURL.test.ts`; this checks wiring, plus §12 trap 10's asymmetry — no distinct
 * message on failure, a bare `null`.
 */
describe('readFizzyBoardURL', () => {
  it('runs the board-show command in cwd and returns the parsed url', async () => {
    const { spawn, calls, child } = fakeSpawn()
    const result = readFizzyBoardURL('03g8w4j236qfpaqrgv1esriwt', CWD, 'fizzy', { spawn })
    await settle()
    expect(calls[0]!.args[3]).toBe("fizzy board show '03g8w4j236qfpaqrgv1esriwt'")
    expect((calls[0]!.options as { cwd: string }).cwd).toBe(CWD)

    child.stdout.emit('data', Buffer.from(JSON.stringify({ success: true, data: { url: 'https://app.fizzy.do/1/boards/x' } })))
    child.emit('close', 0)
    expect(await result).toBe('https://app.fizzy.do/1/boards/x')
  })

  it('runs a remote workspace\'s call through its prefix, rooted at the VM path', async () => {
    const { spawn, calls } = fakeSpawn()
    void readFizzyBoardURL('b1', '/Users/me/OrbStack/dev-vm/srv/app', 'fizzy', { spawn }, 'orb -m dev-vm')
    await settle()
    expect(calls[0]!.args[3]).toBe("orb -m dev-vm sh -c 'cd '\\''/srv/app'\\'' && exec fizzy board show '\\''b1'\\'''")
  })

  it('collapses a launch failure to a bare null, not a message', async () => {
    const { spawn, child } = fakeSpawn()
    const result = readFizzyBoardURL('board1', CWD, 'fizzy', { spawn })
    await settle()
    child.emit('error', new Error('spawn ENOENT'))
    expect(await result).toBeNull()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  // A timed-out run can have captured a complete, valid envelope on stdout before the kill —
  // the fixture must carry one, or this proves nothing about the new timeout check (a launch
  // failure already returns null for the unrelated reason that stdout is empty).
  it('returns null on a timeout even though stdout captured a complete, valid envelope first', async () => {
    vi.useFakeTimers()
    const { spawn, child } = fakeSpawn()
    const result = readFizzyBoardURL('board1', CWD, 'fizzy', { spawn })
    await vi.advanceTimersByTimeAsync(0)
    child.stdout.emit('data', Buffer.from(JSON.stringify({ success: true, data: { url: 'https://app.fizzy.do/1/boards/x' } })))
    await vi.advanceTimersByTimeAsync(CLI_TIMEOUT_MS + 4_000)
    expect(await result).toBeNull()
  })
})
