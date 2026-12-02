import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { WatchSignal } from '../../src/shared/fileSystem.ts'
import { FileWatchers } from '../../src/main/fileSystem.ts'
import { sleep, until } from '../unit/helpers/wait.ts'

/**
 * The half of `FileWatchers` no mock can speak for: what FSEvents actually reports, and so whether
 * the batch the filtering in `fileSystem.test.ts` is written against is the batch that arrives.
 *
 * It lives outside `test/unit` because it needs a real machine — macOS Seatbelt denies the FSEvents
 * lookup, so under an agent sandbox every `fs.watch` here fails `EMFILE` at once. `npm test` skips
 * this directory; `npm run test:live` and `npm run ci` run it, the same split the e2e suite has and
 * for the same reason.
 */

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'steward-live-watch-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true }).catch(() => undefined)
})

// Vitest's 5s default was always 2-4x too tight for this block's own ceilings: a test that calls
// `warm()` and then waits for its own signal designs for 300 + until 5000 + quiet 5350, twice over
// — about 21s. The timeout only makes those ceilings reachable; it adds no wait when they are not.
describe('FileWatchers over a live fs.watch', { timeout: 22000 }, () => {
  let watchers: FileWatchers
  let signals: { workspaceID: string; signal: WatchSignal }[]

  /**
   * The first batch after a recursive watch starts can also report the ancestor chain and the root
   * itself, so every test warms the watcher up and discards that batch before asserting.
   */
  async function warm(workspaceID = 'w1'): Promise<void> {
    await watchers.start(workspaceID, root)
    await sleep(300)
    await writeFile(join(root, 'warm.txt'), 'warm')
    await until(() => signals.length > 0)
    // The cold batch can arrive as more than one signal, and a leftover would show up as an extra
    // path in whatever the test asserts next, so wait for the stream to go quiet before clearing.
    await quiet()
    signals.length = 0
  }

  /**
   * Returns once no new signal has arrived for a debounce window and a bit, giving up after
   * `ceiling` so a pathologically noisy filesystem fails the next assertion instead of hanging
   * the suite to the vitest timeout.
   */
  async function quiet(ceiling = 5000): Promise<void> {
    const deadline = Date.now() + ceiling
    let seen = -1
    while (seen !== signals.length && Date.now() < deadline) {
      seen = signals.length
      await sleep(350)
    }
  }

  /** For the cases that assert *no* signal, where there is nothing to wait for. */
  async function settle(): Promise<void> {
    await sleep(700)
  }

  beforeEach(() => {
    signals = []
    watchers = new FileWatchers((workspaceID, signal) => signals.push({ workspaceID, signal }))
  })

  afterEach(() => {
    watchers.stop('w1')
  })

  it('delivers the paths it was given, keyed by workspace id', async () => {
    await mkdir(join(root, 'a', 'b'), { recursive: true })
    await warm()
    await writeFile(join(root, 'a', 'b', 'deep.txt'), 'x')
    await until(() => signals.length > 0)
    await quiet()

    expect(signals).toEqual([
      { workspaceID: 'w1', signal: { paths: [join(root, 'a', 'b', 'deep.txt')], treeChanged: true, statusChanged: true, refsChanged: true } },
    ])
  })

  it('reports a deletion as an ordinary change', async () => {
    await writeFile(join(root, 'doomed.txt'), 'x')
    await warm()
    await rm(join(root, 'doomed.txt'))
    await until(() => signals.length > 0)
    await quiet()

    expect(signals).toEqual([
      { workspaceID: 'w1', signal: { paths: [join(root, 'doomed.txt')], treeChanged: true, statusChanged: true, refsChanged: true } },
    ])
  })

  it('coalesces a burst, so six writes are not six signals', async () => {
    await warm()
    for (let i = 0; i < 6; i++) await writeFile(join(root, `b${i}.txt`), 'x')
    await until(() => signals.length > 0)
    await quiet()

    // Asserting exactly one signal would be asserting the machine's load, not the debounce.
    expect(signals.length).toBeLessThan(6)
    const paths = signals.flatMap((entry) => entry.signal.paths ?? [])
    for (let i = 0; i < 6; i++) expect(paths).toContain(join(root, `b${i}.txt`))
  })

  // Two warms and their waits: past the describe's budget when every ceiling is reached.
  it('stops delivering once stopped', { timeout: 35000 }, async () => {
    await warm()
    await writeFile(join(root, 'a.txt'), 'x')
    await until(() => signals.length > 0)
    expect(signals).toHaveLength(1)

    watchers.stop('w1')
    signals.length = 0
    await writeFile(join(root, 'b.txt'), 'x')
    await settle()
    expect(signals).toEqual([])

    // The positive control: the same root still reports writes to a watcher that is running.
    try {
      await warm('w2')
      await writeFile(join(root, 'c.txt'), 'x')
      await until(() => signals.some((entry) => entry.workspaceID === 'w2' && (entry.signal.paths ?? []).includes(join(root, 'c.txt'))))
      expect(signals.every((entry) => entry.workspaceID === 'w2')).toBe(true)
    } finally {
      watchers.stop('w2')
    }
  })

  it('says nothing at all about object-store churn once the watch is warm', async () => {
    // What a cold batch names is FSEvents' choice, not the code's: under a full-suite load the
    // first batch here was seen arriving as `.git/objects` alone (filtered away, so no signal at
    // all) and as `.git` alone (a signal, but `treeChanged: false`), as well as the documented
    // shape that names the root. Only the code's own promise is asserted here — that a warm watch
    // stays silent through pure churn.
    await mkdir(join(root, '.git', 'objects'), { recursive: true })
    await warm()

    await writeFile(join(root, '.git', 'objects', 'churn'), 'x')
    await settle()

    expect(signals).toEqual([])

    // The positive control, and the reason this test is worth anything: silence proves the filter
    // only if the watch was listening through it. Without this a dead watcher passes the assertion
    // above, which is how the test read green under a sandbox where every `fs.watch` fails.
    await writeFile(join(root, 'ordinary.txt'), 'x')
    await until(() => signals.length > 0)
    await quiet()

    expect(signals).toEqual([
      { workspaceID: 'w1', signal: { paths: [join(root, 'ordinary.txt')], treeChanged: true, statusChanged: true, refsChanged: false } },
    ])
  })

  it('leaves a workspace silently unwatched when the root does not exist', async () => {
    await watchers.start('missing', join(root, 'nowhere'))

    expect(watchers.isWatching('missing')).toBe(false)
  })
})
