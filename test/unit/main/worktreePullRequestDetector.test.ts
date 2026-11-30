import { EventEmitter } from 'node:events'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Spawn } from '../../../src/main/externalApps.ts'
import { WorktreeBranchWatcher } from '../../../src/main/worktreeBranchWatcher.ts'
import {
  readWorktreePullRequest,
  wirePullRequestDetector,
  WorktreePullRequestDetector,
  type PullRequestQuery,
} from '../../../src/main/worktreePullRequestDetector.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'
import type { BranchMap, BranchRead } from '../../../src/shared/worktreeBranches.ts'
import {
  classifyWorktreePullRequests,
  type PullRequestMap,
  type PullRequestRead,
  type WorktreePullRequest,
} from '../../../src/shared/worktreePullRequest.ts'
import { until } from '../helpers/wait.ts'

const HOME = '/Users/me'
const WINDOW = 60_000

function workspace(overrides: Partial<Workspace> & { id: string }): Workspace {
  return {
    name: overrides.id, path: `~/${overrides.id}`, parentID: null, group: null, archivedAt: null, plainWorktree: false,
    claudeCommand: null, remoteCommand: null, ghCommand: null, browserURL: null, workStatus: null, parked: false, autoPullOnActivate: null, issuesEnabled: null, issueSource: null, fizzyBoardID: null, pullRequestsEnabled: null, pullRequestsFilter: null, commands: null, ...overrides,
  }
}

const repo = workspace({ id: 'repo' })
const w1 = workspace({ id: 'w1', parentID: 'repo' })
const w2 = workspace({ id: 'w2', parentID: 'repo' })

function pr(number: number, title = `PR ${number}`): WorktreePullRequest {
  return { number, title, url: `https://github.com/o/r/pull/${number}`, headRefName: 'b', state: 'OPEN', isDraft: false, author: null }
}

const found = (pullRequest: WorktreePullRequest): PullRequestRead => ({ type: 'found', pullRequest })
const absent: PullRequestRead = { type: 'absent' }
const failed: PullRequestRead = { type: 'failed' }

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve()
}

/** A detector whose reads wait until the test answers them, on a clock the test moves. */
function harness() {
  const pending: Array<{ query: PullRequestQuery; resolve: (read: PullRequestRead) => void }> = []
  const published: PullRequestMap[] = []
  const clock = { now: 0 }
  const detector = new WorktreePullRequestDetector(
    HOME,
    (query) => new Promise((resolve) => pending.push({ query, resolve })),
    () => clock.now,
    WINDOW,
  )
  detector.onChange((map) => published.push(map))

  /** Answers every pending read for `id` (the oldest first when there are several). */
  function answer(id: string, read: PullRequestRead): void {
    const index = pending.findIndex((entry) => entry.query.id === id)
    if (index === -1) throw new Error(`no pending read for ${id}`)
    pending.splice(index, 1)[0]!.resolve(read)
  }
  const queried = (): string[] => pending.map((entry) => entry.query.id).sort()

  /** Runs a refresh to completion, answering each read from `reads`. */
  async function refreshAnswering(workspaces: readonly Workspace[], branches: BranchMap, reads: Record<string, PullRequestRead>): Promise<string[]> {
    const done = detector.refresh(workspaces, branches)
    await flush()
    const ids = queried()
    for (const id of ids) answer(id, reads[id] ?? failed)
    await done
    return ids
  }

  return { detector, pending, published, clock, answer, queried, refreshAnswering }
}

describe('WorktreePullRequestDetector.refresh — the tri-state', () => {
  it('found sets the PR and stamps it fresh', async () => {
    const h = harness()
    await h.refreshAnswering([repo, w1], { w1: 'b' }, { w1: found(pr(1)) })
    expect(h.detector.pullRequests).toEqual({ w1: pr(1) })

    h.clock.now = WINDOW - 1
    expect(await h.refreshAnswering([repo, w1], { w1: 'b' }, {})).toEqual([])
  })

  it('absent clears the PR and stamps it fresh', async () => {
    const h = harness()
    await h.refreshAnswering([w1], { w1: 'b' }, { w1: found(pr(1)) })
    h.clock.now = WINDOW
    await h.refreshAnswering([w1], { w1: 'b' }, { w1: absent })
    expect(h.detector.pullRequests).toEqual({})

    h.clock.now = WINDOW + 1
    expect(await h.refreshAnswering([w1], { w1: 'b' }, {})).toEqual([])
  })

  it('failed keeps the old PR and does not stamp, so the very next refresh reads it again', async () => {
    const h = harness()
    await h.refreshAnswering([w1], { w1: 'b' }, { w1: found(pr(1)) })
    h.clock.now = WINDOW
    await h.refreshAnswering([w1], { w1: 'b' }, { w1: failed })
    expect(h.detector.pullRequests).toEqual({ w1: pr(1) })

    h.clock.now = WINDOW + 1
    expect(await h.refreshAnswering([w1], { w1: 'b' }, {})).toEqual(['w1'])
  })
})

describe('WorktreePullRequestDetector.refresh — the all-fail floor', () => {
  it('keeps the PR when every element of a non-empty array fails to decode, and clears it on []', async () => {
    let stdout = JSON.stringify([{ number: 1, title: 't', url: 'u', headRefName: 'b', state: 'OPEN', isDraft: false, author: null }])
    const clock = { now: 0 }
    const detector = new WorktreePullRequestDetector(
      HOME,
      async () => classifyWorktreePullRequests({ status: 0, stdout, stderr: '', timedOut: false }),
      () => clock.now,
      WINDOW,
    )
    await detector.refresh([w1], { w1: 'b' })
    expect(detector.pullRequests.w1?.number).toBe(1)

    stdout = JSON.stringify([{ number: 1, state: 'SOMETHING_NEW' }, { id: 'x' }])
    clock.now = WINDOW
    await detector.refresh([w1], { w1: 'b' })
    expect(detector.pullRequests.w1?.number).toBe(1)

    stdout = '[]'
    clock.now = WINDOW + 1
    await detector.refresh([w1], { w1: 'b' })
    expect(detector.pullRequests).toEqual({})
  })
})

describe('WorktreePullRequestDetector.refresh — freshness', () => {
  it('does not read within the window, reads at exactly the threshold, and reads a changed branch inside the window', async () => {
    const h = harness()
    await h.refreshAnswering([w1], { w1: 'b' }, { w1: found(pr(1)) })

    h.clock.now = WINDOW - 1
    expect(await h.refreshAnswering([w1], { w1: 'b' }, {})).toEqual([])

    h.clock.now = WINDOW
    expect(await h.refreshAnswering([w1], { w1: 'b' }, { w1: found(pr(1)) })).toEqual(['w1'])

    h.clock.now = WINDOW + 1
    const done = h.detector.refresh([w1], { w1: 'renamed' })
    await flush()
    expect(h.pending.map((entry) => entry.query.branch)).toEqual(['renamed'])
    h.answer('w1', found(pr(2)))
    await done
    expect(h.detector.pullRequests).toEqual({ w1: pr(2) })
  })
})

describe('WorktreePullRequestDetector.refresh — scope', () => {
  it('does not query a worktree with no branch this tick, and it keeps its PR', async () => {
    const h = harness()
    await h.refreshAnswering([w1, w2], { w1: 'b', w2: 'c' }, { w1: found(pr(1)), w2: found(pr(2)) })

    h.clock.now = WINDOW
    expect(await h.refreshAnswering([w1, w2], { w1: 'b' }, { w1: found(pr(1)) })).toEqual(['w1'])
    expect(h.detector.pullRequests).toEqual({ w1: pr(1), w2: pr(2) })
  })

  it('drops an archived worktree and does not query it', async () => {
    const h = harness()
    await h.refreshAnswering([w1, w2], { w1: 'b', w2: 'c' }, { w1: found(pr(1)), w2: found(pr(2)) })

    h.clock.now = WINDOW
    const archived = { ...w2, archivedAt: 1 }
    const ids = await h.refreshAnswering([w1, archived], { w1: 'b', w2: 'c' }, { w1: found(pr(1)) })
    expect(ids).toEqual(['w1'])
    expect(h.detector.pullRequests).toEqual({ w1: pr(1) })
  })

  it('never queries a plain worktree or a top-level workspace, even with a branch', async () => {
    const h = harness()
    const plain = workspace({ id: 'plain', parentID: 'repo', plainWorktree: true })
    expect(await h.refreshAnswering([repo, plain, w1], { repo: 'main', plain: 'main', w1: 'b' }, {})).toEqual(['w1'])
  })

  it('runs the read in the expanded path, with the workspace remote command', async () => {
    const h = harness()
    const remote = workspace({ id: 'r', parentID: 'repo', path: '~/OrbStack/vm/srv/r', remoteCommand: 'orb -m vm' })
    void h.detector.refresh([remote], { r: 'b' })
    await flush()
    expect(h.pending[0]!.query).toEqual({ id: 'r', branch: 'b', path: '/Users/me/OrbStack/vm/srv/r', remoteCommand: 'orb -m vm', gh: 'gh' })
  })

  it("runs the read with the worktree's resolved gh command, on refresh and on recheck", async () => {
    const h = harness()
    const enterprise = workspace({ id: 'e', parentID: 'repo', ghCommand: '  ghe  ' })
    void h.detector.refresh([enterprise], { e: 'b' })
    await flush()
    void h.detector.recheck(enterprise, 'b')
    await flush()
    expect(h.pending.map((entry) => entry.query.gh)).toEqual(['ghe', 'ghe'])
  })
})

describe('WorktreePullRequestDetector.refresh — stamps', () => {
  it('stamps with the time the refresh started, not the time its read landed', async () => {
    const h = harness()
    const done = h.detector.refresh([w1], { w1: 'b' })
    await flush()
    h.clock.now = 10
    h.answer('w1', found(pr(1)))
    await done

    h.clock.now = WINDOW
    expect(await h.refreshAnswering([w1], { w1: 'b' }, {})).toEqual(['w1'])
  })

  it('forgets the stamp of a worktree that left the live set, so it is read again when it returns', async () => {
    const h = harness()
    await h.refreshAnswering([w1], { w1: 'b' }, { w1: absent })
    h.clock.now = 1
    await h.refreshAnswering([{ ...w1, archivedAt: 1 }], { w1: 'b' }, {})
    h.clock.now = 2
    expect(await h.refreshAnswering([w1], { w1: 'b' }, {})).toEqual(['w1'])
  })
})

describe('WorktreePullRequestDetector — the wholesale generation guard', () => {
  it('drops an older refresh entirely when a newer one lands first, including worktrees the newer one did not cover', async () => {
    const h = harness()
    const a = h.detector.refresh([w1, w2], { w1: 'b', w2: 'c' })
    await flush()
    const b = h.detector.refresh([w1, w2], { w1: 'b' })
    await flush()
    expect(h.pending.map((entry) => entry.query.id)).toEqual(['w1', 'w2', 'w1'])

    h.pending.splice(2, 1)[0]!.resolve(found(pr(10, 'from B')))
    await b
    expect(h.detector.pullRequests).toEqual({ w1: pr(10, 'from B') })

    h.answer('w1', found(pr(1, 'from A')))
    h.answer('w2', found(pr(2, 'from A')))
    await a
    expect(h.detector.pullRequests).toEqual({ w1: pr(10, 'from B') })
  })

  it('a superseded refresh stamps nothing, so its worktrees are read again', async () => {
    const h = harness()
    const a = h.detector.refresh([w1, w2], { w1: 'b', w2: 'c' })
    await flush()
    const b = h.detector.refresh([w1], { w1: 'b' })
    await flush()
    h.pending.splice(2, 1)[0]!.resolve(found(pr(10)))
    await b
    h.answer('w1', found(pr(1)))
    h.answer('w2', found(pr(2)))
    await a

    h.clock.now = 1
    expect(await h.refreshAnswering([w1, w2], { w1: 'b', w2: 'c' }, {})).toEqual(['w2'])
  })

  it('a recheck during a refresh supersedes it', async () => {
    const h = harness()
    const refresh = h.detector.refresh([w1, w2], { w1: 'b', w2: 'c' })
    await flush()
    const recheck = h.detector.recheck(w1, 'b')
    await flush()
    h.pending.splice(2, 1)[0]!.resolve(found(pr(5, 'manual')))
    await recheck

    h.answer('w1', found(pr(1)))
    h.answer('w2', found(pr(2)))
    await refresh
    expect(h.detector.pullRequests).toEqual({ w1: pr(5, 'manual') })
  })
})

describe('WorktreePullRequestDetector.recheck', () => {
  it('a recheck superseded by a newer refresh is dropped when it lands', async () => {
    const h = harness()
    await h.refreshAnswering([w1], { w1: 'b' }, { w1: found(pr(1)) })
    h.clock.now = WINDOW
    const recheck = h.detector.recheck(w1, 'b')
    await flush()
    const refresh = h.detector.refresh([w1], { w1: 'b' })
    await flush()
    h.pending.splice(1, 1)[0]!.resolve(found(pr(2)))
    await refresh
    h.answer('w1', found(pr(5, 'late manual')))
    await recheck
    expect(h.detector.pullRequests).toEqual({ w1: pr(2) })
  })

  it('a failed recheck changes nothing and stamps nothing', async () => {
    const h = harness()
    await h.refreshAnswering([w1], { w1: 'b' }, { w1: found(pr(1)) })
    const before = h.published.length

    h.clock.now = WINDOW
    const recheck = h.detector.recheck(w1, 'b')
    await flush()
    h.answer('w1', failed)
    await recheck
    expect(h.detector.pullRequests).toEqual({ w1: pr(1) })
    expect(h.published.length).toBe(before)

    h.clock.now = WINDOW + 1
    expect(await h.refreshAnswering([w1], { w1: 'b' }, {})).toEqual(['w1'])
  })

  it('a definitive recheck applies and stamps', async () => {
    const h = harness()
    h.clock.now = 5
    const recheck = h.detector.recheck(w1, 'b')
    await flush()
    h.answer('w1', found(pr(3)))
    await recheck
    expect(h.detector.pullRequests).toEqual({ w1: pr(3) })

    h.clock.now = 5 + WINDOW - 1
    expect(await h.refreshAnswering([w1], { w1: 'b' }, {})).toEqual([])
  })

  it('an absent recheck clears the PR', async () => {
    const h = harness()
    await h.refreshAnswering([w1], { w1: 'b' }, { w1: found(pr(1)) })
    const recheck = h.detector.recheck(w1, 'b')
    await flush()
    h.answer('w1', absent)
    await recheck
    expect(h.detector.pullRequests).toEqual({})
  })
})

describe('WorktreePullRequestDetector.prune', () => {
  it('dropping an entry supersedes an in-flight refresh, so its result does not resurrect the pruned PR', async () => {
    const h = harness()
    await h.refreshAnswering([w1, w2], { w1: 'b', w2: 'c' }, { w1: found(pr(1)), w2: found(pr(2)) })

    h.clock.now = WINDOW
    const refresh = h.detector.refresh([w1, w2], { w1: 'b', w2: 'c' })
    await flush()
    h.detector.prune(new Set(['w1']))
    expect(h.detector.pullRequests).toEqual({ w1: pr(1) })

    h.answer('w1', found(pr(11)))
    h.answer('w2', found(pr(2)))
    await refresh
    expect(h.detector.pullRequests).toEqual({ w1: pr(1) })
  })

  it('a prune that drops nothing does not supersede an in-flight refresh', async () => {
    const h = harness()
    await h.refreshAnswering([w1, w2], { w1: 'b', w2: 'c' }, { w1: found(pr(1)) })

    h.clock.now = WINDOW
    const refresh = h.detector.refresh([w1, w2], { w1: 'b', w2: 'c' })
    await flush()
    h.detector.prune(new Set(['w1']))

    h.answer('w1', found(pr(11)))
    h.answer('w2', found(pr(2)))
    await refresh
    expect(h.detector.pullRequests).toEqual({ w1: pr(11), w2: pr(2) })
  })

  it('drops the pruned worktree stamp, so it is read again when it comes back', async () => {
    const h = harness()
    await h.refreshAnswering([w1], { w1: 'b' }, { w1: absent })
    h.detector.prune(new Set())
    h.clock.now = 1
    expect(await h.refreshAnswering([w1], { w1: 'b' }, {})).toEqual(['w1'])
  })
})

describe('WorktreePullRequestDetector — publishing', () => {
  it('a refresh that changes nothing publishes nothing', async () => {
    const h = harness()
    await h.refreshAnswering([w1], { w1: 'b' }, { w1: found(pr(1)) })
    expect(h.published).toHaveLength(1)

    h.clock.now = WINDOW
    await h.refreshAnswering([w1], { w1: 'b' }, { w1: found(pr(1)) })
    h.clock.now = 2 * WINDOW
    await h.refreshAnswering([w1], { w1: 'b' }, { w1: failed })
    h.detector.prune(new Set(['w1']))
    expect(h.published).toHaveLength(1)
  })

  it('publishes a changed PR under the same id', async () => {
    const h = harness()
    await h.refreshAnswering([w1], { w1: 'b' }, { w1: found(pr(1)) })
    h.clock.now = WINDOW
    await h.refreshAnswering([w1], { w1: 'b' }, { w1: found({ ...pr(1), state: 'MERGED' }) })
    expect(h.published).toHaveLength(2)
    expect(h.detector.pullRequests.w1?.state).toBe('MERGED')
  })
})

describe('WorktreePullRequestDetector — never rejects', () => {
  it('reads a throwing or rejecting read function as failed', async () => {
    const clock = { now: 0 }
    let mode: 'found' | 'throw' | 'reject' = 'found'
    const detector = new WorktreePullRequestDetector(
      HOME,
      (() => {
        if (mode === 'throw') throw new Error('boom')
        if (mode === 'reject') return Promise.reject(new Error('boom'))
        return Promise.resolve(found(pr(1)))
      }) as (query: PullRequestQuery) => Promise<PullRequestRead>,
      () => clock.now,
      WINDOW,
    )
    await detector.refresh([w1], { w1: 'b' })

    mode = 'throw'
    clock.now = WINDOW
    await expect(detector.refresh([w1], { w1: 'b' })).resolves.toBeUndefined()
    await expect(detector.recheck(w1, 'b')).resolves.toBeUndefined()
    mode = 'reject'
    await expect(detector.refresh([w1], { w1: 'b' })).resolves.toBeUndefined()
    expect(detector.pullRequests).toEqual({ w1: pr(1) })
  })
})

describe('readWorktreePullRequest', () => {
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

  it('runs the list command in the worktree path and classifies what comes back', async () => {
    const { spawn, calls, children } = fakeSpawn()
    const result = readWorktreePullRequest({ id: 'w1', branch: 'feature/x', path: CWD, remoteCommand: null, gh: 'ghe' }, { spawn })
    await until(() => children.length === 1)

    expect(calls[0]!.args[3]).toBe("ghe pr list --state all --head 'feature/x' --json number,title,url,headRefName,state,isDraft,author --limit 100")
    expect(calls[0]!.cwd).toBe(CWD)
    children[0]!.stdout.emit('data', Buffer.from('[]'))
    children[0]!.emit('close', 0)
    expect(await result).toEqual({ type: 'absent' })
  })

  it('prefixes the line for a remote worktree', async () => {
    const { spawn, calls, children } = fakeSpawn()
    const result = readWorktreePullRequest({ id: 'w1', branch: 'b', path: CWD, remoteCommand: 'orb -m vm', gh: 'gh' }, { spawn })
    await until(() => children.length === 1)
    expect(calls[0]!.args[3]!.startsWith('orb -m vm gh pr list ')).toBe(true)
    children[0]!.emit('close', 1)
    expect(await result).toEqual({ type: 'failed' })
  })
})

describe('wirePullRequestDetector', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  class FakeWatch extends EventEmitter {
    close(): void {}
  }

  interface WiredOptions {
    /** The list the wiring reads at each trigger. Defaults to the list the branch watcher reads. */
    readonly readForWiring?: () => Promise<readonly Workspace[] | null>
    /** The detector's answer per branch. Defaults to absent for every branch. */
    readonly answers?: Record<string, PullRequestRead>
  }

  function wired(initialList: readonly Workspace[], options: WiredOptions = {}) {
    let list = initialList
    const branchReads = new Map<string, BranchRead>()
    const watches: FakeWatch[] = []
    const branchWatcher = new WorktreeBranchWatcher(() => Promise.resolve(list), HOME, {
      readBranch: (path) => Promise.resolve(branchReads.get(path) ?? { type: 'absent' }),
      startWatch: () => {
        const watch = new FakeWatch()
        watches.push(watch)
        return watch
      },
    })
    const queriedBranches: string[] = []
    const detector = new WorktreePullRequestDetector(
      HOME,
      (query) => {
        queriedBranches.push(query.branch)
        return Promise.resolve(options.answers?.[query.branch] ?? absent)
      },
      () => 0,
      WINDOW,
    )
    const calls: string[] = []
    const refresh = detector.refresh.bind(detector)
    detector.refresh = (workspaces, branches) => {
      calls.push(`refresh ${JSON.stringify(branches)}`)
      return refresh(workspaces, branches)
    }
    const prune = detector.prune.bind(detector)
    detector.prune = (keeping) => {
      calls.push(`prune ${[...keeping].sort().join(',')}`)
      prune(keeping)
    }
    const configListeners: Array<() => void> = []
    const sent: Array<{ channel: string; args: unknown[] }> = []
    const handlers = new Map<string, () => unknown>()
    const triggers = wirePullRequestDetector({
      detector,
      branchWatcher,
      readWorkspaces: options.readForWiring ?? (() => Promise.resolve(list)),
      onConfigChanged: (listener) => configListeners.push(listener),
      broadcast: (channel, ...args) => sent.push({ channel, args }),
      handle: (channel, handler) => handlers.set(channel, handler),
    })
    return {
      branchWatcher, branchReads, watches, detector, calls, sent, handlers, triggers, queriedBranches,
      setList: (next: readonly Workspace[]) => { list = next },
      configChanged: () => configListeners.forEach((listener) => listener()),
    }
  }

  it('refreshes when the branch map changes', async () => {
    const t = wired([repo, w1])
    t.branchReads.set('/Users/me/w1', { type: 'found', branch: 'b' })
    await t.branchWatcher.refresh()
    await until(() => t.calls.length > 0)
    expect(t.calls).toEqual(['refresh {"w1":"b"}'])
  })

  it('does not refresh from a .git change that leaves the branch map unchanged, and does from one that changes it', async () => {
    const t = wired([repo, w1])
    t.branchReads.set('/Users/me/w1', { type: 'found', branch: 'b' })
    await t.branchWatcher.refresh()
    await until(() => t.calls.length > 0)
    t.calls.length = 0

    vi.useFakeTimers()
    t.watches[0]!.emit('change', 'rename', 'refs/heads/b')
    await vi.advanceTimersByTimeAsync(400)
    await t.branchWatcher.refresh(new Set(['repo']))
    expect(t.calls).toEqual([])

    t.branchReads.set('/Users/me/w1', { type: 'found', branch: 'c' })
    t.watches[0]!.emit('change', 'rename', 'HEAD')
    await vi.advanceTimersByTimeAsync(200)
    expect(t.calls).toEqual(['refresh {"w1":"c"}'])
  })

  it('prunes to the live worktrees on a config change, and does not refresh', async () => {
    const t = wired([repo, w1, w2])
    t.configChanged()
    await until(() => t.calls.length > 0)
    await flush()
    expect(t.calls).toEqual(['prune w1,w2'])
  })

  it('refreshes from the foreground trigger with the current branch map', async () => {
    const t = wired([repo, w1])
    t.branchReads.set('/Users/me/w1', { type: 'found', branch: 'b' })
    await t.branchWatcher.refresh()
    await until(() => t.calls.length > 0)
    t.calls.length = 0
    await t.triggers.refresh()
    expect(t.calls).toEqual(['refresh {"w1":"b"}'])
  })

  it('on a settings change, prunes the changed worktrees before refreshing, and does nothing for no change', async () => {
    const t = wired([repo, w1, w2])
    await t.triggers.settingsChanged([])
    expect(t.calls).toEqual([])
    await t.triggers.settingsChanged(['w2'])
    expect(t.calls).toEqual(['prune w1', 'refresh {}'])
  })

  it('publishes the map on change and answers the current map on request', async () => {
    const list = [repo, w1]
    let answer: PullRequestRead = found(pr(1))
    const t = wired(list)
    const detector = new WorktreePullRequestDetector(HOME, () => Promise.resolve(answer), () => 0, WINDOW)
    const sent: Array<{ channel: string; args: unknown[] }> = []
    const handlers = new Map<string, () => unknown>()
    const triggers = wirePullRequestDetector({
      detector,
      branchWatcher: t.branchWatcher,
      readWorkspaces: () => Promise.resolve(list),
      onConfigChanged: () => undefined,
      broadcast: (channel, ...args) => sent.push({ channel, args }),
      handle: (channel, handler) => handlers.set(channel, handler),
    })
    t.branchReads.set('/Users/me/w1', { type: 'found', branch: 'b' })
    await t.branchWatcher.refresh()
    await until(() => sent.length > 0)
    expect(sent).toEqual([{ channel: 'pullRequests:changed', args: [{ w1: pr(1) }] }])
    expect(handlers.get('workspaces:pullRequests')!()).toEqual({ w1: pr(1) })

    answer = found(pr(1))
    await triggers.refresh()
    expect(sent).toHaveLength(1)
  })

  describe('an unreadable workspace list', () => {
    /** Rejections nobody awaited, collected for the length of one test. */
    async function unhandledDuring(run: () => Promise<void>): Promise<unknown[]> {
      const reasons: unknown[] = []
      const record = (reason: unknown): void => void reasons.push(reason)
      process.on('unhandledRejection', record)
      try {
        await run()
        for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve))
      } finally {
        process.off('unhandledRejection', record)
      }
      return reasons
    }

    async function seeded(readable: { ok: boolean }) {
      const t = wired([repo, w1], {
        readForWiring: () => Promise.resolve(readable.ok ? [repo, w1] : null),
        answers: { b: found(pr(1)) },
      })
      t.branchReads.set('/Users/me/w1', { type: 'found', branch: 'b' })
      await t.branchWatcher.refresh()
      await until(() => Object.keys(t.detector.pullRequests).length > 0)
      t.calls.length = 0
      t.queriedBranches.length = 0
      readable.ok = false
      return t
    }

    it('a branch change refreshes nothing, reads nothing and keeps the map', async () => {
      const readable = { ok: true }
      const t = await seeded(readable)
      const unhandled = await unhandledDuring(async () => {
        t.branchReads.set('/Users/me/w1', { type: 'found', branch: 'c' })
        await t.branchWatcher.refresh()
      })
      expect(unhandled).toEqual([])
      expect(t.calls).toEqual([])
      expect(t.queriedBranches).toEqual([])
      expect(t.detector.pullRequests).toEqual({ w1: pr(1) })
    })

    it('a list read that rejects on a branch change leaves no unhandled rejection', async () => {
      const rejecting = { on: false }
      const t = wired([repo, w1], {
        readForWiring: () => (rejecting.on ? Promise.reject(new Error('list read failed')) : Promise.resolve([repo, w1])),
      })
      rejecting.on = true
      const unhandled = await unhandledDuring(async () => {
        t.branchReads.set('/Users/me/w1', { type: 'found', branch: 'b' })
        await t.branchWatcher.refresh()
      })
      expect(unhandled).toEqual([])
      expect(t.calls).toEqual([])
    })

    it('a config change prunes nothing and keeps the map', async () => {
      const readable = { ok: true }
      const t = await seeded(readable)
      const unhandled = await unhandledDuring(async () => t.configChanged())
      expect(unhandled).toEqual([])
      expect(t.calls).toEqual([])
      expect(t.queriedBranches).toEqual([])
      expect(t.detector.pullRequests).toEqual({ w1: pr(1) })
    })

    it('a settings change resolves, prunes nothing, reads nothing and keeps the map', async () => {
      const readable = { ok: true }
      const t = await seeded(readable)
      await expect(t.triggers.settingsChanged(['w1'])).resolves.toBeUndefined()
      expect(t.calls).toEqual([])
      expect(t.queriedBranches).toEqual([])
      expect(t.detector.pullRequests).toEqual({ w1: pr(1) })
    })

    it('the foreground refresh resolves, reads nothing and keeps the map', async () => {
      const readable = { ok: true }
      const t = await seeded(readable)
      await expect(t.triggers.refresh()).resolves.toBeUndefined()
      expect(t.calls).toEqual([])
      expect(t.queriedBranches).toEqual([])
      expect(t.detector.pullRequests).toEqual({ w1: pr(1) })
    })
  })

  it('refreshes with the branch map current when the list read lands, not the one the change carried', async () => {
    const listReads: Array<() => void> = []
    const t = wired([repo, w1], {
      readForWiring: () => new Promise((resolve) => listReads.push(() => resolve([repo, w1]))),
      answers: { b: found(pr(1)), c: found(pr(2)) },
    })
    t.branchReads.set('/Users/me/w1', { type: 'found', branch: 'b' })
    await t.branchWatcher.refresh()
    t.branchReads.set('/Users/me/w1', { type: 'found', branch: 'c' })
    await t.branchWatcher.refresh()
    expect(listReads).toHaveLength(2)

    listReads[1]!()
    await until(() => t.queriedBranches.length > 0)
    await flush()
    listReads[0]!()
    await flush()
    await flush()

    expect(t.queriedBranches).toEqual(['c'])
    expect(t.detector.pullRequests).toEqual({ w1: pr(2) })
  })
})
