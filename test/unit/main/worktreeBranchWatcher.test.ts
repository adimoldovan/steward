import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BranchMap, BranchRead } from '../../../src/shared/worktreeBranches.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'
import { WorktreeBranchWatcher, type WorktreeBranchWatcherDeps } from '../../../src/main/worktreeBranchWatcher.ts'
import { workspace } from '../helpers/workspace.ts'

const HOME = '/Users/me'

/** A real `FSWatcher` is an `EventEmitter` too, so this needs nothing but a `close` (matches
 *  `fileSystem.test.ts`'s `FakeWatch`). */
class FakeWatch extends EventEmitter {
  closed = false
  close(): void {
    this.closed = true
  }
}

describe('WorktreeBranchWatcher.refresh', () => {
  let started: { gitDir: string; watch: FakeWatch }[]
  let reads: Map<string, BranchRead>
  let list: readonly Workspace[]
  let watcher: WorktreeBranchWatcher

  function newWatcher(): WorktreeBranchWatcher {
    started = []
    const deps: Partial<WorktreeBranchWatcherDeps> = {
      readBranch: (worktreePath) => Promise.resolve(reads.get(worktreePath) ?? { type: 'absent' }),
      startWatch: (gitDir) => {
        const watch = new FakeWatch()
        started.push({ gitDir, watch })
        return watch
      },
    }
    watcher = new WorktreeBranchWatcher(() => Promise.resolve(list), HOME, deps)
    return watcher
  }

  function refreshWith(w: WorktreeBranchWatcher, workspaces: readonly Workspace[]): Promise<void> {
    list = workspaces
    return w.refresh()
  }

  beforeEach(() => {
    reads = new Map()
    list = []
  })

  it('reads only live git worktrees, not the repo itself or a plain worktree', async () => {
    const w = newWatcher()
    const repo = workspace({ id: 'repo', path: '~/repo' })
    const live = workspace({ id: 'w1', path: '~/repo-worktrees/w1', parentID: 'repo' })
    const plain = workspace({ id: 'w2', path: '~/repo', parentID: 'repo', plainWorktree: true })
    reads.set('/Users/me/repo-worktrees/w1', { type: 'found', branch: 'feature' })

    await refreshWith(w, [repo, live, plain])

    expect(w.branches).toEqual({ w1: 'feature' })
  })

  it('publishes a merged map to subscribers', async () => {
    const w = newWatcher()
    const seen: unknown[] = []
    w.onChange((map) => seen.push(map))
    const repo = workspace({ id: 'repo', path: '~/repo' })
    const live = workspace({ id: 'w1', path: '~/repo-worktrees/w1', parentID: 'repo' })
    reads.set('/Users/me/repo-worktrees/w1', { type: 'found', branch: 'feature' })

    await refreshWith(w, [repo, live])

    expect(seen).toEqual([{ w1: 'feature' }])
  })

  it('skips publishing when a refresh changes nothing', async () => {
    const w = newWatcher()
    const repo = workspace({ id: 'repo', path: '~/repo' })
    const live = workspace({ id: 'w1', path: '~/repo-worktrees/w1', parentID: 'repo' })
    reads.set('/Users/me/repo-worktrees/w1', { type: 'found', branch: 'feature' })
    await refreshWith(w, [repo, live])

    const seen: unknown[] = []
    w.onChange((map) => seen.push(map))
    await refreshWith(w, [repo, live])

    expect(seen).toEqual([])
  })

  it('publishes a changed map when a refresh reads a different branch than last time — the rename case', async () => {
    const w = newWatcher()
    const repo = workspace({ id: 'repo', path: '~/repo' })
    const live = workspace({ id: 'w1', path: '~/repo-worktrees/w1', parentID: 'repo' })
    reads.set('/Users/me/repo-worktrees/w1', { type: 'found', branch: 'feature' })
    await refreshWith(w, [repo, live])
    expect(w.branches).toEqual({ w1: 'feature' })

    const seen: unknown[] = []
    w.onChange((map) => seen.push(map))
    reads.set('/Users/me/repo-worktrees/w1', { type: 'found', branch: 'renamed-feature' })
    await refreshWith(w, [repo, live])

    expect(seen).toEqual([{ w1: 'renamed-feature' }])
    expect(w.branches).toEqual({ w1: 'renamed-feature' })
  })

  it('keeps the last-known branch across a refresh where the read failed', async () => {
    const w = newWatcher()
    const repo = workspace({ id: 'repo', path: '~/repo' })
    const live = workspace({ id: 'w1', path: '~/repo-worktrees/w1', parentID: 'repo' })
    reads.set('/Users/me/repo-worktrees/w1', { type: 'found', branch: 'feature' })
    await refreshWith(w, [repo, live])
    expect(w.branches).toEqual({ w1: 'feature' })

    reads.set('/Users/me/repo-worktrees/w1', { type: 'failed' })
    await refreshWith(w, [repo, live])

    expect(w.branches).toEqual({ w1: 'feature' })
  })

  it('clears an entry once the worktree is no longer live', async () => {
    const w = newWatcher()
    const repo = workspace({ id: 'repo', path: '~/repo' })
    const live = workspace({ id: 'w1', path: '~/repo-worktrees/w1', parentID: 'repo' })
    reads.set('/Users/me/repo-worktrees/w1', { type: 'found', branch: 'feature' })
    await refreshWith(w, [repo, live])
    expect(w.branches).toEqual({ w1: 'feature' })

    const archived = { ...live, archivedAt: 1000 }
    await refreshWith(w, [repo, archived])

    expect(w.branches).toEqual({})
  })

  it('starts one watcher shared by two worktrees of the same repo', async () => {
    const w = newWatcher()
    const repo = workspace({ id: 'repo', path: '~/repo' })
    const a = workspace({ id: 'a', path: '~/repo-worktrees/a', parentID: 'repo' })
    const b = workspace({ id: 'b', path: '~/repo-worktrees/b', parentID: 'repo' })

    await refreshWith(w, [repo, a, b])

    expect(started).toHaveLength(1)
    expect(started[0]!.gitDir).toBe(join('/Users/me/repo', '.git'))
  })

  it('does not restart an unchanged repo watcher on a later refresh', async () => {
    const w = newWatcher()
    const repo = workspace({ id: 'repo', path: '~/repo' })
    const live = workspace({ id: 'w1', path: '~/repo-worktrees/w1', parentID: 'repo' })
    await refreshWith(w, [repo, live])
    await refreshWith(w, [repo, live])

    expect(started).toHaveLength(1)
    expect(started[0]!.watch.closed).toBe(false)
  })

  // A repo with no worktree row is still watched, so its first worktree made outside the app is seen.
  it('watches a repo with no live worktree, and stops once the repo leaves the list', async () => {
    const w = newWatcher()
    const repo = workspace({ id: 'repo', path: '~/repo' })
    await refreshWith(w, [repo])
    expect(started).toHaveLength(1)
    expect(started[0]!.watch.closed).toBe(false)

    await refreshWith(w, [])

    expect(started[0]!.watch.closed).toBe(true)
  })

  // The moved-`.git` rebuild: the repo's own path changed underneath its id, so the old
  // watcher is watching a stale inode and has to be closed, not reused.
  it('rebuilds the watcher when the repo moves, rather than watching the stale path', async () => {
    const w = newWatcher()
    const repo = workspace({ id: 'repo', path: '~/repo' })
    const live = workspace({ id: 'w1', path: '~/repo-worktrees/w1', parentID: 'repo' })
    await refreshWith(w, [repo, live])
    expect(started).toHaveLength(1)
    expect(started[0]!.watch.closed).toBe(false)

    const movedRepo = { ...repo, path: '~/repo-moved' }
    const movedLive = { ...live, path: '~/repo-moved-worktrees/w1' }
    await refreshWith(w, [movedRepo, movedLive])

    expect(started).toHaveLength(2)
    expect(started[0]!.watch.closed).toBe(true)
    expect(started[1]!.gitDir).toBe(join('/Users/me/repo-moved', '.git'))
    expect(started[1]!.watch.closed).toBe(false)
  })

  it('does nothing once disposed', async () => {
    const w = newWatcher()
    const repo = workspace({ id: 'repo', path: '~/repo' })
    const live = workspace({ id: 'w1', path: '~/repo-worktrees/w1', parentID: 'repo' })
    await refreshWith(w, [repo, live])
    expect(started[0]!.watch.closed).toBe(false)

    w.dispose()

    expect(started[0]!.watch.closed).toBe(true)
    const seen: unknown[] = []
    w.onChange((map) => seen.push(map))
    reads.set('/Users/me/repo-worktrees/w1', { type: 'found', branch: 'after-dispose' })
    await refreshWith(w, [repo, live])
    expect(seen).toEqual([])
  })
})

/**
 * Scoping and serialization. Every read is held until the test releases it, so a run can be
 * caught mid-flight and the requests that arrive meanwhile observed joining the pending run.
 */
describe('WorktreeBranchWatcher scoped, serialized refresh', () => {
  const repoA = workspace({ id: 'A', path: '~/A' })
  const a1 = workspace({ id: 'a1', path: '~/A-worktrees/a1', parentID: 'A' })
  const a2 = workspace({ id: 'a2', path: '~/A-worktrees/a2', parentID: 'A' })
  const repoB = workspace({ id: 'B', path: '~/B' })
  const b1 = workspace({ id: 'b1', path: '~/B-worktrees/b1', parentID: 'B' })
  const repoC = workspace({ id: 'C', path: '~/C' })
  const c1 = workspace({ id: 'c1', path: '~/C-worktrees/c1', parentID: 'C' })
  const ALL = [repoA, a1, a2, repoB, b1, repoC, c1]
  const path = (target: Workspace): string => target.path.replace('~', HOME)

  let list: readonly Workspace[] | null
  let listReads: number
  let branches: Map<string, string>
  let readPaths: string[]
  let held: (() => void)[]
  let hold: boolean
  let watches: Map<string, FakeWatch>
  let watchStarts: number
  let published: BranchMap[]
  let w: WorktreeBranchWatcher

  /** Enough microtask turns for a released read to finish its run and start the pending one. */
  async function settle(): Promise<void> {
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve()
  }

  /** Release every read held so far, and let the run they belong to finish. */
  async function release(): Promise<void> {
    const releasing = held
    held = []
    for (const open of releasing) open()
    await settle()
  }

  beforeEach(() => {
    vi.useFakeTimers()
    list = ALL
    listReads = 0
    branches = new Map()
    readPaths = []
    held = []
    hold = false
    watches = new Map()
    watchStarts = 0
    published = []
    w = new WorktreeBranchWatcher(
      () => {
        listReads += 1
        return Promise.resolve(list)
      },
      HOME,
      {
        readBranch: (worktreePath) => {
          readPaths.push(worktreePath)
          const answer = (): BranchRead => {
            const branch = branches.get(worktreePath)
            return branch === undefined ? { type: 'absent' } : { type: 'found', branch }
          }
          if (!hold) return Promise.resolve(answer())
          return new Promise((resolve) => held.push(() => resolve(answer())))
        },
        startWatch: (gitDir) => {
          const watch = new FakeWatch()
          watchStarts += 1
          watches.set(gitDir, watch)
          return watch
        },
      },
    )
    w.onChange((map) => published.push(map))
  })

  afterEach(() => {
    w.dispose()
    vi.useRealTimers()
  })

  async function warm(): Promise<void> {
    branches.set(path(a1), 'feature-a1')
    branches.set(path(a2), 'feature-a2')
    branches.set(path(b1), 'feature-b1')
    branches.set(path(c1), 'feature-c1')
    await w.refresh()
    readPaths = []
    listReads = 0
    published = []
  }

  it("a .git change reads only that repo's worktrees, and leaves other repos' watchers running", async () => {
    await warm()

    watches.get(join('/Users/me/A', '.git'))!.emit('change', 'change', 'HEAD')
    await vi.advanceTimersByTimeAsync(200)
    await settle()

    expect([...readPaths].sort()).toEqual([path(a1), path(a2)])
    expect(watches.get(join('/Users/me/B', '.git'))!.closed).toBe(false)
    expect(watches.get(join('/Users/me/C', '.git'))!.closed).toBe(false)

    readPaths = []
    watches.get(join('/Users/me/B', '.git'))!.emit('change', 'change', 'refs/heads/main')
    await vi.advanceTimersByTimeAsync(200)
    await settle()

    expect(readPaths).toEqual([path(b1)])
  })

  it("keeps other repos' branches through a scoped refresh", async () => {
    await warm()
    branches.set(path(a1), 'renamed-a1')
    branches.set(path(b1), 'unread-b1')

    await w.refresh(new Set(['A']))

    expect(w.branches).toEqual({ a1: 'renamed-a1', a2: 'feature-a2', b1: 'feature-b1', c1: 'feature-c1' })
  })

  it('drops a worktree that is no longer live, even when its repo is out of scope', async () => {
    await warm()
    list = [repoA, a1, a2, repoB, { ...b1, archivedAt: 1000 }, repoC, c1]

    await w.refresh(new Set(['A']))

    expect(w.branches).toEqual({ a1: 'feature-a1', a2: 'feature-a2', c1: 'feature-c1' })
  })

  it('coalesces every request made during a run into one more run, over the union of their scopes', async () => {
    await warm()
    hold = true

    const first = w.refresh(new Set(['C']))
    await settle()
    expect(held).toHaveLength(1)

    const joined = [w.refresh(new Set(['A'])), w.refresh(new Set(['B'])), w.refresh(new Set(['A']))]
    const settled = [false, false, false]
    joined.forEach((promise, index) => void promise.then(() => (settled[index] = true)))
    await release()

    expect(listReads).toBe(2)
    expect(held).toHaveLength(3)
    expect(settled).toEqual([false, false, false])
    await release()
    await Promise.all([first, ...joined])

    expect(listReads).toBe(2)
    expect(readPaths.slice(1).sort()).toEqual([path(a1), path(a2), path(b1)])
  })

  it("lets a request for every repo absorb a scoped one in the pending run", async () => {
    await warm()
    hold = true

    const first = w.refresh(new Set(['C']))
    await settle()
    const joined = [w.refresh(new Set(['A'])), w.refresh()]
    await release()
    await release()
    await Promise.all([first, ...joined])

    expect(listReads).toBe(2)
    expect(readPaths.slice(1).sort()).toEqual([path(a1), path(a2), path(b1), path(c1)].sort())
  })

  it('resolves a request made mid-run only when the run after it has finished', async () => {
    await warm()
    hold = true
    const order: string[] = []

    const first = w.refresh().then(() => order.push('first'))
    await settle()
    const second = w.refresh().then(() => order.push('second'))

    await release()
    expect(order).toEqual(['first'])
    expect(held).toHaveLength(4)

    await release()
    await Promise.all([first, second])
    expect(order).toEqual(['first', 'second'])
  })

  it('reads the workspace list when the pending run starts, not when it was requested', async () => {
    await warm()
    hold = true
    const a3 = workspace({ id: 'a3', path: '~/A-worktrees/a3', parentID: 'A' })
    branches.set(path(a3), 'feature-a3')

    const first = w.refresh(new Set(['C']))
    await settle()
    const second = w.refresh(new Set(['A']))
    list = [...ALL, a3]
    await release()
    await release()
    await Promise.all([first, second])

    expect(readPaths.slice(1).sort()).toEqual([path(a1), path(a2), path(a3)])
    expect(w.branches).toMatchObject({ a3: 'feature-a3' })
  })

  it('resolves its callers, publishes nothing and keeps the queue going when the list read fails', async () => {
    await warm()
    hold = true
    branches.set(path(a1), 'renamed-a1')

    const first = w.refresh(new Set(['C']))
    await settle()
    const joined = w.refresh()
    list = null
    await release()
    await Promise.all([first, joined])

    expect(listReads).toBe(2)
    expect(published).toEqual([])

    hold = false
    list = ALL
    await w.refresh()
    expect(listReads).toBe(3)
    expect(published).toEqual([{ a1: 'renamed-a1', a2: 'feature-a2', b1: 'feature-b1', c1: 'feature-c1' }])
  })

  it('keeps the queue going after a run that throws', async () => {
    const throwing = new WorktreeBranchWatcher(
      () => {
        listReads += 1
        return listReads === 1 ? Promise.reject(new Error('boom')) : Promise.resolve(list)
      },
      HOME,
      { readBranch: () => Promise.resolve({ type: 'found', branch: 'x' }), startWatch: () => new FakeWatch() },
    )

    const failing = throwing.refresh()
    const joined = throwing.refresh()
    await expect(failing).rejects.toThrow('boom')
    await joined

    expect(listReads).toBe(2)
    expect(throwing.branches).toEqual({ a1: 'x', a2: 'x', b1: 'x', c1: 'x' })
    throwing.dispose()
  })

  it('rejects every caller that joined a pending run that throws', async () => {
    let reads = 0
    const throwing = new WorktreeBranchWatcher(
      () => {
        reads += 1
        return reads === 2 ? Promise.reject(new Error('boom')) : Promise.resolve(list)
      },
      HOME,
      { readBranch: () => Promise.resolve({ type: 'found', branch: 'x' }), startWatch: () => new FakeWatch() },
    )

    const first = throwing.refresh()
    const joined = [throwing.refresh(new Set(['A'])), throwing.refresh(new Set(['B']))]
    await first
    for (const promise of joined) await expect(promise).rejects.toThrow('boom')
    throwing.dispose()
  })

  it('publishes nothing and restarts no watcher once disposed mid-run, and still resolves the joined caller', async () => {
    await warm()
    hold = true
    branches.set(path(a1), 'renamed-a1')

    const first = w.refresh()
    await settle()
    const joined = w.refresh()
    const startsBefore = watchStarts
    w.dispose()
    await release()
    await Promise.all([first, joined])

    expect(published).toEqual([])
    expect(w.branches).toEqual({ a1: 'feature-a1', a2: 'feature-a2', b1: 'feature-b1', c1: 'feature-c1' })
    expect(listReads).toBe(2)
    expect(watchStarts).toBe(startsBefore)
  })

  it('reads nothing for a request made after dispose', async () => {
    await warm()
    w.dispose()

    await w.refresh()

    expect(listReads).toBe(0)
  })

  it('skips publishing a scoped refresh that changes nothing', async () => {
    await warm()

    await w.refresh(new Set(['A']))

    expect(readPaths).toHaveLength(2)
    expect(published).toEqual([])
  })
})

describe('WorktreeBranchWatcher .git change wiring', () => {
  let started: FakeWatch[]
  let readBranch: ReturnType<typeof vi.fn<WorktreeBranchWatcherDeps['readBranch']>>
  let watcher: WorktreeBranchWatcher
  const repo = workspace({ id: 'repo', path: '~/repo' })
  const live = workspace({ id: 'w1', path: '~/repo-worktrees/w1', parentID: 'repo' })

  beforeEach(() => {
    vi.useFakeTimers()
    started = []
    readBranch = vi.fn<WorktreeBranchWatcherDeps['readBranch']>(() => Promise.resolve({ type: 'absent' }))
    watcher = new WorktreeBranchWatcher(() => Promise.resolve([repo, live]), HOME, {
      readBranch,
      startWatch: () => {
        const fake = new FakeWatch()
        started.push(fake)
        return fake
      },
      listWorktreeNames: () => Promise.resolve(['w1']),
      readWorktreePath: (_gitDir, name) => Promise.resolve(`/Users/me/repo-worktrees/${name}`),
    })
  })

  afterEach(() => {
    watcher.dispose()
    vi.useRealTimers()
  })

  async function warm(): Promise<void> {
    await watcher.refresh()
    readBranch.mockClear()
  }

  it('refreshes, after the debounce, for a branch-relevant path', async () => {
    await warm()
    started[0]!.emit('change', 'change', 'refs/heads/main')
    await vi.advanceTimersByTimeAsync(199)
    expect(readBranch).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)

    expect(readBranch).toHaveBeenCalledTimes(1)
  })

  it('does not refresh for ordinary git churn', async () => {
    await warm()
    started[0]!.emit('change', 'change', 'objects/4b/825dc642cb6eb9a060e54bf8d69288fbee4904')
    await vi.advanceTimersByTimeAsync(200)

    expect(readBranch).not.toHaveBeenCalled()
  })

  it('treats an unknown (null) filename as relevant, rather than dropping it silently', async () => {
    await warm()
    started[0]!.emit('change', 'rename', null)
    await vi.advanceTimersByTimeAsync(200)

    expect(readBranch).toHaveBeenCalledTimes(1)
  })

  it('coalesces a burst into one refresh', async () => {
    await warm()
    started[0]!.emit('change', 'change', 'HEAD')
    started[0]!.emit('change', 'change', 'HEAD')
    started[0]!.emit('change', 'change', 'refs/heads/main')
    await vi.advanceTimersByTimeAsync(200)

    expect(readBranch).toHaveBeenCalledTimes(1)
  })

  // A commit in a linked worktree moves a branch without renaming one, so the branch map does not
  // change — the changed-files panes still have to hear about it.
  it('tells repo-change listeners the parent id once per debounced burst, even when no branch name moved', async () => {
    await warm()
    const seen: string[] = []
    watcher.onRepoChange((id) => seen.push(id))
    started[0]!.emit('change', 'change', 'worktrees/w1/logs/HEAD')
    started[0]!.emit('change', 'change', 'refs/heads/feature')
    await vi.advanceTimersByTimeAsync(200)

    expect(seen).toEqual(['repo'])
    // Positive control for the churn case below.
    started[0]!.emit('change', 'change', 'objects/4b/825dc642cb6eb9a060e54bf8d69288fbee4904')
    await vi.advanceTimersByTimeAsync(200)
    expect(seen).toEqual(['repo'])
  })

  it.each(['refs/remotes/origin/main', 'refs/tags/v1', 'config'])('tells repo-change listeners about %s, without re-reading any branch', async (path) => {
    await warm()
    const seen: string[] = []
    watcher.onRepoChange((id) => seen.push(id))
    started[0]!.emit('change', 'change', path)
    await vi.advanceTimersByTimeAsync(200)

    expect(seen).toEqual(['repo'])
    expect(readBranch).not.toHaveBeenCalled()
  })

  it('treats an unknown (null) filename as both a branch change and a repo change', async () => {
    await warm()
    const seen: string[] = []
    watcher.onRepoChange((id) => seen.push(id))
    started[0]!.emit('change', 'rename', null)
    await vi.advanceTimersByTimeAsync(200)

    expect(seen).toEqual(['repo'])
    expect(readBranch).toHaveBeenCalledTimes(1)
  })

  it('tells new-worktree listeners the parent id and path of a worktree made after the watch started, once', async () => {
    await warm()
    const seen: [string, string][] = []
    watcher.onNewWorktree((id, path) => seen.push([id, path]))
    started[0]!.emit('change', 'change', 'worktrees/handed/HEAD')
    started[0]!.emit('change', 'change', 'worktrees/handed/HEAD')
    await vi.advanceTimersByTimeAsync(0)

    expect(seen).toEqual([['repo', '/Users/me/repo-worktrees/handed']])
  })

  it('does not treat a worktree that existed when the watch started as new', async () => {
    await warm()
    const seen: string[] = []
    watcher.onNewWorktree((_id, path) => seen.push(path))
    started[0]!.emit('change', 'change', 'worktrees/w1/HEAD')
    await vi.advanceTimersByTimeAsync(0)
    expect(seen).toEqual([])

    // Positive control: a name not in the snapshot does fire.
    started[0]!.emit('change', 'change', 'worktrees/other/HEAD')
    await vi.advanceTimersByTimeAsync(0)
    expect(seen).toEqual(['/Users/me/repo-worktrees/other'])
  })

  it('closes the repo watch once it errors, rather than leaving a dead one behind', async () => {
    await warm()
    started[0]!.emit('error', new Error('EMFILE'))

    expect(started[0]!.closed).toBe(true)
  })
})

describe('WorktreeBranchWatcher on a repo with no worktree row', () => {
  it('reports a new worktree, but neither re-reads branches nor tells repo-change listeners', async () => {
    vi.useFakeTimers()
    const started: FakeWatch[] = []
    const readBranch = vi.fn<WorktreeBranchWatcherDeps['readBranch']>(() => Promise.resolve({ type: 'absent' }))
    const watcher = new WorktreeBranchWatcher(() => Promise.resolve([workspace({ id: 'repo', path: '~/repo' })]), HOME, {
      readBranch,
      startWatch: () => {
        const fake = new FakeWatch()
        started.push(fake)
        return fake
      },
      listWorktreeNames: () => Promise.resolve([]),
      readWorktreePath: (_gitDir, name) => Promise.resolve(`/Users/me/repo-worktrees/${name}`),
    })
    await watcher.refresh()
    const repoChanges: string[] = []
    const created: string[] = []
    watcher.onRepoChange((id) => repoChanges.push(id))
    watcher.onNewWorktree((_id, path) => created.push(path))

    started[0]!.emit('change', 'change', 'refs/heads/main')
    started[0]!.emit('change', 'change', 'worktrees/first/HEAD')
    await vi.advanceTimersByTimeAsync(200)

    expect(created).toEqual(['/Users/me/repo-worktrees/first'])
    expect(repoChanges).toEqual([])
    expect(readBranch).not.toHaveBeenCalled()
    watcher.dispose()
    vi.useRealTimers()
  })
})

describe('WorktreeBranchWatcher snapshot and repo set', () => {
  function build(list: readonly Workspace[], names: readonly string[] | null) {
    const started: { gitDir: string; watch: FakeWatch }[] = []
    const watcher = new WorktreeBranchWatcher(() => Promise.resolve(list), HOME, {
      readBranch: () => Promise.resolve({ type: 'absent' }),
      startWatch: (gitDir) => {
        const watch = new FakeWatch()
        started.push({ gitDir, watch })
        return watch
      },
      listWorktreeNames: () => Promise.resolve(names),
      readWorktreePath: (_gitDir, name) => Promise.resolve(`/Users/me/wt/${name}`),
    })
    return { watcher, started }
  }

  it('reports nothing new when the snapshot could not be read', async () => {
    const { watcher, started } = build([workspace({ id: 'repo', path: '~/repo' })], null)
    await watcher.refresh()
    const created: string[] = []
    watcher.onNewWorktree((_id, path) => created.push(path))
    started[0]!.watch.emit('change', 'change', 'worktrees/x/HEAD')
    await new Promise((settle) => setTimeout(settle, 0))
    expect(created).toEqual([])
    watcher.dispose()
  })

  it('does not watch a remote workspace with no worktree rows, but does watch a local one', async () => {
    const { watcher, started } = build(
      [workspace({ id: 'vm', path: '~/vm', remoteCommand: 'orb -m dev' }), workspace({ id: 'local', path: '~/local' })],
      [],
    )
    await watcher.refresh()
    expect(started.map((entry) => entry.gitDir)).toEqual([join('/Users/me/local', '.git')])
    watcher.dispose()
  })
})
