import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import { readFizzyCards } from '../../../src/main/fizzyCards.ts'
import { fakeSpawn } from '../helpers/fakeSpawn.ts'

const CWD = realpathSync(tmpdir())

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
    const command = calls[0]!.args[3]
    expect(command).toMatch(/^orb -m dev-vm /)
    expect(command).toContain('/srv/app')
    expect(command).not.toContain('/Users/me/OrbStack')
    expect(command).toContain('fizzy card list')
  })
})
