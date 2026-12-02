import { describe, expect, it } from 'vitest'
import type { Workspace } from '../../../src/shared/workspace.ts'
import { workspace as makeWorkspace } from '../helpers/workspace.ts'
import type { PullRequestMap, WorktreePullRequest, WorktreePullRequestState } from '../../../src/shared/worktreePullRequest.ts'
import {
  applyPoll,
  buildCIPollItems,
  ciPollMapsEqual,
  ciViewCommand,
  classifyCIPoll,
  countChecks,
  decodeCIStatusCheck,
  decodeReviewRequest,
  dueItems,
  freshEntries,
  latestAttempts,
  loginHostKey,
  loginHosts,
  parseCIPoll,
  pullRequestApproval,
  reduceCIStatus,
  reviewersOf,
  shownPullRequest,
  viewerLoginFor,
  startTimestamp,
  type CIPollItem,
  type CIPollMap,
  type PullRequestReview,
  type WorktreeCIPoll,
  type WorktreeCIStatus,
} from '../../../src/shared/worktreeCIStatus.ts'

const HOME = '/Users/me'
const ZERO_TIME = '0001-01-01T00:00:00Z'

/** A rollup element in the shape `gh` emits. Defaults to a passed Actions run. */
function run(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    __typename: 'CheckRun',
    name: 'build',
    workflowName: 'CI',
    status: 'COMPLETED',
    conclusion: 'SUCCESS',
    startedAt: '2026-09-01T10:00:00Z',
    completedAt: '2026-09-01T10:05:00Z',
    detailsUrl: 'https://github.com/o/r/actions/runs/1/job/2',
    ...overrides,
  }
}

function reduce(raws: readonly Record<string, unknown>[]): WorktreeCIStatus | null {
  return reduceCIStatus(raws.map((raw) => decodeCIStatusCheck(raw)!))
}

/** The reduction of a pair in both input orders — an ordering rule must not depend on GitHub's. */
function bothOrders(a: Record<string, unknown>, b: Record<string, unknown>): Array<WorktreeCIStatus | null> {
  return [reduce([a, b]), reduce([b, a])]
}

function view(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 12,
    title: 'Add the dot',
    url: 'https://github.com/o/r/pull/12',
    headRefName: 'feature/dot',
    state: 'OPEN',
    author: { login: 'author' },
    statusCheckRollup: [run()],
    reviews: [],
    ...overrides,
  }
}

const ok = (stdout: string) => ({ status: 0, stdout, stderr: '', timedOut: false })

function tally(raws: readonly Record<string, unknown>[]) {
  return countChecks(raws.map((raw) => decodeCIStatusCheck(raw)!))
}

describe('countChecks', () => {
  it('tallies only the latest attempt of each Actions check, in disjoint buckets', () => {
    const counts = tally([
      run({ name: 'build' }),
      run({ name: 'unit', conclusion: 'CANCELLED', startedAt: '2026-09-01T09:00:00Z' }),
      run({ name: 'unit' }),
      run({ name: 'lint', conclusion: 'FAILURE' }),
      run({ name: 'e2e', status: 'IN_PROGRESS', conclusion: null }),
      run({ __typename: 'StatusContext', conclusion: 'FAILURE' }),
    ])

    expect(counts).toEqual({ passed: 2, running: 1, failed: 1, total: 4 })
  })
})

describe('decodeReviewRequest', () => {
  it('names a user by login and a team by slug', () => {
    expect(decodeReviewRequest({ __typename: 'User', login: 'alice' })).toEqual({ name: 'alice', team: false })
    expect(decodeReviewRequest({ __typename: 'Team', name: 'Core Team', slug: 'core' })).toEqual({ name: 'core', team: true })
  })

  it('falls back to a name when there is neither login nor slug, and drops what has none of the three', () => {
    expect(decodeReviewRequest({ name: 'Core Team' })).toEqual({ name: 'Core Team', team: true })
    expect(decodeReviewRequest({ login: '' })).toBeNull()
    expect(decodeReviewRequest({ __typename: 'User' })).toBeNull()
    expect(decodeReviewRequest('alice')).toBeNull()
    expect(decodeReviewRequest(null)).toBeNull()
  })
})

describe('reviewersOf', () => {
  const review = (login: string, state: string, submittedAt: string): PullRequestReview => ({ author: { login }, state, submittedAt })

  it('keeps each reviewer at their latest opinionated verdict', () => {
    const poll = polled({
      reviews: [
        review('alice', 'CHANGES_REQUESTED', '2026-09-01T10:00:00Z'),
        review('alice', 'APPROVED', '2026-09-02T10:00:00Z'),
        review('bob', 'COMMENTED', '2026-09-03T10:00:00Z'),
      ],
    })

    expect(reviewersOf(poll)).toEqual([{ login: 'alice', state: 'APPROVED' }])
  })

  it('appends whoever is still being waited on', () => {
    const poll = polled({ reviews: [review('alice', 'APPROVED', '2026-09-01T10:00:00Z')], reviewRequests: ['bob'], teamRequests: ['core'] })

    expect(reviewersOf(poll)).toEqual([
      { login: 'alice', state: 'APPROVED' },
      { login: 'bob', state: 'PENDING' },
      { login: 'core', state: 'PENDING' },
    ])
  })

  // A re-request after a review puts the same login in both lists, and the old review keeps its
  // state. The request is newer, so the reviewer is waited on again and appears once.
  it('shows a re-requested reviewer once, as pending', () => {
    const poll = polled({
      reviews: [review('Alice', 'APPROVED', '2026-09-01T10:00:00Z'), review('bob', 'APPROVED', '2026-09-01T10:00:00Z')],
      reviewRequests: ['alice'],
    })

    expect(reviewersOf(poll)).toEqual([
      { login: 'bob', state: 'APPROVED' },
      { login: 'alice', state: 'PENDING' },
    ])
  })

  it('shows a re-requested change request as pending', () => {
    const poll = polled({ reviews: [review('Alice', 'CHANGES_REQUESTED', '2026-09-01T10:00:00Z')], reviewRequests: ['alice'] })

    expect(reviewersOf(poll)).toEqual([{ login: 'alice', state: 'PENDING' }])
  })

  // A team slug can equal a user's login; asking the team asks nobody in particular.
  it('keeps a verdict when only a team of the same name is requested', () => {
    const poll = polled({ reviews: [review('core', 'APPROVED', '2026-09-01T10:00:00Z')], teamRequests: ['core'] })

    expect(reviewersOf(poll)).toEqual([
      { login: 'core', state: 'APPROVED' },
      { login: 'core', state: 'PENDING' },
    ])
  })

  it('drops a ghost reviewer rather than naming an empty login', () => {
    const poll = polled({ reviews: [{ author: null, state: 'APPROVED', submittedAt: '2026-09-01T10:00:00Z' }] })

    expect(reviewersOf(poll)).toEqual([])
  })
})

describe('reduceCIStatus', () => {
  const earlier = '2026-09-01T10:00:00Z'
  const later = '2026-09-01T10:30:00Z'
  const inProgress = { status: 'IN_PROGRESS', conclusion: null }

  // Each pair is reduced in both input orders: no rule may depend on GitHub's order.
  it.each([
    ['every check succeeds', run(), run({ name: 'lint' }), 'passed'],
    ['any check is in progress', run(), run({ name: 'lint', ...inProgress }), 'running'],
    ['any check fails', run(), run({ name: 'lint', conclusion: 'FAILURE' }), 'failed'],
    ['failed wins over running', run(inProgress), run({ name: 'lint', conclusion: 'FAILURE' }), 'failed'],
    ['a later success supersedes a cancelled attempt', run({ conclusion: 'CANCELLED', startedAt: earlier }), run({ startedAt: later }), 'passed'],
    ['a later failure supersedes a success', run({ startedAt: earlier }), run({ conclusion: 'FAILURE', startedAt: later }), 'failed'],
    ['a running re-run supersedes an earlier failure', run({ conclusion: 'FAILURE', startedAt: earlier }), run({ ...inProgress, startedAt: later }), 'running'],
    ['the same job name in two workflows stays two checks', run({ workflowName: 'CI', conclusion: 'FAILURE', startedAt: earlier }), run({ workflowName: 'Lint', startedAt: later }), 'failed'],
    ['attempts key on the name and workflow pair, not a joined string', run({ name: 'a/b', workflowName: 'c', conclusion: 'FAILURE', startedAt: earlier }), run({ name: 'a', workflowName: 'b/c', startedAt: later }), 'failed'],
    ['a startedAt tie breaks against the failed attempt', run({ conclusion: 'CANCELLED', startedAt: earlier }), run({ startedAt: earlier }), 'passed'],
    ['a tie between non-failing attempts breaks toward the unfinished one', run({ startedAt: earlier }), run({ ...inProgress, startedAt: earlier }), 'running'],
    ['a queued attempt with no start time is the newest', run({ startedAt: later }), run({ status: 'QUEUED', conclusion: null, startedAt: null }), 'running'],
    // gh marshals an unset start time as Go's zero time, not null.
    ["a queued attempt at Go's zero time is the newest", run(), run({ status: 'QUEUED', conclusion: '', startedAt: ZERO_TIME }), 'running'],
    ['an attempt cancelled before it started is the oldest', run({ startedAt: earlier }), run({ conclusion: 'CANCELLED', startedAt: null }), 'passed'],
    ['checks with no name are all kept', run({ name: null, conclusion: 'FAILURE', startedAt: earlier }), run({ name: null, startedAt: later }), 'failed'],
    ['checks with an empty name are all kept', run({ name: '', conclusion: 'FAILURE', startedAt: earlier }), run({ name: '', startedAt: later }), 'failed'],
  ])('%s', (_name, a, b, expected) => {
    expect(bothOrders(a, b)).toEqual([expected, expected])
  })

  it.each<[Record<string, unknown>, WorktreeCIStatus]>([
    ...['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE', 'ACTION_REQUIRED', 'CANCELLED', 'STALE'].map((conclusion): [Record<string, unknown>, WorktreeCIStatus] => [{ conclusion }, 'failed']),
    // Fail-open: a new benign conclusion must not turn every dot red.
    ...['SUCCESS', 'NEUTRAL', 'SKIPPED', 'SOMETHING_NEW'].map((conclusion): [Record<string, unknown>, WorktreeCIStatus] => [{ conclusion }, 'passed']),
    // Fail-cautious: a run that cannot be read as finished must not show green.
    [{ status: 'SOMETHING_NEW', conclusion: 'FAILURE' }, 'running'],
    [{ status: null, conclusion: 'SUCCESS' }, 'running'],
    [{ status: undefined }, 'running'],
  ])('reads a run with %j as %s', (overrides, expected) => {
    expect(reduce([run(overrides)])).toBe(expected)
  })

  it('counts only GitHub Actions runs', () => {
    const others = [
      { __typename: 'StatusContext', context: 'travis', state: 'FAILURE' },
      run({ __typename: 'StatusContext', conclusion: 'FAILURE' }),
      run({ name: 'codecov', workflowName: '', conclusion: 'FAILURE' }),
      run({ workflowName: null, conclusion: 'FAILURE' }),
    ]
    expect(reduce(others)).toBeNull()
    expect(reduce([...others, run()])).toBe('passed')
  })

  it('keeps the attempt already seen on an exact three-way tie', () => {
    const first = decodeCIStatusCheck(run({ conclusion: 'FAILURE' }))!
    const second = decodeCIStatusCheck(run({ conclusion: 'TIMED_OUT' }))!
    expect(latestAttempts([first, second])).toEqual([first])
    expect(latestAttempts([second, first])).toEqual([second])
  })
})

describe('parseCIPoll', () => {
  it('parses a gh pr view object', () => {
    const review = { author: { login: 'reviewer' }, state: 'APPROVED', submittedAt: '2026-09-01T11:00:00Z', body: '' }
    const raw = view({ reviews: [review], isDraft: true, reviewRequests: [{ __typename: 'User', login: 'pending' }] })
    expect(parseCIPoll(JSON.stringify(raw))).toEqual({
      pullRequest: {
        number: 12,
        title: 'Add the dot',
        url: 'https://github.com/o/r/pull/12',
        headRefName: 'feature/dot',
        state: 'OPEN',
        isDraft: true,
        author: { login: 'author' },
      },
      ciStatus: 'passed',
      reviews: [{ author: { login: 'reviewer' }, state: 'APPROVED', submittedAt: '2026-09-01T11:00:00Z' }],
      reviewRequests: [{ name: 'pending', team: false }],
      checkCounts: { passed: 1, running: 0, failed: 0, total: 1 },
    })
  })

  it('parses the attempt key fields from the keys gh really emits', () => {
    expect(decodeCIStatusCheck(run({ name: 'test (ubuntu)', workflowName: 'Tests', status: 'IN_PROGRESS', conclusion: '' }))).toEqual({
      typename: 'CheckRun',
      name: 'test (ubuntu)',
      workflowName: 'Tests',
      status: 'IN_PROGRESS',
      conclusion: '',
      startedAt: '2026-09-01T10:00:00Z',
    })
  })

  it("reads Go's zero time, an empty or a missing start as not started", () => {
    expect(startTimestamp(decodeCIStatusCheck(run({ startedAt: ZERO_TIME }))!)).toBeNull()
    expect(startTimestamp(decodeCIStatusCheck(run({ startedAt: '' }))!)).toBeNull()
    expect(startTimestamp(decodeCIStatusCheck(run({ startedAt: undefined }))!)).toBeNull()
  })

  it('gives a merged or closed PR no dot, however its rollup reads', () => {
    const failing = [run({ conclusion: 'FAILURE' })]
    expect(parseCIPoll(JSON.stringify(view({ state: 'MERGED', statusCheckRollup: failing })))).toMatchObject({ ciStatus: null, pullRequest: { state: 'MERGED' } })
    expect(parseCIPoll(JSON.stringify(view({ state: 'CLOSED', statusCheckRollup: failing })))).toMatchObject({ ciStatus: null, pullRequest: { state: 'CLOSED' } })
  })

  it('gives an open PR with no Actions checks no dot', () => {
    expect(parseCIPoll(JSON.stringify(view({ statusCheckRollup: [{ __typename: 'StatusContext', context: 'x', state: 'SUCCESS' }] })))?.ciStatus).toBeNull()
    expect(parseCIPoll(JSON.stringify(view({ statusCheckRollup: [] })))?.ciStatus).toBeNull()
  })

  it('skips one bad rollup element', () => {
    expect(parseCIPoll(JSON.stringify(view({ statusCheckRollup: [run({ name: 5, conclusion: 'FAILURE' }), run()] })))?.ciStatus).toBe('passed')
  })

  it('is null for malformed output', () => {
    expect(parseCIPoll('not json')).toBeNull()
    expect(parseCIPoll('[]')).toBeNull()
    expect(parseCIPoll(JSON.stringify(view({ number: 'twelve' })))).toBeNull()
  })

  it('is null when the rollup is missing, null or not an array, so a bad read is not "no checks"', () => {
    const { statusCheckRollup: _rollup, ...noRollup } = view()
    expect(parseCIPoll(JSON.stringify(noRollup))).toBeNull()
    expect(parseCIPoll(JSON.stringify(view({ statusCheckRollup: null })))).toBeNull()
    expect(parseCIPoll(JSON.stringify(view({ statusCheckRollup: { nodes: [] } })))).toBeNull()
  })

  it('is null when reviews is present but not an array, and reads a missing or null reviews as none', () => {
    expect(parseCIPoll(JSON.stringify(view({ reviews: 'nope' })))).toBeNull()
    const { reviews: _reviews, ...noReviews } = view()
    expect(parseCIPoll(JSON.stringify(noReviews))?.reviews).toEqual([])
    expect(parseCIPoll(JSON.stringify(view({ reviews: null })))?.reviews).toEqual([])
  })

  it('slices past rc-file chatter around the object', () => {
    expect(parseCIPoll(`motd\n${JSON.stringify(view())}\n`)?.pullRequest.number).toBe(12)
  })
})

describe('classifyCIPoll', () => {
  it('is null for a non-zero exit, a launch failure or a timeout, even with good stdout', () => {
    const stdout = JSON.stringify(view())
    expect(classifyCIPoll({ status: 1, stdout, stderr: 'boom', timedOut: false })).toBeNull()
    expect(classifyCIPoll({ status: null, stdout, stderr: '', timedOut: false })).toBeNull()
    expect(classifyCIPoll({ status: null, stdout, stderr: '', timedOut: true })).toBeNull()
    expect(classifyCIPoll(ok(stdout))?.ciStatus).toBe('passed')
  })
})

function review(login: string | null, state: string, submittedAt: string): PullRequestReview {
  return { author: login === null ? null : { login }, state, submittedAt }
}

function polled(options: { author?: string | null; state?: WorktreePullRequestState; reviews?: PullRequestReview[]; reviewRequests?: string[]; teamRequests?: string[] } = {}): WorktreeCIPoll {
  const author = options.author === undefined ? 'someone' : options.author
  return {
    pullRequest: { number: 1, title: 't', url: 'u', headRefName: 'b', state: options.state ?? 'OPEN', isDraft: false, author: author === null ? null : { login: author } },
    ciStatus: null,
    reviews: options.reviews ?? [],
    reviewRequests: [
      ...(options.reviewRequests ?? []).map((name) => ({ name, team: false })),
      ...(options.teamRequests ?? []).map((name) => ({ name, team: true })),
    ],
    checkCounts: countChecks([]),
  }
}

const T1 = '2026-09-01T10:00:00Z'
const T2 = '2026-09-01T11:00:00Z'
const T3 = '2026-09-01T12:00:00Z'

describe('pullRequestApproval', () => {
  const approved = review('me', 'APPROVED', T1)

  it.each([
    ['my latest review approved', polled({ reviews: [approved] }), 'me', 'byViewer'],
    ['only another user approved', polled({ reviews: [review('other', 'APPROVED', T1)] }), 'me', null],
    // New commits and a re-request leave the review APPROVED; only the request says it is stale.
    ['I was re-requested after I approved', polled({ reviews: [approved], reviewRequests: ['other', 'Me'] }), 'mE', null],
    ['only a team named like me is requested', polled({ reviews: [approved], teamRequests: ['me'] }), 'me', 'byViewer'],
    ['someone else is re-requested', polled({ reviews: [approved], reviewRequests: ['other'] }), 'me', 'byViewer'],
    ['the viewer login is unknown', polled({ reviews: [approved] }), null, null],
    ['the login differs only in case', polled({ reviews: [review('Me', 'APPROVED', T1)] }), 'mE', 'byViewer'],
    ['the PR is merged', polled({ state: 'MERGED', reviews: [approved] }), 'me', null],
    ['a ghost also reviewed', polled({ reviews: [review(null, 'CHANGES_REQUESTED', T2), approved] }), 'me', 'byViewer'],
    ['a later comment of mine follows my approval', polled({ reviews: [approved, review('me', 'COMMENTED', T2)] }), 'me', 'byViewer'],
    ['a later change request of mine supersedes it', polled({ reviews: [approved, review('me', 'CHANGES_REQUESTED', T2)] }), 'me', null],
    ['the later change request comes first in the list', polled({ reviews: [review('me', 'CHANGES_REQUESTED', T2), approved] }), 'me', null],
    ['my approval was dismissed', polled({ reviews: [approved, review('me', 'DISMISSED', T2)] }), 'me', null],
    ['another reviewer blocks someone else’s PR I approved', polled({ reviews: [approved, review('b', 'CHANGES_REQUESTED', T2)] }), 'me', 'byViewer'],
  ])('reviewing: %s', (_name, poll, viewer, expected) => {
    expect(pullRequestApproval(poll, viewer)).toBe(expected)
  })

  const mine = (reviews: PullRequestReview[], reviewRequests: string[] = []): WorktreeCIPoll => polled({ author: 'me', reviews, reviewRequests })

  it.each([
    ['another user approved', mine([review('other', 'APPROVED', T1)]), 'ofViewersPullRequest'],
    ['I also approved it myself', mine([approved, review('other', 'APPROVED', T1)]), 'byViewer'],
    ['the author login differs only in case', polled({ author: 'ME', reviews: [review('other', 'APPROVED', T1)] }), 'ofViewersPullRequest'],
    ['someone else wrote it', polled({ author: 'someone', reviews: [review('other', 'APPROVED', T1)] }), null],
    ['the reviewer later requested changes', mine([review('other', 'CHANGES_REQUESTED', T2), review('other', 'APPROVED', T1)]), null],
    ['another reviewer requests changes', mine([review('a', 'APPROVED', T1), review('b', 'CHANGES_REQUESTED', T2)]), null],
    ['the blocking reviewer later approved', mine([review('a', 'APPROVED', T1), review('b', 'CHANGES_REQUESTED', T2), review('b', 'APPROVED', T3)]), 'ofViewersPullRequest'],
    ['the approval was dismissed', mine([review('a', 'APPROVED', T1), review('a', 'DISMISSED', T2)]), null],
    ['the only approver was re-requested', mine([review('A', 'APPROVED', T1)], ['a']), null],
    ['another approver stands beside a re-requested one', mine([review('a', 'APPROVED', T1), review('b', 'APPROVED', T1)], ['a']), 'ofViewersPullRequest'],
    // GitHub keeps blocking on a change request until that reviewer answers again.
    ['a re-requested reviewer’s change request stands', mine([review('a', 'APPROVED', T1), review('b', 'CHANGES_REQUESTED', T2)], ['b']), null],
    ['one approved and another’s review was dismissed', mine([review('a', 'APPROVED', T1), review('b', 'DISMISSED', T2)]), 'ofViewersPullRequest'],
    ['the PR author is a ghost', polled({ author: null, reviews: [review('other', 'APPROVED', T1)] }), null],
    ['the only approver is a ghost', mine([review(null, 'APPROVED', T1)]), null],
    ['it only has comments', mine([review('a', 'COMMENTED', T1)]), null],
  ])('my PR: %s', (_name, poll, expected) => {
    expect(pullRequestApproval(poll, 'me')).toBe(expected)
  })

  it('skips one bad review element', () => {
    const poll = parseCIPoll(JSON.stringify(view({ reviews: [{ author: { login: 'me' }, state: 7, submittedAt: T3 }, { author: { login: 'me' }, state: 'APPROVED', submittedAt: T1 }] })))!
    expect(poll.reviews).toHaveLength(1)
    expect(pullRequestApproval(poll, 'me')).toBe('byViewer')
  })
})

describe('ciViewCommand', () => {
  // `latestReviews` omits a genuine approval on a fork PR, and `pr list` 504s on a large repo.
  it('reads one PR by number, with reviews and never latestReviews', () => {
    expect(ciViewCommand(123, 'ghe')).toBe(
      'ghe pr view 123 --json number,title,url,headRefName,state,isDraft,author,statusCheckRollup,reviews,reviewRequests',
    )
  })
})

function workspace(overrides: Partial<Workspace> & { id: string }): Workspace {
  return makeWorkspace({ parentID: 'repo', ...overrides })
}

function pr(number: number, state: WorktreePullRequestState = 'OPEN'): WorktreePullRequest {
  return { number, title: `PR ${number}`, url: `u${number}`, headRefName: 'b', state, isDraft: false, author: null }
}

describe('buildCIPollItems', () => {
  it('includes only worktrees whose PR is open', () => {
    const list = [workspace({ id: 'a' }), workspace({ id: 'b' }), workspace({ id: 'c' }), workspace({ id: 'd' })]
    const prs: PullRequestMap = { a: pr(1), b: pr(2, 'MERGED'), c: pr(3, 'CLOSED') }
    expect(buildCIPollItems(list, prs, HOME).map((item) => item.id)).toEqual(['a'])
  })

  it.each([
    ['a parentless workspace', workspace({ id: 'a', parentID: null })],
    ['an archived worktree', workspace({ id: 'a', archivedAt: 1 })],
    ['a plain worktree', workspace({ id: 'a', plainWorktree: true })],
  ])('skips %s', (_name, candidate) => {
    expect(buildCIPollItems([candidate], { a: pr(1) }, HOME)).toEqual([])
  })

  it('builds one item per open-PR worktree, with its number, expanded path, remote command and gh', () => {
    const list = [workspace({ id: 'a' }), workspace({ id: 'b', remoteCommand: 'orb -m vm', ghCommand: ' ghe ' })]
    expect(buildCIPollItems(list, { a: pr(1), b: pr(2) }, HOME)).toEqual([
      { id: 'a', number: 1, path: '/Users/me/a', remoteCommand: null, gh: 'gh' },
      { id: 'b', number: 2, path: '/Users/me/b', remoteCommand: 'orb -m vm', gh: 'ghe' },
    ])
  })
})

describe('loginHosts', () => {
  it('covers settled PRs and archived worktrees, and dedupes by gh command', () => {
    const list = [workspace({ id: 'a' }), workspace({ id: 'b', archivedAt: 1 })]
    expect(loginHosts(list, { a: pr(1, 'MERGED'), b: pr(2, 'CLOSED') }, HOME)).toEqual([
      { key: loginHostKey('gh', null), gh: 'gh', remoteCommand: null, path: '/Users/me/a' },
    ])
    expect(loginHosts([workspace({ id: 'b', archivedAt: 1 })], { b: pr(2, 'CLOSED') }, HOME)).toHaveLength(1)
  })

  it('prefers the path of a worktree with an open PR', () => {
    const list = [workspace({ id: 'a' }), workspace({ id: 'b' })]
    expect(loginHosts(list, { a: pr(1, 'MERGED'), b: pr(2) }, HOME).map((host) => host.path)).toEqual(['/Users/me/b'])
  })

  it('skips a plain worktree and a worktree with no PR', () => {
    expect(loginHosts([workspace({ id: 'a', plainWorktree: true }), workspace({ id: 'b' })], { a: pr(1) }, HOME)).toEqual([])
  })

  it('separates gh overrides and skips parentless workspaces', () => {
    const list = [workspace({ id: 'repo', parentID: null }), workspace({ id: 'a' }), workspace({ id: 'b', ghCommand: 'ghe' })]
    const hosts = loginHosts(list, { repo: pr(9), a: pr(1), b: pr(2) }, HOME)
    expect(hosts.map((host) => [host.gh, host.path])).toEqual([
      ['gh', '/Users/me/a'],
      ['ghe', '/Users/me/b'],
    ])
  })

  it('separates a remote workspace from a local one with the same gh', () => {
    const list = [workspace({ id: 'a' }), workspace({ id: 'b', remoteCommand: 'orb -m vm' })]
    const hosts = loginHosts(list, { a: pr(1), b: pr(2) }, HOME)
    expect(hosts.map((host) => host.remoteCommand)).toEqual([null, 'orb -m vm'])
    expect(new Set(hosts.map((host) => host.key)).size).toBe(2)
  })

  it('separates two workspaces with the same remote that differ only in ghCommand', () => {
    const list = [workspace({ id: 'a', remoteCommand: 'orb -m vm' }), workspace({ id: 'b', remoteCommand: 'orb -m vm', ghCommand: 'ghe' })]
    const hosts = loginHosts(list, { a: pr(1), b: pr(2) }, HOME)
    expect(hosts.map((host) => host.key)).toEqual([loginHostKey('gh', 'orb -m vm'), loginHostKey('ghe', 'orb -m vm')])
  })
})

describe('loginHostKey', () => {
  it('does not collide pairs a joined string would', () => {
    expect(loginHostKey('gh x', 'y')).not.toBe(loginHostKey('gh', 'x y'))
    expect(loginHostKey('gh', null)).not.toBe(loginHostKey('gh', 'null'))
    expect(loginHostKey('gh', 'orb')).toBe(loginHostKey('gh', 'orb'))
  })
})

function item(id: string): CIPollItem {
  return { id, number: 1, path: `/p/${id}`, remoteCommand: null, gh: 'gh' }
}

function pollWith(ciStatus: WorktreeCIStatus | null, state: WorktreePullRequestState = 'OPEN', title = 't'): WorktreeCIPoll {
  return { pullRequest: { ...pr(1, state), title }, ciStatus, reviews: [], reviewRequests: [], checkCounts: countChecks([]) }
}

describe('applyPoll', () => {
  it('stops polling a settled PR but keeps its snapshot', () => {
    const merged = pollWith(null, 'MERGED')
    const result = applyPoll({ a: merged }, { a: pollWith('running') }, [item('a'), item('b')])
    expect(result.pollByID).toEqual({ a: merged })
    expect(result.items.map((entry) => entry.id)).toEqual(['b'])
  })

  it('merges over the existing map, keeping entries whose read failed', () => {
    const result = applyPoll({ a: pollWith('passed') }, { a: pollWith('running'), b: pollWith('failed') }, [item('a'), item('b')])
    expect(result.pollByID).toEqual({ a: pollWith('passed'), b: pollWith('failed') })
  })

  it('keeps every item while all results are open', () => {
    const items = [item('a'), item('b')]
    expect(applyPoll({ a: pollWith('passed'), b: pollWith(null) }, {}, items).items).toEqual(items)
  })
})

describe('freshEntries', () => {
  it('accepts a worktree never applied before', () => {
    const result = freshEntries({ a: pollWith('passed') }, 1, new Map())
    expect(result.fresh).toEqual({ a: pollWith('passed') })
    expect(result.appliedGeneration.get('a')).toBe(1)
  })

  it('drops an entry whose token does not beat the one applied to that worktree', () => {
    expect(freshEntries({ a: pollWith('passed') }, 3, new Map([['a', 5]])).fresh).toEqual({})
    expect(freshEntries({ a: pollWith('passed') }, 5, new Map([['a', 5]])).fresh).toEqual({})
  })

  it('keeps the other worktrees when one was superseded', () => {
    const result = freshEntries({ a: pollWith('passed'), b: pollWith('failed') }, 3, new Map([['a', 4]]))
    expect(result.fresh).toEqual({ b: pollWith('failed') })
    expect([...result.appliedGeneration]).toEqual([
      ['a', 4],
      ['b', 3],
    ])
  })
})

describe('dueItems', () => {
  const items = [item('a'), item('b'), item('c')]
  const polls: CIPollMap = { a: pollWith('running'), b: pollWith('passed') }

  it('reads only running worktrees between sweeps', () => {
    expect(dueItems(1, items, polls, 10).map((entry) => entry.id)).toEqual(['a'])
    expect(dueItems(9, items, polls, 10).map((entry) => entry.id)).toEqual(['a'])
  })

  it('sweeps everyone periodically', () => {
    expect(dueItems(10, items, polls, 10)).toEqual(items)
    expect(dueItems(20, items, polls, 10)).toEqual(items)
  })

  it('does not treat a worktree with no poll yet as running', () => {
    expect(dueItems(1, [item('c')], {}, 10)).toEqual([])
  })

  it('does not trap on a zero or negative sweep interval', () => {
    expect(dueItems(1, items, {}, 0)).toEqual(items)
    expect(dueItems(3, items, {}, -2)).toEqual(items)
  })
})

describe('ciPollMapsEqual', () => {
  it('compares entries by content', () => {
    expect(ciPollMapsEqual({ a: pollWith('passed') }, { a: pollWith('passed') })).toBe(true)
    expect(ciPollMapsEqual({ a: pollWith('passed') }, { a: pollWith('running') })).toBe(false)
    expect(ciPollMapsEqual({ a: pollWith('passed') }, { a: pollWith('passed', 'OPEN', 'renamed') })).toBe(false)
    expect(ciPollMapsEqual({ a: pollWith('passed') }, { b: pollWith('passed') })).toBe(false)
    expect(ciPollMapsEqual({}, { a: pollWith('passed') })).toBe(false)
  })
})

describe('viewerLoginFor', () => {
  it('reads the login under the key of the workspace’s own gh and remote', () => {
    const logins = {
      [loginHostKey('gh', null)]: 'me',
      [loginHostKey('gh', 'orb -m dev-vm')]: 'vm-me',
      [loginHostKey('ghe', 'orb -m dev-vm')]: 'vm-enterprise',
    }
    expect(viewerLoginFor(workspace({ id: 'a' }), logins)).toBe('me')
    expect(viewerLoginFor(workspace({ id: 'b', remoteCommand: 'orb -m dev-vm' }), logins)).toBe('vm-me')
    expect(viewerLoginFor(workspace({ id: 'c', remoteCommand: 'orb -m dev-vm', ghCommand: ' ghe ' }), logins)).toBe('vm-enterprise')
  })

  it('is null while the login for the host is unknown, even when another host has one', () => {
    expect(viewerLoginFor(workspace({ id: 'b', remoteCommand: 'orb -m dev-vm' }), { [loginHostKey('gh', null)]: 'me' })).toBeNull()
  })
})

describe('shownPullRequest', () => {
  const discovered = pr(1)
  const poll = (pullRequest: WorktreePullRequest): WorktreeCIPoll => ({ pullRequest, ciStatus: null, reviews: [], reviewRequests: [], checkCounts: countChecks([]) })

  it('prefers the poll over discovery', () => {
    const polledPR = { ...pr(1), title: 'renamed on GitHub' }
    expect(shownPullRequest('a', { a: poll(polledPR) }, { a: discovered })).toEqual(polledPR)
  })

  it('falls back to discovery without a poll, and is null with neither', () => {
    expect(shownPullRequest('a', {}, { a: discovered })).toEqual(discovered)
    expect(shownPullRequest('a', { b: poll(pr(2)) }, { b: pr(2) })).toBeNull()
  })
})
