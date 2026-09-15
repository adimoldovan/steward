import { EventEmitter } from 'node:events'
import { watch } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BranchRead } from '../../src/shared/worktreeBranches.ts'
import type { Workspace } from '../../src/shared/workspace.ts'
import { WorktreeBranchWatcher, type WorktreeBranchWatcherDeps } from '../../src/main/worktreeBranchWatcher.ts'

const HOME = '/Users/me'

function workspace(overrides: Partial<Workspace> & { id: string }): Workspace {
  return {
    id: overrides.id,
    name: overrides.name ?? overrides.id,
    path: overrides.path ?? `~/${overrides.id}`,
    parentID: overrides.parentID ?? null,
    group: overrides.group ?? null,
    archivedAt: overrides.archivedAt ?? null,
    plainWorktree: overrides.plainWorktree ?? false,
    claudeCommand: overrides.claudeCommand ?? null,
    remoteCommand: overrides.remoteCommand ?? null,
    workStatus: overrides.workStatus ?? null,
    autoPullOnActivate: overrides.autoPullOnActivate ?? null,
    commands: overrides.commands ?? null,
  }
}

/** A real `FSWatcher` is an `EventEmitter` too, so this needs nothing but a `close` (matches
 *  `fileSystem.test.ts`'s `FakeWatch`). */
class FakeWatch extends EventEmitter {
  closed = false
  close(): void {
    this.closed = true
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

describe('WorktreeBranchWatcher.refresh', () => {
  let started: { gitDir: string; watch: FakeWatch }[]
  let reads: Map<string, BranchRead>
  let onGitChanged: ReturnType<typeof vi.fn<() => void>>
  let watcher: WorktreeBranchWatcher

  function newWatcher(): WorktreeBranchWatcher {
    onGitChanged = vi.fn<() => void>()
    started = []
    const deps: WorktreeBranchWatcherDeps = {
      readBranch: (worktreePath) => Promise.resolve(reads.get(worktreePath) ?? { type: 'absent' }),
      startWatch: (gitDir) => {
        const watch = new FakeWatch()
        started.push({ gitDir, watch })
        return watch
      },
    }
    watcher = new WorktreeBranchWatcher(onGitChanged, deps)
    return watcher
  }

  beforeEach(() => {
    reads = new Map()
  })

  it('reads only live git worktrees, not the repo itself or a plain worktree', async () => {
    const w = newWatcher()
    const repo = workspace({ id: 'repo', path: '~/repo' })
    const live = workspace({ id: 'w1', path: '~/repo-worktrees/w1', parentID: 'repo' })
    const plain = workspace({ id: 'w2', path: '~/repo', parentID: 'repo', plainWorktree: true })
    reads.set('/Users/me/repo-worktrees/w1', { type: 'found', branch: 'feature' })

    await w.refresh([repo, live, plain], HOME)

    expect(w.branches).toEqual({ w1: 'feature' })
  })

  it('publishes a merged map to subscribers', async () => {
    const w = newWatcher()
    const seen: unknown[] = []
    w.onChange((map) => seen.push(map))
    const repo = workspace({ id: 'repo', path: '~/repo' })
    const live = workspace({ id: 'w1', path: '~/repo-worktrees/w1', parentID: 'repo' })
    reads.set('/Users/me/repo-worktrees/w1', { type: 'found', branch: 'feature' })

    await w.refresh([repo, live], HOME)

    expect(seen).toEqual([{ w1: 'feature' }])
  })

  it('skips publishing when a refresh changes nothing', async () => {
    const w = newWatcher()
    const repo = workspace({ id: 'repo', path: '~/repo' })
    const live = workspace({ id: 'w1', path: '~/repo-worktrees/w1', parentID: 'repo' })
    reads.set('/Users/me/repo-worktrees/w1', { type: 'found', branch: 'feature' })
    await w.refresh([repo, live], HOME)

    const seen: unknown[] = []
    w.onChange((map) => seen.push(map))
    await w.refresh([repo, live], HOME)

    expect(seen).toEqual([])
  })

  it('publishes a changed map when a refresh reads a different branch than last time — the rename case', async () => {
    const w = newWatcher()
    const repo = workspace({ id: 'repo', path: '~/repo' })
    const live = workspace({ id: 'w1', path: '~/repo-worktrees/w1', parentID: 'repo' })
    reads.set('/Users/me/repo-worktrees/w1', { type: 'found', branch: 'feature' })
    await w.refresh([repo, live], HOME)
    expect(w.branches).toEqual({ w1: 'feature' })

    const seen: unknown[] = []
    w.onChange((map) => seen.push(map))
    reads.set('/Users/me/repo-worktrees/w1', { type: 'found', branch: 'renamed-feature' })
    await w.refresh([repo, live], HOME)

    expect(seen).toEqual([{ w1: 'renamed-feature' }])
    expect(w.branches).toEqual({ w1: 'renamed-feature' })
  })

  it('keeps the last-known branch across a refresh where the read failed', async () => {
    const w = newWatcher()
    const repo = workspace({ id: 'repo', path: '~/repo' })
    const live = workspace({ id: 'w1', path: '~/repo-worktrees/w1', parentID: 'repo' })
    reads.set('/Users/me/repo-worktrees/w1', { type: 'found', branch: 'feature' })
    await w.refresh([repo, live], HOME)
    expect(w.branches).toEqual({ w1: 'feature' })

    reads.set('/Users/me/repo-worktrees/w1', { type: 'failed' })
    await w.refresh([repo, live], HOME)

    expect(w.branches).toEqual({ w1: 'feature' })
  })

  it('clears an entry once the worktree is no longer live', async () => {
    const w = newWatcher()
    const repo = workspace({ id: 'repo', path: '~/repo' })
    const live = workspace({ id: 'w1', path: '~/repo-worktrees/w1', parentID: 'repo' })
    reads.set('/Users/me/repo-worktrees/w1', { type: 'found', branch: 'feature' })
    await w.refresh([repo, live], HOME)
    expect(w.branches).toEqual({ w1: 'feature' })

    const archived = { ...live, archivedAt: 1000 }
    await w.refresh([repo, archived], HOME)

    expect(w.branches).toEqual({})
  })

  it('starts one watcher shared by two worktrees of the same repo', async () => {
    const w = newWatcher()
    const repo = workspace({ id: 'repo', path: '~/repo' })
    const a = workspace({ id: 'a', path: '~/repo-worktrees/a', parentID: 'repo' })
    const b = workspace({ id: 'b', path: '~/repo-worktrees/b', parentID: 'repo' })

    await w.refresh([repo, a, b], HOME)

    expect(started).toHaveLength(1)
    expect(started[0]!.gitDir).toBe(join('/Users/me/repo', '.git'))
  })

  it('does not restart an unchanged repo watcher on a later refresh', async () => {
    const w = newWatcher()
    const repo = workspace({ id: 'repo', path: '~/repo' })
    const live = workspace({ id: 'w1', path: '~/repo-worktrees/w1', parentID: 'repo' })
    await w.refresh([repo, live], HOME)
    await w.refresh([repo, live], HOME)

    expect(started).toHaveLength(1)
    expect(started[0]!.watch.closed).toBe(false)
  })

  it('stops the watcher for a repo with no live worktree left', async () => {
    const w = newWatcher()
    const repo = workspace({ id: 'repo', path: '~/repo' })
    const live = workspace({ id: 'w1', path: '~/repo-worktrees/w1', parentID: 'repo' })
    await w.refresh([repo, live], HOME)
    expect(started[0]!.watch.closed).toBe(false)

    await w.refresh([repo], HOME)

    expect(started[0]!.watch.closed).toBe(true)
  })

  // The moved-`.git` rebuild (survey §4): the repo's own path changed underneath its id, so the old
  // watcher is watching a stale inode and has to be closed, not reused.
  it('rebuilds the watcher when the repo moves, rather than watching the stale path', async () => {
    const w = newWatcher()
    const repo = workspace({ id: 'repo', path: '~/repo' })
    const live = workspace({ id: 'w1', path: '~/repo-worktrees/w1', parentID: 'repo' })
    await w.refresh([repo, live], HOME)
    expect(started).toHaveLength(1)
    expect(started[0]!.watch.closed).toBe(false)

    const movedRepo = { ...repo, path: '~/repo-moved' }
    const movedLive = { ...live, path: '~/repo-moved-worktrees/w1' }
    await w.refresh([movedRepo, movedLive], HOME)

    expect(started).toHaveLength(2)
    expect(started[0]!.watch.closed).toBe(true)
    expect(started[1]!.gitDir).toBe(join('/Users/me/repo-moved', '.git'))
    expect(started[1]!.watch.closed).toBe(false)
  })

  it('newest refresh wins: a slow refresh publishing after a faster, later one does not overwrite it', async () => {
    newWatcher() // resets `started`/`onGitChanged`; this test builds its own watcher below.
    const repo = workspace({ id: 'repo', path: '~/repo' })
    const live = workspace({ id: 'w1', path: '~/repo-worktrees/w1', parentID: 'repo' })

    const slow = deferred<BranchRead>()
    const readBranch = vi.fn((worktreePath: string) => {
      return worktreePath === '/Users/me/repo-worktrees/w1' && readBranch.mock.calls.length === 1
        ? slow.promise
        : Promise.resolve<BranchRead>({ type: 'found', branch: 'fast' })
    })
    const w2 = new WorktreeBranchWatcher(onGitChanged, {
      readBranch,
      startWatch: (gitDir) => {
        const watch = new FakeWatch()
        started.push({ gitDir, watch })
        return watch
      },
    })

    const first = w2.refresh([repo, live], HOME)
    await w2.refresh([repo, live], HOME)
    expect(w2.branches).toEqual({ w1: 'fast' })

    slow.resolve({ type: 'found', branch: 'slow-and-stale' })
    await first

    expect(w2.branches).toEqual({ w1: 'fast' })
  })

  it('does nothing once disposed', async () => {
    const w = newWatcher()
    const repo = workspace({ id: 'repo', path: '~/repo' })
    const live = workspace({ id: 'w1', path: '~/repo-worktrees/w1', parentID: 'repo' })
    await w.refresh([repo, live], HOME)
    expect(started[0]!.watch.closed).toBe(false)

    w.dispose()

    expect(started[0]!.watch.closed).toBe(true)
    const seen: unknown[] = []
    w.onChange((map) => seen.push(map))
    await w.refresh([repo, live], HOME)
    expect(seen).toEqual([])
  })
})

describe('WorktreeBranchWatcher .git change wiring', () => {
  let started: FakeWatch[]
  let onGitChanged: ReturnType<typeof vi.fn<() => void>>
  let watcher: WorktreeBranchWatcher

  beforeEach(() => {
    vi.useFakeTimers()
    started = []
    onGitChanged = vi.fn<() => void>()
    watcher = new WorktreeBranchWatcher(onGitChanged, {
      readBranch: () => Promise.resolve({ type: 'absent' }),
      startWatch: () => {
        const fake = new FakeWatch()
        started.push(fake)
        return fake
      },
    })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  async function warm(): Promise<void> {
    const repo = workspace({ id: 'repo', path: '~/repo' })
    const live = workspace({ id: 'w1', path: '~/repo-worktrees/w1', parentID: 'repo' })
    await watcher.refresh([repo, live], HOME)
  }

  it('calls back, after the debounce, for a branch-relevant path', async () => {
    await warm()
    started[0]!.emit('change', 'change', 'refs/heads/main')
    expect(onGitChanged).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(200)

    expect(onGitChanged).toHaveBeenCalledTimes(1)
  })

  it('does not call back for ordinary git churn', async () => {
    await warm()
    started[0]!.emit('change', 'change', 'objects/4b/825dc642cb6eb9a060e54bf8d69288fbee4904')
    await vi.advanceTimersByTimeAsync(200)

    expect(onGitChanged).not.toHaveBeenCalled()
  })

  it('treats an unknown (null) filename as relevant, rather than dropping it silently', async () => {
    await warm()
    started[0]!.emit('change', 'rename', null)
    await vi.advanceTimersByTimeAsync(200)

    expect(onGitChanged).toHaveBeenCalledTimes(1)
  })

  it('coalesces a burst into one call', async () => {
    await warm()
    started[0]!.emit('change', 'change', 'HEAD')
    started[0]!.emit('change', 'change', 'HEAD')
    started[0]!.emit('change', 'change', 'refs/heads/main')
    await vi.advanceTimersByTimeAsync(200)

    expect(onGitChanged).toHaveBeenCalledTimes(1)
  })

  it('closes the repo watch once it errors, rather than leaving a dead one behind', async () => {
    await warm()
    started[0]!.emit('error', new Error('EMFILE'))

    expect(started[0]!.closed).toBe(true)
  })
})

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'stewardx-branch-watcher-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true }).catch(() => undefined)
})

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function until(ready: () => boolean, ceiling = 5000): Promise<void> {
  const deadline = Date.now() + ceiling
  while (!ready() && Date.now() < deadline) await sleep(20)
}

// Same shape as `fileSystem.test.ts`'s "over a live fs.watch" block: an explicit, generous
// block-level timeout rather than a bare sleep tuned until it passes.
describe('WorktreeBranchWatcher over a live fs.watch', { timeout: 15000 }, () => {
  it('fires onGitChanged for a real write under refs/heads, and not for one under objects', async () => {
    await mkdir(join(root, '.git', 'refs', 'heads'), { recursive: true })
    await mkdir(join(root, '.git', 'objects'), { recursive: true })
    let calls = 0
    const watcher = new WorktreeBranchWatcher(
      () => {
        calls += 1
      },
      {
        // Only the watch itself is real here — the branch reads are not what this block tests, and a
        // real `git symbolic-ref` against a directory that is not an actual worktree would only add
        // noise (a spawn, a non-zero exit) to a test about `fs.watch` and the path filter.
        readBranch: () => Promise.resolve({ type: 'absent' }),
        startWatch: (dir) => watch(dir, { recursive: true }),
      },
    )
    const repo = workspace({ id: 'repo', path: root })
    const live = workspace({ id: 'w1', path: join(root, 'worktree'), parentID: 'repo' })

    try {
      await watcher.refresh([repo, live], '/does-not-matter')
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
