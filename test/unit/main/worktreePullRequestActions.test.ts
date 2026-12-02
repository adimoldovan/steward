import { describe, expect, it } from 'vitest'
import { wirePullRequestActions } from '../../../src/main/worktreePullRequestActions.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'
import { workspace as makeWorkspace } from '../helpers/workspace.ts'
import { countChecks, loginHostKey, type CIPollMap, type PullRequestReview, type ViewerLoginMap, type WorktreeCIPoll } from '../../../src/shared/worktreeCIStatus.ts'
import type { PullRequestMap, WorktreePullRequest } from '../../../src/shared/worktreePullRequest.ts'

const NO_CHECKS = countChecks([])

function workspace(overrides: Partial<Workspace> & { id: string }): Workspace {
  return makeWorkspace({ parentID: 'repo', ...overrides })
}

function pr(number: number, overrides: Partial<WorktreePullRequest> = {}): WorktreePullRequest {
  return { number, title: `PR ${number}`, url: `https://github.com/o/r/pull/${number}`, headRefName: 'b', state: 'OPEN', isDraft: false, author: { login: 'someone' }, ...overrides }
}

function poll(pullRequest: WorktreePullRequest, reviews: PullRequestReview[] = []): WorktreeCIPoll {
  return { pullRequest, ciStatus: null, reviews, reviewRequests: [], checkCounts: NO_CHECKS }
}

const approvedByMe: PullRequestReview[] = [{ author: { login: 'me' }, state: 'APPROVED', submittedAt: '2026-09-01T10:00:00Z' }]
const LOGINS: ViewerLoginMap = { [loginHostKey('gh', null)]: 'me' }

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

function wired(options: { list?: readonly Workspace[] | null; branches?: Record<string, string>; pullRequests?: PullRequestMap; polls?: CIPollMap; logins?: ViewerLoginMap } = {}) {
  const calls: string[] = []
  const state = {
    list: options.list === undefined ? [workspace({ id: 'w1' })] : options.list,
    pullRequests: options.pullRequests ?? {},
    polls: options.polls ?? {},
    logins: options.logins ?? {},
    /** What discovery holds after its recheck lands. `undefined` leaves the map as it was. */
    afterRecheck: undefined as PullRequestMap | undefined,
    prRecheckError: null as Error | null,
  }
  const pollListeners: Array<() => void> = []
  const loginListeners: Array<() => void> = []
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const listeners = new Map<string, (...args: unknown[]) => void>()
  const opened: string[] = []
  const cleared: string[] = []
  wirePullRequestActions({
    pullRequestDetector: {
      get pullRequests() {
        return state.pullRequests
      },
      recheck: async (worktree, branch) => {
        calls.push(`pr ${worktree.id} ${branch}`)
        await flush()
        if (state.prRecheckError !== null) throw state.prRecheckError
        if (state.afterRecheck !== undefined) state.pullRequests = state.afterRecheck
      },
    },
    ciDetector: {
      get polls() {
        return state.polls
      },
      get viewerLogins() {
        return state.logins
      },
      recheck: async (worktree, number) => {
        calls.push(`ci ${worktree.id} ${number}`)
      },
      onPollsChange: (listener) => pollListeners.push(listener),
      onViewerLoginsChange: (listener) => loginListeners.push(listener),
    },
    branchWatcher: { branches: options.branches ?? { w1: 'feature' } },
    readWorkspaces: () => Promise.resolve(state.list),
    clearWorkStatus: (id) => {
      cleared.push(id)
      return Promise.resolve()
    },
    openExternal: (url) => {
      opened.push(url)
      return Promise.resolve()
    },
    handle: (channel, handler) => handlers.set(channel, handler),
    on: (channel, listener) => listeners.set(channel, listener),
  })
  return {
    state, calls, opened, cleared,
    recheck: (id: unknown) => handlers.get('pullRequests:recheck')!(id) as Promise<void>,
    open: (id: unknown) => listeners.get('external:openPullRequest')!(id),
    publishPolls: (polls: CIPollMap) => {
      state.polls = polls
      pollListeners.forEach((listener) => listener())
    },
    publishLogins: (logins: ViewerLoginMap) => {
      state.logins = logins
      loginListeners.forEach((listener) => listener())
    },
  }
}

describe('external:openPullRequest', () => {
  it("opens the poll's URL before discovery's", async () => {
    const t = wired({
      pullRequests: { w1: pr(1, { url: 'https://github.com/o/r/pull/1' }) },
      polls: { w1: poll(pr(1, { url: 'https://github.com/o/moved/pull/1' })) },
    })
    t.open('w1')
    expect(t.opened).toEqual(['https://github.com/o/moved/pull/1'])
  })

  it("opens discovery's URL when there is no poll", () => {
    const t = wired({ pullRequests: { w1: pr(1) } })
    t.open('w1')
    expect(t.opened).toEqual(['https://github.com/o/r/pull/1'])
  })

  it('opens nothing for a non-https URL in the map', () => {
    const t = wired({
      pullRequests: { w1: pr(1, { url: 'http://github.com/o/r/pull/1' }), w2: pr(2, { url: 'file:///etc/passwd' }), w3: pr(3, { url: 'not a url' }) },
    })
    t.open('w1')
    t.open('w2')
    t.open('w3')
    expect(t.opened).toEqual([])
  })

  it('opens nothing for an id with no PR, or a payload that is not an id', () => {
    const t = wired({ pullRequests: { w1: pr(1) } })
    t.open('w2')
    // An array stringifies to the id it holds, so only the type check refuses it.
    t.open(['w1'])
    expect(t.opened).toEqual([])
  })
})

describe('pullRequests:recheck', () => {
  it('rechecks the PR with the branch map read at call time, then the CI with the PR found afterwards', async () => {
    const t = wired({ branches: { w1: 'feature' } })
    t.state.afterRecheck = { w1: pr(42) }
    await t.recheck('w1')
    expect(t.calls).toEqual(['pr w1 feature', 'ci w1 42'])
  })

  it('skips the CI recheck when no PR exists after the PR recheck', async () => {
    const t = wired({ pullRequests: { w1: pr(42) } })
    t.state.afterRecheck = {}
    await t.recheck('w1')
    expect(t.calls).toEqual(['pr w1 feature'])
  })

  it('refuses an id that is not a live git worktree, or has no known branch', async () => {
    const t = wired({
      list: [
        workspace({ id: 'repo', parentID: null }),
        workspace({ id: 'plain', plainWorktree: true }),
        workspace({ id: 'archived', archivedAt: 1 }),
        workspace({ id: 'nobranch' }),
      ],
      branches: { repo: 'main', plain: 'x', archived: 'y' },
    })
    for (const id of ['repo', 'plain', 'archived', 'nobranch', 'missing', 7]) await t.recheck(id)
    expect(t.calls).toEqual([])
  })

  it('refuses when the list cannot be read', async () => {
    const t = wired({ list: null })
    await t.recheck('w1')
    expect(t.calls).toEqual([])
  })

  it('never rejects, even when a recheck throws', async () => {
    const t = wired()
    t.state.prRecheckError = new Error('boom')
    await expect(t.recheck('w1')).resolves.toBeUndefined()
  })
})

describe('the approval auto-clear', () => {
  it('clears the stored work status of a worktree I approved, on a poll publish', async () => {
    const t = wired({ list: [workspace({ id: 'w1', workStatus: 'waitingForAuthorReply' })], logins: LOGINS })
    t.publishPolls({ w1: poll(pr(1), approvedByMe) })
    await flush()
    expect(t.cleared).toEqual(['w1'])
  })

  it('clears on the login publish when the login lands after the poll', async () => {
    const t = wired({ list: [workspace({ id: 'w1', workStatus: 'waitingForAuthorReply' })] })
    t.publishPolls({ w1: poll(pr(1), approvedByMe) })
    await flush()
    expect(t.cleared).toEqual([])

    t.publishLogins(LOGINS)
    await flush()
    expect(t.cleared).toEqual(['w1'])
  })

  it('writes nothing for a publish with nothing to clear', async () => {
    const t = wired({
      list: [workspace({ id: 'w1', workStatus: null }), workspace({ id: 'w2', workStatus: 'waitingForCI' })],
      logins: LOGINS,
    })
    t.publishPolls({ w1: poll(pr(1), approvedByMe), w2: poll(pr(2)) })
    t.publishLogins(LOGINS)
    await flush()
    expect(t.cleared).toEqual([])

    t.state.list = [workspace({ id: 'w1', workStatus: 'waitingForAuthorReply' })]
    t.publishPolls({ w1: poll(pr(1), approvedByMe) })
    await flush()
    expect(t.cleared).toEqual(['w1'])
  })

  it('clears nothing once I am asked to review again after approving', async () => {
    const t = wired({ list: [workspace({ id: 'w1', workStatus: 'waitingForAuthorReply' })], logins: LOGINS })
    t.publishPolls({ w1: { ...poll(pr(1), approvedByMe), reviewRequests: [{ name: 'me', team: false }] } })
    await flush()
    expect(t.cleared).toEqual([])

    t.publishPolls({ w1: poll(pr(1), approvedByMe) })
    await flush()
    expect(t.cleared).toEqual(['w1'])
  })

  it('clears nothing for an approval of my own pull request', async () => {
    const t = wired({ list: [workspace({ id: 'w1', workStatus: 'waitingForCI' })], logins: LOGINS })
    const reviews: PullRequestReview[] = [{ author: { login: 'reviewer' }, state: 'APPROVED', submittedAt: '2026-09-01T10:00:00Z' }]
    t.publishPolls({ w1: poll(pr(1, { author: { login: 'me' } }), reviews) })
    await flush()
    expect(t.cleared).toEqual([])

    t.publishPolls({ w1: poll(pr(1), approvedByMe) })
    await flush()
    expect(t.cleared).toEqual(['w1'])
  })

  it("uses the login of the worktree's own host", async () => {
    const t = wired({
      list: [workspace({ id: 'w1', workStatus: 'waitingForCI', remoteCommand: 'orb -m dev-vm' })],
      logins: LOGINS,
    })
    t.publishPolls({ w1: poll(pr(1), approvedByMe) })
    await flush()
    expect(t.cleared).toEqual([])

    t.publishLogins({ ...LOGINS, [loginHostKey('gh', 'orb -m dev-vm')]: 'me' })
    await flush()
    expect(t.cleared).toEqual(['w1'])
  })
})
