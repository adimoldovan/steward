import { EventEmitter } from 'node:events'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import type { Spawn } from '../../../src/main/externalApps.ts'
import { WorktreeBranchWatcher } from '../../../src/main/worktreeBranchWatcher.ts'
import {
  CI_POLL_BASE_TICK_MS,
  CI_SETTLED_SWEEP_EVERY_TICKS,
  readCIPoll,
  readHostLogin,
  wireCIStatusDetector,
  WorktreeCIStatusDetector,
  type PollScheduler,
} from '../../../src/main/worktreeCIStatusDetector.ts'
import { wirePullRequestDetector, WorktreePullRequestDetector } from '../../../src/main/worktreePullRequestDetector.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'
import type { BranchRead } from '../../../src/shared/worktreeBranches.ts'
import { countChecks, loginHostKey, parseCIPoll, type CIPollItem, type CIPollMap, type LoginHost, type WorktreeCIPoll, type WorktreeCIStatus } from '../../../src/shared/worktreeCIStatus.ts'
import type { PullRequestMap, PullRequestRead, WorktreePullRequest, WorktreePullRequestState } from '../../../src/shared/worktreePullRequest.ts'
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

    expect(calls[0]!.args[3]).toBe('ghe pr view 42 --json number,title,url,headRefName,state,isDraft,author,statusCheckRollup,reviews,reviewRequests')
    expect(calls[0]!.cwd).toBe(CWD)
    const view = { number: 42, title: 't', url: 'u', headRefName: 'b', state: 'OPEN', author: null, statusCheckRollup: [], reviews: [] }
    children[0]!.stdout.emit('data', Buffer.from(JSON.stringify(view)))
    children[0]!.emit('close', 0)
    expect(await result).toEqual({
      pullRequest: { number: 42, title: 't', url: 'u', headRefName: 'b', state: 'OPEN', isDraft: false, author: null },
      ciStatus: null,
      reviews: [],
      reviewRequests: [],
      checkCounts: NO_CHECKS,
    })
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

describe('readHostLogin', () => {
  it('runs gh api user in the host path through its remote prefix', async () => {
    const { spawn, calls, children } = fakeSpawn()
    const result = readHostLogin({ key: 'k', gh: 'ghe', remoteCommand: 'orb -m vm', path: CWD }, { spawn })
    await until(() => children.length === 1)
    expect(calls[0]!.args[3]).toBe('orb -m vm ghe api user')
    expect(calls[0]!.cwd).toBe(CWD)
    children[0]!.stdout.emit('data', Buffer.from(JSON.stringify({ login: 'vm-me' })))
    children[0]!.emit('close', 0)
    expect(await result).toBe('vm-me')
  })

  it('runs bare for a local host', async () => {
    const { spawn, calls, children } = fakeSpawn()
    const result = readHostLogin({ key: 'k', gh: 'gh', remoteCommand: null, path: CWD }, { spawn })
    await until(() => children.length === 1)
    expect(calls[0]!.args[3]).toBe('gh api user')
    children[0]!.emit('close', 1)
    expect(await result).toBeNull()
  })
})

const HOME = '/Users/me'
const WINDOW = 60_000

function workspace(overrides: Partial<Workspace> & { id: string }): Workspace {
  return {
    name: overrides.id, path: `~/${overrides.id}`, parentID: 'repo', group: null, archivedAt: null, plainWorktree: false,
    claudeCommand: null, remoteCommand: null, ghCommand: null, browserURL: null, workStatus: null, parked: false, autoPullOnActivate: null, issuesEnabled: null, issueSource: null, fizzyBoardID: null, pullRequestsEnabled: null, pullRequestsFilter: null, commands: null, ...overrides,
  }
}

const NO_CHECKS = countChecks([])

const repo = workspace({ id: 'repo', parentID: null })
const w1 = workspace({ id: 'w1' })
const w2 = workspace({ id: 'w2' })

function pr(number: number, state: WorktreePullRequestState = 'OPEN'): WorktreePullRequest {
  return { number, title: `PR ${number}`, url: `https://github.com/o/r/pull/${number}`, headRefName: 'b', state, isDraft: false, author: null }
}

const OPEN: PullRequestMap = { w1: pr(1), w2: pr(2) }

function poll(ciStatus: WorktreeCIStatus | null, title = 't', state: WorktreePullRequestState = 'OPEN'): WorktreeCIPoll {
  return { pullRequest: { ...pr(1, state), title }, ciStatus, reviews: [], reviewRequests: [], checkCounts: NO_CHECKS }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

interface HarnessOptions {
  /** Answers every login read at once with this. `undefined` leaves login reads pending for the test. */
  readonly login?: string | null | undefined
  readonly autoLogin?: boolean
}

/** A detector whose reads, login reads and timer all wait on the test, on a clock the test moves. */
function harness(options: HarnessOptions = { autoLogin: true, login: 'me' }) {
  const reads: Array<{ item: CIPollItem; resolve: (poll: WorktreeCIPoll | null) => void; reject: (error: unknown) => void }> = []
  const loginReads: Array<{ host: LoginHost; resolve: (login: string | null) => void }> = []
  const clock = { now: 0 }
  const timers: Array<{ fn: () => void; ms: number; live: boolean }> = []
  const scheduler: PollScheduler = {
    set: (fn, ms) => {
      const timer = { fn, ms, live: true }
      timers.push(timer)
      return timer
    },
    clear: (handle) => {
      ;(handle as { live: boolean }).live = false
    },
  }
  const readsIssued: string[] = []
  const detector = new WorktreeCIStatusDetector(HOME, {
    read: (item) =>
      new Promise((resolve, reject) => {
        readsIssued.push(item.id)
        reads.push({ item, resolve, reject })
      }),
    readLogin: (host) => {
      if (options.autoLogin) {
        loginReads.push({ host, resolve: () => undefined })
        return Promise.resolve(options.login ?? null)
      }
      return new Promise((resolve) => loginReads.push({ host, resolve }))
    },
    now: () => clock.now,
    scheduler,
    freshnessMs: WINDOW,
  })
  const published: CIPollMap[] = []
  const loginsPublished: Array<Readonly<Record<string, string>>> = []
  detector.onPollsChange((map) => published.push(map))
  detector.onViewerLoginsChange((map) => loginsPublished.push(map))

  const liveTimers = () => timers.filter((timer) => timer.live)
  const pending = () => reads.map((entry) => entry.item.id).sort()

  /** Answers the oldest pending read for `id`. */
  function answer(id: string, result: WorktreeCIPoll | null): void {
    const index = reads.findIndex((entry) => entry.item.id === id)
    if (index === -1) throw new Error(`no pending read for ${id}`)
    reads.splice(index, 1)[0]!.resolve(result)
  }

  /** Fires the one live timer, as its tick elapsing would. */
  async function tick(): Promise<void> {
    const live = liveTimers()
    expect(live, 'exactly one live timer').toHaveLength(1)
    live[0]!.live = false
    clock.now += live[0]!.ms
    live[0]!.fn()
    await flush()
  }

  /** Runs `start`, then answers each read it issued from `answers` (a missing id fails the read). */
  async function answering(start: () => Promise<void>, answers: Record<string, WorktreeCIPoll | null>): Promise<string[]> {
    const done = start()
    await flush()
    const ids = pending()
    for (const id of ids) answer(id, answers[id] ?? null)
    await done
    await flush()
    return ids
  }

  /** Answers login reads as they arrive until none is left pending. */
  async function settleLogins(login: (host: LoginHost) => string | null): Promise<void> {
    await flush()
    while (loginReads.length > 0) {
      for (const entry of loginReads.splice(0)) entry.resolve(login(entry.host))
      await flush()
    }
  }

  return { settleLogins, detector, reads, loginReads, clock, timers, liveTimers, pending, answer, tick, answering, published, loginsPublished, readsIssued }
}

type Harness = ReturnType<typeof harness>

/** An active detector polling w1 and w2, both answered. */
async function polling(h: Harness, answers: Record<string, WorktreeCIPoll | null>): Promise<void> {
  await h.detector.setActive(true)
  await h.answering(() => h.detector.refresh([repo, w1, w2], OPEN), answers)
}

describe('WorktreeCIStatusDetector — the timer', () => {
  it('wakes every base tick, reads only running worktrees between sweeps and everyone on a sweep', async () => {
    const h = harness()
    await polling(h, { w1: poll('running'), w2: poll('passed') })
    expect(CI_POLL_BASE_TICK_MS).toBe(30_000)
    expect(CI_SETTLED_SWEEP_EVERY_TICKS).toBe(10)

    for (let tick = 1; tick <= 9; tick += 1) {
      expect(h.liveTimers().map((timer) => timer.ms)).toEqual([CI_POLL_BASE_TICK_MS])
      await h.tick()
      expect(h.pending(), `tick ${tick}`).toEqual(['w1'])
      h.answer('w1', poll('running'))
      await flush()
    }
    await h.tick()
    expect(h.pending()).toEqual(['w1', 'w2'])
  })

  it('a wake with nothing due spawns nothing and keeps ticking', async () => {
    const h = harness()
    await polling(h, { w1: poll('passed'), w2: poll('failed') })
    h.readsIssued.length = 0
    for (let tick = 1; tick <= 9; tick += 1) await h.tick()
    expect(h.readsIssued).toEqual([])
    expect(h.liveTimers()).toHaveLength(1)
  })

  it('keeps the tick count across the timer rebuild a recheck makes', async () => {
    const h = harness()
    await polling(h, { w1: poll('passed'), w2: poll('passed') })
    for (let tick = 1; tick <= 5; tick += 1) await h.tick()
    await h.answering(() => h.detector.recheck(w1, 1), { w1: poll('passed') })
    expect(h.liveTimers()).toHaveLength(1)
    for (let tick = 6; tick <= 9; tick += 1) await h.tick()
    expect(h.pending()).toEqual([])
    await h.tick()
    expect(h.pending()).toEqual(['w1', 'w2'])
  })

  it('resets the tick count on refresh', async () => {
    const h = harness()
    await polling(h, { w1: poll('passed'), w2: poll('passed') })
    for (let tick = 1; tick <= 5; tick += 1) await h.tick()
    await h.answering(() => h.detector.refresh([repo, w1, w2], OPEN), { w1: poll('passed'), w2: poll('passed') })
    for (let tick = 1; tick <= 5; tick += 1) await h.tick()
    expect(h.pending()).toEqual([])
    for (let tick = 6; tick <= 9; tick += 1) await h.tick()
    expect(h.pending()).toEqual([])
    await h.tick()
    expect(h.pending()).toEqual(['w1', 'w2'])
  })

  it('resets the tick count on activation', async () => {
    const h = harness()
    await polling(h, { w1: poll('passed'), w2: poll('passed') })
    for (let tick = 1; tick <= 5; tick += 1) await h.tick()
    await h.detector.setActive(false)
    h.clock.now += WINDOW
    await h.answering(() => h.detector.setActive(true), { w1: poll('passed'), w2: poll('passed') })
    for (let tick = 1; tick <= 9; tick += 1) await h.tick()
    expect(h.pending()).toEqual([])
    await h.tick()
    expect(h.pending()).toEqual(['w1', 'w2'])
  })

  it('ends the loop on a wake that finds the item set empty, and issues no further reads', async () => {
    const h = harness()
    await h.detector.setActive(true)
    await h.answering(() => h.detector.refresh([repo, w1], { w1: pr(1) }), { w1: poll('running') })
    await h.tick()
    h.answer('w1', poll(null, 't', 'MERGED'))
    await flush()
    expect(h.liveTimers()).toHaveLength(1)

    await h.tick()
    expect(h.liveTimers()).toEqual([])
    expect(h.pending()).toEqual([])
  })

  it('does not start a timer while inactive, or with nothing to poll', async () => {
    const h = harness()
    await h.answering(() => h.detector.refresh([repo, w1], { w1: pr(1) }), { w1: poll('running') })
    expect(h.liveTimers()).toEqual([])

    const empty = harness()
    await empty.detector.setActive(true)
    await empty.detector.refresh([repo, w1], {})
    expect(empty.liveTimers()).toEqual([])
  })

  it('ends the loop on a wake that finds the detector inactive', async () => {
    const h = harness()
    await polling(h, { w1: poll('running'), w2: poll('running') })
    const [timer] = h.liveTimers()
    await h.detector.setActive(false)
    // A wake already on its way when the timer was cancelled.
    timer!.fn()
    await flush()
    expect(h.pending()).toEqual([])
    expect(h.liveTimers()).toEqual([])
  })

  it('setActive(false) cancels the timer', async () => {
    const h = harness()
    await polling(h, { w1: poll('running'), w2: poll('passed') })
    await h.detector.setActive(false)
    expect(h.liveTimers()).toEqual([])
  })

  it('setActive(true) twice reads once and arms one timer', async () => {
    const h = harness()
    await h.answering(() => h.detector.refresh([repo, w1, w2], OPEN), { w1: poll('passed'), w2: poll('passed') })
    h.clock.now += WINDOW
    h.readsIssued.length = 0

    const first = h.detector.setActive(true)
    const second = h.detector.setActive(true)
    await flush()
    expect(h.readsIssued.sort()).toEqual(['w1', 'w2'])
    h.answer('w1', null)
    h.answer('w2', null)
    await Promise.all([first, second])
    expect(h.timers).toHaveLength(1)
  })

  it('dispose cancels the timer and keeps it cancelled', async () => {
    const h = harness()
    await polling(h, { w1: poll('running'), w2: poll('passed') })
    h.detector.dispose()
    expect(h.liveTimers()).toEqual([])
    await h.answering(() => h.detector.recheck(w1, 1), { w1: poll('running') })
    expect(h.liveTimers()).toEqual([])
  })
})

describe('WorktreeCIStatusDetector — the per-worktree guard', () => {
  it('applies a slow sweep to every worktree except the one a faster, newer read covered', async () => {
    const h = harness()
    await polling(h, { w1: poll('running', 'first'), w2: poll('passed', 'first') })
    for (let tick = 1; tick <= 9; tick += 1) {
      await h.tick()
      h.answer('w1', poll('running', 'first'))
      await flush()
    }
    await h.tick() // the sweep: w1 and w2, left in flight
    await h.tick() // running-only: w1 again
    expect(h.pending()).toEqual(['w1', 'w1', 'w2'])

    const fastIndex = h.reads.map((entry) => entry.item.id).lastIndexOf('w1')
    h.reads.splice(fastIndex, 1)[0]!.resolve(poll('failed', 'fast'))
    await flush()
    h.answer('w1', poll('running', 'sweep'))
    h.answer('w2', poll('failed', 'sweep'))
    await flush()

    expect(h.detector.polls).toEqual({ w1: poll('failed', 'fast'), w2: poll('failed', 'sweep') })
  })

})

describe('WorktreeCIStatusDetector.recheck', () => {
  it("reads with the worktree's resolved gh command, on refresh and on recheck", async () => {
    const h = harness()
    const enterprise = workspace({ id: 'w1', ghCommand: ' ghe ' })
    void h.detector.refresh([repo, enterprise], { w1: pr(1) })
    await flush()
    void h.detector.recheck(enterprise, 1)
    await flush()
    expect(h.reads.map((entry) => entry.item.gh)).toEqual(['ghe', 'ghe'])
    expect(h.loginReads.map((entry) => entry.host.gh)).toContain('ghe')
    expect(h.loginReads.map((entry) => entry.host.gh)).not.toContain('gh')
  })

  it('is dropped when a newer read starts while it waits', async () => {
    const h = harness()
    await polling(h, { w1: poll('passed', 'first'), w2: poll('passed', 'first') })
    const recheck = h.detector.recheck(w1, 1)
    await flush()
    h.clock.now += WINDOW
    const refresh = h.detector.refresh([repo, w1, w2], OPEN)
    await flush()
    h.answer('w1', poll('failed', 'recheck'))
    await recheck
    expect(h.detector.polls.w1).toEqual(poll('passed', 'first'))

    h.answer('w1', poll('passed', 'refresh'))
    h.answer('w2', poll('passed', 'refresh'))
    await refresh
    expect(h.detector.polls.w1).toEqual(poll('passed', 'refresh'))
  })

  it('resolves the login before taking its token, so a read started during that wait does not supersede it', async () => {
    const h = harness({ autoLogin: false })
    const recheck = h.detector.recheck(w1, 1) // cold login: waits
    await flush()
    const refresh = h.detector.refresh([repo, w1], { w1: pr(1) }) // reads w1 at once, a newer token
    await flush()
    expect(h.pending()).toEqual(['w1'])
    expect(h.loginReads).toHaveLength(1)
    h.loginReads[0]!.resolve('me')
    await flush()
    expect(h.reads.map((entry) => entry.item.id)).toEqual(['w1', 'w1'])
    const [refreshRead, recheckRead] = h.reads.splice(0)

    refreshRead!.resolve(poll('passed', 'refresh'))
    await refresh
    recheckRead!.resolve(poll('failed', 'recheck'))
    await recheck
    expect(h.detector.polls.w1).toEqual(poll('failed', 'recheck'))
  })

  it('a failed recheck changes nothing and does not re-arm polling', async () => {
    const h = harness()
    await h.detector.setActive(true)
    await h.answering(() => h.detector.refresh([repo, w1], { w1: pr(1) }), { w1: poll(null, 'merged', 'MERGED') })
    await h.tick() // the wake that finds nothing to poll ends the loop
    expect(h.liveTimers()).toEqual([])
    const before = h.published.length

    await h.answering(() => h.detector.recheck(w1, 1), { w1: null })
    expect(h.detector.polls).toEqual({ w1: poll(null, 'merged', 'MERGED') })
    expect(h.published).toHaveLength(before)
    expect(h.liveTimers()).toEqual([])
  })

  it('a failed recheck leaves a running timer alone', async () => {
    const h = harness()
    await polling(h, { w1: poll('passed'), w2: poll('passed') })
    const armed = h.timers.length
    await h.answering(() => h.detector.recheck(w1, 1), { w1: null })
    expect(h.timers).toHaveLength(armed)
  })

  it('stamps the worktree, so an older read still in flight cannot overwrite the manual answer', async () => {
    const h = harness()
    await polling(h, { w1: poll('passed', 'first'), w2: poll('passed', 'first') })
    h.clock.now += WINDOW
    const refresh = h.detector.refresh([repo, w1, w2], OPEN)
    await flush()
    const recheck = h.detector.recheck(w1, 1)
    await flush()
    const recheckIndex = h.reads.map((entry) => entry.item.id).lastIndexOf('w1')
    h.reads.splice(recheckIndex, 1)[0]!.resolve(poll('failed', 'recheck'))
    await recheck
    expect(h.detector.polls.w1).toEqual(poll('failed', 'recheck'))

    h.answer('w1', poll('passed', 'older'))
    h.answer('w2', poll('passed', 'older'))
    await refresh
    expect(h.detector.polls).toEqual({ w1: poll('failed', 'recheck'), w2: poll('passed', 'older') })
  })

  it('an open result puts a settled worktree back in the poll set and re-arms polling', async () => {
    const h = harness()
    await h.detector.setActive(true)
    await h.answering(() => h.detector.refresh([repo, w1], { w1: pr(1) }), { w1: poll(null, 'merged', 'MERGED') })
    await h.tick()
    expect(h.liveTimers()).toEqual([])

    await h.answering(() => h.detector.recheck(w1, 1), { w1: poll('running', 'reopened') })
    expect(h.detector.polls.w1).toEqual(poll('running', 'reopened'))
    expect(h.liveTimers()).toHaveLength(1)
    await h.tick()
    expect(h.pending()).toEqual(['w1'])
  })

  it('a settled result takes an open worktree out of the poll set', async () => {
    const h = harness()
    await polling(h, { w1: poll('passed'), w2: poll('passed') })
    await h.answering(() => h.detector.recheck(w1, 1), { w1: poll(null, 'closed', 'CLOSED') })
    for (let tick = 1; tick <= 10; tick += 1) await h.tick()
    expect(h.pending()).toEqual(['w2'])
  })
})

describe('WorktreeCIStatusDetector — results', () => {
  it('a merged result keeps its entry and leaves the poll set, so the next sweep does not read it', async () => {
    const h = harness()
    await polling(h, { w1: poll(null, 'merged', 'MERGED'), w2: poll('passed') })
    expect(h.detector.polls.w1).toEqual(poll(null, 'merged', 'MERGED'))
    for (let tick = 1; tick <= 10; tick += 1) await h.tick()
    expect(h.pending()).toEqual(['w2'])
  })

  it('a failed read keeps the last poll and publishes nothing', async () => {
    const h = harness()
    await polling(h, { w1: poll('running'), w2: poll('passed') })
    const before = h.published.length
    await h.tick()
    h.answer('w1', null)
    await flush()
    expect(h.detector.polls.w1).toEqual(poll('running'))
    expect(h.published).toHaveLength(before)
  })

  it('a read whose rollup is malformed keeps the last poll and its dot', async () => {
    const view = { number: 1, title: 't', url: 'u', headRefName: 'b', state: 'OPEN', author: null, reviews: [] }
    const failedRun = { __typename: 'CheckRun', name: 'b', workflowName: 'CI', status: 'COMPLETED', conclusion: 'FAILURE', startedAt: '2026-09-01T10:00:00Z' }
    let stdout = JSON.stringify({ ...view, statusCheckRollup: [failedRun] })
    const detector = new WorktreeCIStatusDetector(HOME, {
      read: () => Promise.resolve(parseCIPoll(stdout)),
      readLogin: () => Promise.resolve('me'),
      now: () => 0,
      scheduler: { set: () => undefined, clear: () => undefined },
      freshnessMs: 0,
    })
    await detector.refresh([repo, w1], { w1: pr(1) })
    expect(detector.polls.w1?.ciStatus).toBe('failed')

    stdout = JSON.stringify({ ...view, statusCheckRollup: 'oops' })
    await detector.refresh([repo, w1], { w1: pr(1) })
    expect(detector.polls.w1?.ciStatus).toBe('failed')
  })

  it('a read that changes nothing publishes nothing', async () => {
    const h = harness()
    await polling(h, { w1: poll('running'), w2: poll('passed') })
    const before = h.published.length
    await h.tick()
    h.answer('w1', poll('running'))
    await flush()
    expect(h.published).toHaveLength(before)
  })

  it('publishes a changed poll', async () => {
    const h = harness()
    await polling(h, { w1: poll('running'), w2: poll('passed') })
    await h.tick()
    h.answer('w1', poll('passed'))
    await flush()
    expect(h.published.at(-1)).toEqual({ w1: poll('passed'), w2: poll('passed') })
  })

  it('drops a removed worktree at the next refresh', async () => {
    const h = harness()
    await polling(h, { w1: poll('passed'), w2: poll('passed') })
    await h.detector.refresh([repo, w1], { w1: pr(1) })
    expect(h.detector.polls).toEqual({ w1: poll('passed') })
    expect(h.published.at(-1)).toEqual({ w1: poll('passed') })
  })
})

describe('WorktreeCIStatusDetector — immediate reads', () => {
  it('refresh skips a worktree read within the window and reads it at exactly the window', async () => {
    const h = harness()
    await h.answering(() => h.detector.refresh([repo, w1], { w1: pr(1) }), { w1: poll('passed') })
    h.clock.now = WINDOW - 1
    expect(await h.answering(() => h.detector.refresh([repo, w1], { w1: pr(1) }), {})).toEqual([])
    h.clock.now = WINDOW
    expect(await h.answering(() => h.detector.refresh([repo, w1], { w1: pr(1) }), { w1: poll('passed') })).toEqual(['w1'])
  })

  it('setActive(true) skips a worktree read within the window and reads it at exactly the window', async () => {
    const h = harness()
    await h.answering(() => h.detector.refresh([repo, w1], { w1: pr(1) }), { w1: poll('passed') })
    h.clock.now = WINDOW - 1
    expect(await h.answering(() => h.detector.setActive(true), {})).toEqual([])
    await h.detector.setActive(false)
    h.clock.now = WINDOW
    expect(await h.answering(() => h.detector.setActive(true), { w1: poll('passed') })).toEqual(['w1'])
  })

  it('a timer read stamps what it read at dispatch, so a refresh right after skips it', async () => {
    const h = harness()
    await polling(h, { w1: poll('running'), w2: poll('passed') })
    h.clock.now += WINDOW
    await h.tick() // reads w1 only, left in flight
    expect(h.pending()).toEqual(['w1'])
    h.readsIssued.length = 0
    const refresh = h.detector.refresh([repo, w1, w2], OPEN)
    await flush()
    expect(h.readsIssued).toEqual(['w2'])
    h.answer('w2', null)
    await refresh
  })

  it('an immediate read stamps at dispatch, so a second refresh before it lands does not read again', async () => {
    const h = harness()
    const first = h.detector.refresh([repo, w1], { w1: pr(1) })
    await flush()
    await h.detector.refresh([repo, w1], { w1: pr(1) })
    expect(h.readsIssued).toEqual(['w1'])
    h.answer('w1', poll('passed'))
    await first
  })
})

describe('WorktreeCIStatusDetector — the viewer login', () => {
  it('runs one gh api user for two concurrent resolutions of one host', async () => {
    const h = harness({ autoLogin: false })
    const refresh = h.detector.refresh([repo, w1], { w1: pr(1) })
    const recheck = h.detector.recheck(w1, 1)
    await flush()
    expect(h.loginReads).toHaveLength(1)
    h.loginReads[0]!.resolve('me')
    await flush()
    for (const id of h.pending()) h.answer(id, null)
    await Promise.all([refresh, recheck])
    expect(h.loginReads).toHaveLength(1)
    expect(h.detector.viewerLogins).toEqual({ [loginHostKey('gh', null)]: 'me' })
  })

  it('does not cache a failure, so the next refresh tries again', async () => {
    const h = harness({ autoLogin: true, login: null })
    await h.answering(() => h.detector.refresh([repo, w1], { w1: pr(1, 'MERGED') }), {})
    await h.answering(() => h.detector.refresh([repo, w1], { w1: pr(1, 'MERGED') }), {})
    expect(h.loginReads).toHaveLength(2)
    expect(h.loginsPublished).toEqual([])
    expect(h.detector.viewerLogins).toEqual({})
  })

  it('publishes a new login once, and a cache hit reads and publishes nothing', async () => {
    const h = harness()
    await h.answering(() => h.detector.refresh([repo, w1], { w1: pr(1) }), { w1: poll('passed') })
    expect(h.loginsPublished).toEqual([{ [loginHostKey('gh', null)]: 'me' }])
    h.clock.now += WINDOW
    await h.answering(() => h.detector.refresh([repo, w1], { w1: pr(1) }), { w1: poll('passed') })
    await h.answering(() => h.detector.recheck(w1, 1), { w1: poll('passed') })
    expect(h.loginReads).toHaveLength(1)
    expect(h.loginsPublished).toHaveLength(1)
  })

  it('resolves a remote and a local worktree with the same gh separately', async () => {
    const h = harness()
    const remote = workspace({ id: 'w2', remoteCommand: 'orb -m vm' })
    await h.answering(() => h.detector.refresh([repo, w1, remote], OPEN), {})
    expect(h.loginReads.map((entry) => entry.host.remoteCommand)).toEqual([null, 'orb -m vm'])
    expect(Object.keys(h.detector.viewerLogins).sort()).toEqual([loginHostKey('gh', null), loginHostKey('gh', 'orb -m vm')].sort())
  })

  it('resolves the login of a worktree whose PR has settled', async () => {
    const h = harness()
    await h.detector.refresh([repo, w1], { w1: pr(1, 'MERGED') })
    expect(h.loginReads.map((entry) => entry.host.path)).toEqual(['/Users/me/w1'])
    expect(h.readsIssued).toEqual([])
  })

  it('a host whose login read never settles does not hold back a tick\'s read', async () => {
    const h = harness({ autoLogin: false })
    await h.detector.setActive(true)
    void h.detector.refresh([repo, w1], { w1: pr(1) }) // its login read is never answered
    await flush()
    expect(h.pending()).toEqual(['w1'])
    h.answer('w1', poll('running'))
    await flush()

    await h.tick()
    expect(h.pending()).toEqual(['w1'])
  })

  it('a failing host with nothing in the tick\'s read is not read on that tick', async () => {
    const h = harness({ autoLogin: false })
    const gone = workspace({ id: 'w2', remoteCommand: 'orb -m gone' })
    await h.detector.setActive(true)
    const seeded = h.detector.refresh([repo, w1, gone], { w1: pr(1), w2: pr(2, 'MERGED') })
    await h.settleLogins((host) => (host.remoteCommand === null ? 'me' : null))
    h.answer('w1', poll('running'))
    await seeded

    for (let tick = 1; tick <= 3; tick += 1) {
      await h.tick()
      expect(h.loginReads).toEqual([])
      expect(h.pending()).toEqual(['w1'])
      h.answer('w1', poll('running'))
      await flush()
    }
  })

  it('a tick still resolves the login of its own items\' host when it is not cached, alongside the read', async () => {
    const h = harness({ autoLogin: false })
    await h.detector.setActive(true)
    const seeded = h.detector.refresh([repo, w1], { w1: pr(1) })
    await h.settleLogins(() => null)
    h.answer('w1', poll('running'))
    await seeded

    await h.tick()
    expect(h.pending()).toEqual(['w1'])
    expect(h.loginReads.map((entry) => entry.host.key)).toEqual([loginHostKey('gh', null)])
    h.loginReads.splice(0)[0]!.resolve('me')
    h.answer('w1', poll('running'))
    await flush()
    expect(h.detector.viewerLogins).toEqual({ [loginHostKey('gh', null)]: 'me' })
  })
})

describe('WorktreeCIStatusDetector — never rejects', () => {
  async function unhandledDuring(run: () => Promise<void>): Promise<unknown[]> {
    const reasons: unknown[] = []
    const record = (reason: unknown): void => void reasons.push(reason)
    process.on('unhandledRejection', record)
    try {
      await run()
      await flush()
    } finally {
      process.off('unhandledRejection', record)
    }
    return reasons
  }

  it('reads a throwing or rejecting read as a failed read, from every entry point', async () => {
    let mode: 'throw' | 'reject' | 'ok' = 'ok'
    const timers: Array<() => void> = []
    const detector = new WorktreeCIStatusDetector(HOME, {
      read: (item) => {
        if (mode === 'throw') throw new Error('boom')
        if (mode === 'reject') return Promise.reject(new Error('boom'))
        return Promise.resolve({ ...poll('running'), pullRequest: { ...pr(item.number) } })
      },
      readLogin: () => Promise.resolve('me'),
      now: () => 0,
      scheduler: { set: (fn) => timers.push(fn), clear: () => undefined },
      freshnessMs: 0,
    })
    const unhandled = await unhandledDuring(async () => {
      await detector.setActive(true)
      await detector.refresh([repo, w1], { w1: pr(1) })
      const good = detector.polls
      for (const next of ['throw', 'reject'] as const) {
        mode = next
        await expect(detector.refresh([repo, w1], { w1: pr(1) })).resolves.toBeUndefined()
        await expect(detector.recheck(w1, 1)).resolves.toBeUndefined()
        expect(() => timers.at(-1)!()).not.toThrow()
        await flush()
        expect(detector.polls).toEqual(good)
      }
    })
    expect(unhandled).toEqual([])
  })

  it('a throwing read fails only its own worktree, not the rest of the batch', async () => {
    const detector = new WorktreeCIStatusDetector(HOME, {
      read: (item) => (item.id === 'w1' ? Promise.reject(new Error('boom')) : Promise.resolve(poll('passed'))),
      readLogin: () => Promise.resolve('me'),
      now: () => 0,
      scheduler: { set: () => undefined, clear: () => undefined },
    })
    await detector.refresh([repo, w1, w2], OPEN)
    expect(detector.polls).toEqual({ w2: poll('passed') })
  })

  it('reads a throwing or rejecting login read as a failed login', async () => {
    let calls = 0
    const detector = new WorktreeCIStatusDetector(HOME, {
      read: () => Promise.resolve(null),
      readLogin: () => {
        calls += 1
        if (calls === 1) throw new Error('boom')
        return Promise.reject(new Error('boom'))
      },
      now: () => 0,
      scheduler: { set: () => undefined, clear: () => undefined },
    })
    const unhandled = await unhandledDuring(async () => {
      await expect(detector.refresh([repo, w1], { w1: pr(1) })).resolves.toBeUndefined()
      await expect(detector.recheck(w1, 1)).resolves.toBeUndefined()
    })
    expect(unhandled).toEqual([])
    expect(calls).toBe(2)
    expect(detector.viewerLogins).toEqual({})
  })

  it('a listener that throws does not reject the read that published', async () => {
    const detector = new WorktreeCIStatusDetector(HOME, {
      read: () => Promise.resolve(poll('passed')),
      readLogin: () => Promise.resolve('me'),
      now: () => 0,
      scheduler: { set: () => undefined, clear: () => undefined },
    })
    detector.onPollsChange(() => {
      throw new Error('listener')
    })
    detector.onViewerLoginsChange(() => {
      throw new Error('listener')
    })
    await expect(detector.refresh([repo, w1], { w1: pr(1) })).resolves.toBeUndefined()
    expect(detector.polls).toEqual({ w1: poll('passed') })
  })
})

describe('wireCIStatusDetector', () => {
  class FakeWatch extends EventEmitter {
    close(): void {}
  }

  interface WiredOptions {
    /** The list the CI wiring reads at each trigger. Defaults to the current list. */
    readonly readForCI?: () => Promise<readonly Workspace[] | null>
  }

  function wired(initialList: readonly Workspace[], options: WiredOptions = {}) {
    const list = initialList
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
    const discovery: Record<string, PullRequestRead> = {}
    const pullRequestDetector = new WorktreePullRequestDetector(HOME, (query) => Promise.resolve(discovery[query.branch] ?? { type: 'absent' }), () => 0, 0)
    const configListeners: Array<() => void> = []
    wirePullRequestDetector({
      detector: pullRequestDetector,
      branchWatcher,
      readWorkspaces: () => Promise.resolve(list),
      onConfigChanged: (listener) => configListeners.push(listener),
      broadcast: () => undefined,
      handle: () => undefined,
    })

    const ciAnswers: Record<string, WorktreeCIPoll | null> = {}
    const detector = new WorktreeCIStatusDetector(HOME, {
      read: (item) => Promise.resolve(ciAnswers[item.id] ?? null),
      readLogin: () => Promise.resolve('me'),
      now: () => 0,
      scheduler: { set: () => undefined, clear: () => undefined },
    })
    const refreshes: string[] = []
    const refresh = detector.refresh.bind(detector)
    detector.refresh = (workspaces, pullRequests) => {
      refreshes.push(Object.entries(pullRequests).map(([id, entry]) => `${id}#${entry.number}`).join(','))
      return refresh(workspaces, pullRequests)
    }
    const actives: boolean[] = []
    const setActive = detector.setActive.bind(detector)
    detector.setActive = (active) => {
      actives.push(active)
      return setActive(active)
    }
    const activeListeners: Array<(active: boolean) => void> = []
    const sent: Array<{ channel: string; args: unknown[] }> = []
    const handlers = new Map<string, () => unknown>()
    wireCIStatusDetector({
      detector,
      pullRequestDetector,
      readWorkspaces: options.readForCI ?? (() => Promise.resolve(list)),
      onActiveChange: (listener) => activeListeners.push(listener),
      broadcast: (channel, ...args) => sent.push({ channel, args }),
      handle: (channel, handler) => handlers.set(channel, handler),
    })

    /** Sets w1's branch and discovered PR, and runs the branch refresh that carries it through. */
    async function discover(branch: string, number: number): Promise<void> {
      branchReads.set('/Users/me/w1', { type: 'found', branch })
      discovery[branch] = { type: 'found', pullRequest: pr(number) }
      await branchWatcher.refresh()
    }

    return {
      branchWatcher, branchReads, watches, discovery, pullRequestDetector, detector, ciAnswers, refreshes, actives, sent, handlers, discover,
      configChanged: () => configListeners.forEach((listener) => listener()),
      activeChanged: (active: boolean) => activeListeners.forEach((listener) => listener(active)),
    }
  }

  it('refreshes when the discovery map changes, with that map', async () => {
    const t = wired([repo, w1])
    await t.discover('b', 1)
    await until(() => t.refreshes.length > 0)
    expect(t.refreshes).toEqual(['w1#1'])
  })

  it('does not refresh from a branch change, a .git event or a config change that leaves the discovery map unchanged', async () => {
    const t = wired([repo, w1])
    await t.discover('b', 1)
    await until(() => t.refreshes.length > 0)
    t.refreshes.length = 0

    await t.discover('c', 1)
    await until(() => Object.keys(t.branchWatcher.branches).length > 0 && t.branchWatcher.branches.w1 === 'c')
    t.watches[0]!.emit('change', 'rename', 'HEAD')
    t.configChanged()
    await new Promise((resolve) => setTimeout(resolve, 400))

    expect(t.pullRequestDetector.pullRequests).toEqual({ w1: pr(1) })
    expect(t.refreshes).toEqual([])
  })

  it('refreshes with the discovery map current when the list read lands, not the one the change carried', async () => {
    const listReads: Array<() => void> = []
    const t = wired([repo, w1], { readForCI: () => new Promise((resolve) => listReads.push(() => resolve([repo, w1]))) })
    await t.discover('b', 1)
    await until(() => listReads.length === 1)
    await t.discover('c', 2)
    await until(() => listReads.length === 2)

    listReads[0]!()
    await until(() => t.refreshes.length === 1)
    expect(t.refreshes).toEqual(['w1#2'])
    listReads[1]!()
  })

  it('reads nothing and does not reject when the list cannot be read', async () => {
    const t = wired([repo, w1], { readForCI: () => Promise.resolve(null) })
    await t.discover('b', 1)
    await until(() => Object.keys(t.pullRequestDetector.pullRequests).length > 0)
    await flush()
    expect(t.refreshes).toEqual([])
  })

  it('follows the active signal', async () => {
    const t = wired([repo, w1])
    t.activeChanged(true)
    t.activeChanged(false)
    expect(t.actives).toEqual([true, false])
  })

  it('publishes the poll map and the login map, and answers both on request', async () => {
    const t = wired([repo, w1])
    expect(t.handlers.get('workspaces:ciPolls')!()).toEqual({})
    expect(t.handlers.get('workspaces:viewerLogins')!()).toEqual({})
    t.ciAnswers.w1 = poll('running')
    await t.discover('b', 1)
    await until(() => t.sent.some((event) => event.channel === 'ciPolls:changed'))

    const logins = { [loginHostKey('gh', null)]: 'me' }
    expect(t.sent).toEqual([
      { channel: 'viewerLogins:changed', args: [logins] },
      { channel: 'ciPolls:changed', args: [{ w1: poll('running') }] },
    ])
    expect(t.handlers.get('workspaces:ciPolls')!()).toEqual({ w1: poll('running') })
    expect(t.handlers.get('workspaces:viewerLogins')!()).toEqual(logins)
  })
})
