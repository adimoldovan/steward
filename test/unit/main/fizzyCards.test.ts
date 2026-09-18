import { EventEmitter } from 'node:events'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import { readFizzyCards } from '../../../src/main/fizzyCards.ts'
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
 * The thin reader half of `FizzyCardsReader`. Command shape and error/parse branching are pinned in
 * `test/shared/fizzyCard.test.ts`; this checks wiring — the right command, in `cwd`, threaded through
 * to `decodeFizzyCardsResult`.
 */
describe('readFizzyCards', () => {
  it('runs the card-list command in cwd and returns the decoded cards', async () => {
    const { spawn, calls, child } = fakeSpawn()
    const result = readFizzyCards('03g8w4j236qfpaqrgv1esriwt', CWD, 'fizzy', { spawn })
    await settle()
    expect(calls[0]!.args[3]).toBe("fizzy card list --board '03g8w4j236qfpaqrgv1esriwt'")
    expect((calls[0]!.options as { cwd: string }).cwd).toBe(CWD)

    const card = { number: 37, title: 'T', closed: false, url: 'https://x/37' }
    child.stdout.emit('data', Buffer.from(JSON.stringify({ success: true, data: [card] })))
    child.emit('close', 0)
    expect(await result).toEqual({ status: 'ok', cards: [card] })
  })

  it('runs a remote workspace\'s call through its prefix, rooted at the VM path', async () => {
    const { spawn, calls } = fakeSpawn()
    void readFizzyCards('b1', '/Users/me/OrbStack/dev-vm/srv/app', 'fizzy', { spawn }, 'orb -m dev-vm')
    await settle()
    expect(calls[0]!.args[3]).toBe(
      "orb -m dev-vm sh -c 'cd '\\''/srv/app'\\'' && exec fizzy card list --board '\\''b1'\\'''",
    )
  })

  it('reports the launch-failure message when fizzy never starts', async () => {
    const { spawn, child } = fakeSpawn()
    const result = readFizzyCards('board1', CWD, 'fizzy', { spawn })
    await settle()
    child.emit('error', new Error('spawn ENOENT'))
    expect(await result).toEqual({ status: 'unavailable', message: "Couldn't run fizzy. Is the Fizzy CLI installed?" })
  })

  it('reports the apiError branch even at exit 0 — fizzy signals failure inside the JSON, not the exit code', async () => {
    const { spawn, child } = fakeSpawn()
    const result = readFizzyCards('board1', CWD, 'fizzy', { spawn })
    await settle()
    child.stdout.emit('data', Buffer.from(JSON.stringify({ success: false, error: { message: 'board not found' } })))
    child.emit('close', 0)
    expect(await result).toEqual({ status: 'apiError', message: 'board not found' })
  })
})
