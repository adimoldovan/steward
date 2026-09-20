import { watch } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WorktreeBranchWatcher } from '../../src/main/worktreeBranchWatcher.ts'
import { sleep, until } from '../unit/helpers/wait.ts'
import { workspace } from '../unit/helpers/workspace.ts'

/**
 * See the header of `fileWatch.test.ts`: real FSEvents, so a real machine. What it adds over the
 * mocked block in `worktreeBranchWatcher.test.ts` is that a recursive watch on a repo root really
 * does deliver `refs/heads`, and that the churn filter really does see `objects` to drop.
 */

// An explicit, generous block-level timeout rather than a bare sleep tuned until it passes.
describe('WorktreeBranchWatcher over a live fs.watch', { timeout: 15000 }, () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'stewardx-branch-watcher-'))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true }).catch(() => undefined)
  })

  it('refreshes for a real write under refs/heads, and not for one under objects', async () => {
    await mkdir(join(root, '.git', 'refs', 'heads'), { recursive: true })
    await mkdir(join(root, '.git', 'objects'), { recursive: true })
    const repo = workspace({ id: 'repo', path: root })
    const live = workspace({ id: 'w1', path: join(root, 'worktree'), parentID: 'repo' })
    let calls = 0
    const watcher = new WorktreeBranchWatcher(
      () => Promise.resolve([repo, live]),
      '/does-not-matter',
      {
        // Only the watch itself is real here — the branch reads are not what this block tests, and a
        // real `git symbolic-ref` against a directory that is not an actual worktree would only add
        // noise (a spawn, a non-zero exit) to a test about `fs.watch` and the path filter.
        readBranch: () => {
          calls += 1
          return Promise.resolve({ type: 'absent' })
        },
        startWatch: (dir) => watch(dir, { recursive: true }),
      },
    )

    try {
      await watcher.refresh()
      calls = 0
      // The first batch after a recursive watch starts can report the ancestor chain and the root
      // itself, so let it settle before writing the file this test actually cares about.
      await sleep(400)

      await writeFile(join(root, '.git', 'objects', 'churn'), 'x')
      await sleep(700)
      expect(calls).toBe(0)

      await writeFile(join(root, '.git', 'refs', 'heads', 'main'), 'abcabc\n')
      await until(() => calls > 0)

      expect(calls).toBeGreaterThan(0)
    } finally {
      watcher.dispose()
    }
  })
})
