import { describe, expect, it } from 'vitest'
import type { Workspace } from '../../../src/shared/workspace.ts'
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
  ciStatusOf,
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
  it('splits the latest attempts into three disjoint buckets that sum to the total', () => {
    const counts = tally([
      run({ name: 'build' }),
      run({ name: 'unit' }),
      run({ name: 'lint', conclusion: 'FAILURE' }),
      run({ name: 'e2e', status: 'IN_PROGRESS', conclusion: null }),
    ])

    expect(counts).toEqual({ passed: 2, running: 1, failed: 1, total: 4 })
    expect(counts.passed + counts.running + counts.failed).toBe(counts.total)
  })

  it('counts only the surviving attempt of a superseded pair', () => {
    const counts = tally([
      run({ conclusion: 'CANCELLED', startedAt: '2026-09-01T10:00:00Z' }),
      run({ startedAt: '2026-09-01T11:00:00Z' }),
    ])

    expect(counts).toEqual({ passed: 1, running: 0, failed: 0, total: 1 })
  })

  it('ignores everything that is not a GitHub Actions run', () => {
    expect(tally([run({ __typename: 'StatusContext', conclusion: 'FAILURE' }), run({ workflowName: '' })])).toEqual({
      passed: 0,
      running: 0,
      failed: 0,
      total: 0,
    })
  })

  // `reduceCIStatus` is now `ciStatusOf(countChecks(…))`, so comparing the two would compare an
  // expression with itself. These are the literal answers the old `some(isFailure)` /
  // `some(isRunning)` reduction gave for each mix.
  it.each([
    [[], null],
    [[run()], 'passed'],
    [[run({ conclusion: 'FAILURE' })], 'failed'],
    [[run({ status: 'IN_PROGRESS', conclusion: null })], 'running'],
    [[run({ name: 'a' }), run({ name: 'b', status: 'QUEUED', conclusion: null })], 'running'],
    [[run({ name: 'a' }), run({ name: 'b', conclusion: 'FAILURE' }), run({ name: 'c', status: 'QUEUED', conclusion: null })], 'failed'],
    [[run({ __typename: 'StatusContext' })], null],
  ] as const)('reads %# as the dot it always was', (mix, expected) => {
    expect(ciStatusOf(tally([...mix]))).toBe(expected)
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

describe('reduceCIStatus — precedence', () => {
  it('is passed when every check succeeds', () => {
    expect(reduce([run(), run({ name: 'lint' })])).toBe('passed')
  })

  it('is running when any check is in progress', () => {
    expect(bothOrders(run(), run({ name: 'lint', status: 'IN_PROGRESS', conclusion: null }))).toEqual(['running', 'running'])
  })

  it('is failed when any check fails', () => {
    expect(bothOrders(run(), run({ name: 'lint', conclusion: 'FAILURE' }))).toEqual(['failed', 'failed'])
  })

  it('failed wins over running', () => {
    expect(bothOrders(run({ status: 'IN_PROGRESS', conclusion: null }), run({ name: 'lint', conclusion: 'FAILURE' }))).toEqual(['failed', 'failed'])
  })

  it('fails on exactly the six failing conclusions', () => {
    for (const conclusion of ['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE', 'ACTION_REQUIRED', 'CANCELLED', 'STALE']) {
      expect(reduce([run({ conclusion })]), conclusion).toBe('failed')
    }
    for (const conclusion of ['SUCCESS', 'NEUTRAL', 'SKIPPED']) {
      expect(reduce([run({ conclusion })]), conclusion).toBe('passed')
    }
  })

  it('passes an unrecognised conclusion on a completed run', () => {
    expect(reduce([run({ conclusion: 'SOMETHING_NEW' })])).toBe('passed')
  })

  it('reads an unrecognised or missing status as running', () => {
    expect(reduce([run({ status: 'SOMETHING_NEW', conclusion: 'FAILURE' })])).toBe('running')
    expect(reduce([run({ status: null, conclusion: 'SUCCESS' })])).toBe('running')
    const { status: _status, ...noStatus } = run()
    expect(reduce([noStatus])).toBe('running')
  })
})

describe('reduceCIStatus — GitHub Actions only', () => {
  it('ignores a legacy StatusContext', () => {
    expect(reduce([{ __typename: 'StatusContext', context: 'travis', state: 'FAILURE' }])).toBeNull()
    expect(reduce([run({ __typename: 'StatusContext', conclusion: 'FAILURE' })])).toBeNull()
  })

  it('ignores a check run with no workflow name', () => {
    expect(reduce([run({ workflowName: '', conclusion: 'FAILURE' })])).toBeNull()
    expect(reduce([run({ workflowName: null, conclusion: 'FAILURE' })])).toBeNull()
  })

  it('counts only Actions among mixed providers', () => {
    expect(
      reduce([
        { __typename: 'StatusContext', context: 'travis', state: 'FAILURE' },
        run({ name: 'codecov', workflowName: '', conclusion: 'FAILURE' }),
        run(),
      ]),
    ).toBe('passed')
  })

  it('is null for an empty rollup', () => {
    expect(reduce([])).toBeNull()
  })
})

describe('reduceCIStatus — superseded attempts', () => {
  const earlier = '2026-09-01T10:00:00Z'
  const later = '2026-09-01T10:30:00Z'

  it('ignores a cancelled attempt superseded by a later success', () => {
    expect(bothOrders(run({ conclusion: 'CANCELLED', startedAt: earlier }), run({ startedAt: later }))).toEqual(['passed', 'passed'])
  })

  it('keeps the latest attempt when it fails', () => {
    expect(bothOrders(run({ startedAt: earlier }), run({ conclusion: 'FAILURE', startedAt: later }))).toEqual(['failed', 'failed'])
  })

  it('keeps the same job name across different workflows as separate checks', () => {
    expect(bothOrders(run({ workflowName: 'CI', conclusion: 'FAILURE', startedAt: earlier }), run({ workflowName: 'Lint', startedAt: later }))).toEqual([
      'failed',
      'failed',
    ])
  })

  it('keys attempts on the name and workflow pair, not on a joined string', () => {
    expect(
      bothOrders(
        run({ name: 'a/b', workflowName: 'c', conclusion: 'FAILURE', startedAt: earlier }),
        run({ name: 'a', workflowName: 'b/c', startedAt: later }),
      ),
    ).toEqual(['failed', 'failed'])
  })

  it('lets a running re-run supersede an earlier failure', () => {
    expect(bothOrders(run({ conclusion: 'FAILURE', startedAt: earlier }), run({ status: 'IN_PROGRESS', conclusion: null, startedAt: later }))).toEqual([
      'running',
      'running',
    ])
  })

  it('breaks a startedAt tie against the failed attempt', () => {
    expect(bothOrders(run({ conclusion: 'CANCELLED', startedAt: earlier }), run({ startedAt: earlier }))).toEqual(['passed', 'passed'])
  })

  it('breaks a tie between non-failing attempts toward the unfinished one', () => {
    expect(bothOrders(run({ startedAt: earlier }), run({ status: 'IN_PROGRESS', conclusion: null, startedAt: earlier }))).toEqual(['running', 'running'])
  })

  it('treats a queued attempt with no start time as the newest', () => {
    expect(bothOrders(run({ startedAt: later }), run({ status: 'QUEUED', conclusion: null, startedAt: null }))).toEqual(['running', 'running'])
  })

  it('treats an attempt cancelled before it started as the oldest', () => {
    expect(bothOrders(run({ startedAt: earlier }), run({ conclusion: 'CANCELLED', startedAt: null }))).toEqual(['passed', 'passed'])
  })

  it('keeps every check missing the attempt name', () => {
    expect(bothOrders(run({ name: null, conclusion: 'FAILURE', startedAt: earlier }), run({ name: null, startedAt: later }))).toEqual(['failed', 'failed'])
    expect(bothOrders(run({ name: '', conclusion: 'FAILURE', startedAt: earlier }), run({ name: '', startedAt: later }))).toEqual(['failed', 'failed'])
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

  it("reads Go's zero time as an attempt that has not started", () => {
    expect(startTimestamp(decodeCIStatusCheck(run({ startedAt: ZERO_TIME }))!)).toBeNull()
    expect(startTimestamp(decodeCIStatusCheck(run({ startedAt: '' }))!)).toBeNull()
    const { startedAt: _startedAt, ...noStart } = run()
    expect(startTimestamp(decodeCIStatusCheck(noStart)!)).toBeNull()
    // A queued re-run gh reports with the zero time must still supersede the run that passed.
    expect(bothOrders(run(), run({ status: 'QUEUED', conclusion: '', startedAt: ZERO_TIME }))).toEqual(['running', 'running'])
  })

  it('carries the title on the polled pull request', () => {
    expect(parseCIPoll(JSON.stringify(view({ title: 'Fresher title' })))?.pullRequest.title).toBe('Fresher title')
  })

  it('carries the author on the polled pull request, and a ghost as null', () => {
    expect(parseCIPoll(JSON.stringify(view()))?.pullRequest.author).toEqual({ login: 'author' })
    expect(parseCIPoll(JSON.stringify(view({ author: null })))?.pullRequest.author).toBeNull()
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

describe('pullRequestApproval — approved by the viewer', () => {
  it('is byViewer when my latest review approved', () => {
    expect(pullRequestApproval(polled({ reviews: [review('me', 'APPROVED', T1)] }), 'me')).toBe('byViewer')
  })

  it('is null when only another user approved', () => {
    expect(pullRequestApproval(polled({ reviews: [review('other', 'APPROVED', T1)] }), 'me')).toBeNull()
  })

  it('is null when my latest review requested changes', () => {
    expect(pullRequestApproval(polled({ reviews: [review('me', 'APPROVED', T1), review('me', 'CHANGES_REQUESTED', T2)] }), 'me')).toBeNull()
  })

  // New commits and a re-request leave the review APPROVED; only the request says it is stale.
  it('is null when my review was re-requested after I approved', () => {
    expect(pullRequestApproval(polled({ reviews: [review('me', 'APPROVED', T1)], reviewRequests: ['other', 'Me'] }), 'mE')).toBeNull()
  })

  it('is byViewer when only a team named like me is requested', () => {
    expect(pullRequestApproval(polled({ reviews: [review('me', 'APPROVED', T1)], teamRequests: ['me'] }), 'me')).toBe('byViewer')
  })

  it('is byViewer when someone else is the one re-requested', () => {
    expect(pullRequestApproval(polled({ reviews: [review('me', 'APPROVED', T1)], reviewRequests: ['other'] }), 'me')).toBe('byViewer')
  })

  it('is null while the viewer login is unknown', () => {
    expect(pullRequestApproval(polled({ reviews: [review('me', 'APPROVED', T1)] }), null)).toBeNull()
  })

  it('matches the login case-insensitively', () => {
    expect(pullRequestApproval(polled({ reviews: [review('Me', 'APPROVED', T1)] }), 'mE')).toBe('byViewer')
  })

  it('is null once merged', () => {
    expect(pullRequestApproval(polled({ state: 'MERGED', reviews: [review('me', 'APPROVED', T1)] }), 'me')).toBeNull()
  })

  it('is null when gh returned no reviews field', () => {
    const { reviews: _reviews, ...noReviews } = view()
    expect(pullRequestApproval(parseCIPoll(JSON.stringify(noReviews))!, 'me')).toBeNull()
  })

  it('skips one bad review element', () => {
    const poll = parseCIPoll(JSON.stringify(view({ reviews: [{ author: { login: 'me' }, state: 7, submittedAt: T3 }, { author: { login: 'me' }, state: 'APPROVED', submittedAt: T1 }] })))!
    expect(poll.reviews).toHaveLength(1)
    expect(pullRequestApproval(poll, 'me')).toBe('byViewer')
  })

  it('is harmless for a review whose author is a ghost', () => {
    expect(pullRequestApproval(polled({ reviews: [review(null, 'CHANGES_REQUESTED', T2), review('me', 'APPROVED', T1)] }), 'me')).toBe('byViewer')
  })

  it('is byViewer when my approval shares the history with another comment', () => {
    expect(pullRequestApproval(polled({ reviews: [review('other', 'COMMENTED', T2), review('me', 'APPROVED', T1)] }), 'me')).toBe('byViewer')
  })

  it('is byViewer when a later comment of mine follows my approval', () => {
    expect(pullRequestApproval(polled({ reviews: [review('me', 'APPROVED', T1), review('me', 'COMMENTED', T2)] }), 'me')).toBe('byViewer')
  })

  it('is null when my approval is superseded by a later changes-requested, in either input order', () => {
    expect(pullRequestApproval(polled({ reviews: [review('me', 'APPROVED', T1), review('me', 'CHANGES_REQUESTED', T2)] }), 'me')).toBeNull()
    expect(pullRequestApproval(polled({ reviews: [review('me', 'CHANGES_REQUESTED', T2), review('me', 'APPROVED', T1)] }), 'me')).toBeNull()
  })

  it('is null when my approval was dismissed', () => {
    expect(pullRequestApproval(polled({ reviews: [review('me', 'APPROVED', T1), review('me', 'DISMISSED', T2)] }), 'me')).toBeNull()
  })
})

describe('pullRequestApproval — approval of my pull request', () => {
  it('is ofViewersPullRequest when another user approved my PR', () => {
    expect(pullRequestApproval(polled({ author: 'me', reviews: [review('other', 'APPROVED', T1)] }), 'me')).toBe('ofViewersPullRequest')
  })

  it('takes the review label when I both wrote it and approved it', () => {
    expect(pullRequestApproval(polled({ author: 'me', reviews: [review('me', 'APPROVED', T1), review('other', 'APPROVED', T1)] }), 'me')).toBe('byViewer')
  })

  it('is null when another user approved someone else’s PR', () => {
    expect(pullRequestApproval(polled({ author: 'someone', reviews: [review('other', 'APPROVED', T1)] }), 'me')).toBeNull()
  })

  it('matches the author login case-insensitively', () => {
    expect(pullRequestApproval(polled({ author: 'ME', reviews: [review('other', 'APPROVED', T1)] }), 'me')).toBe('ofViewersPullRequest')
  })

  it('is null when the reviewer later requested changes', () => {
    expect(pullRequestApproval(polled({ author: 'me', reviews: [review('other', 'CHANGES_REQUESTED', T2), review('other', 'APPROVED', T1)] }), 'me')).toBeNull()
  })

  it('is null while another reviewer requests changes', () => {
    expect(pullRequestApproval(polled({ author: 'me', reviews: [review('a', 'APPROVED', T1), review('b', 'CHANGES_REQUESTED', T2)] }), 'me')).toBeNull()
  })

  it('approves once the blocking reviewer approves', () => {
    const reviews = [review('a', 'APPROVED', T1), review('b', 'CHANGES_REQUESTED', T2), review('b', 'APPROVED', T3)]
    expect(pullRequestApproval(polled({ author: 'me', reviews }), 'me')).toBe('ofViewersPullRequest')
  })

  it('is null when the reviewer’s approval was dismissed', () => {
    expect(pullRequestApproval(polled({ author: 'me', reviews: [review('a', 'APPROVED', T1), review('a', 'DISMISSED', T2)] }), 'me')).toBeNull()
  })

  // New commits and a re-request leave the approval APPROVED; only the request says it is stale.
  it('is null when the only approver was re-requested', () => {
    expect(pullRequestApproval(polled({ author: 'me', reviews: [review('A', 'APPROVED', T1)], reviewRequests: ['a'] }), 'me')).toBeNull()
  })

  it('approves when another approver still stands beside a re-requested one', () => {
    const poll = polled({ author: 'me', reviews: [review('a', 'APPROVED', T1), review('b', 'APPROVED', T1)], reviewRequests: ['a'] })
    expect(pullRequestApproval(poll, 'me')).toBe('ofViewersPullRequest')
  })

  // GitHub keeps blocking on a change request until that reviewer answers again.
  it('is null while a re-requested reviewer’s change request stands', () => {
    const poll = polled({ author: 'me', reviews: [review('a', 'APPROVED', T1), review('b', 'CHANGES_REQUESTED', T2)], reviewRequests: ['b'] })
    expect(pullRequestApproval(poll, 'me')).toBeNull()
  })

  it('approves when one reviewer approved and another’s review was dismissed', () => {
    expect(pullRequestApproval(polled({ author: 'me', reviews: [review('a', 'APPROVED', T1), review('b', 'DISMISSED', T2)] }), 'me')).toBe('ofViewersPullRequest')
  })

  it('is byViewer on someone else’s PR while another reviewer blocks it', () => {
    expect(pullRequestApproval(polled({ reviews: [review('me', 'APPROVED', T1), review('b', 'CHANGES_REQUESTED', T2)] }), 'me')).toBe('byViewer')
  })

  it('is null when the PR author is a ghost', () => {
    expect(pullRequestApproval(polled({ author: null, reviews: [review('other', 'APPROVED', T1)] }), 'me')).toBeNull()
  })

  it('is null for my PR once merged', () => {
    expect(pullRequestApproval(polled({ author: 'me', state: 'MERGED', reviews: [review('other', 'APPROVED', T1)] }), 'me')).toBeNull()
  })

  it('is null for my PR while the viewer login is unknown', () => {
    expect(pullRequestApproval(polled({ author: 'me', reviews: [review('other', 'APPROVED', T1)] }), null)).toBeNull()
  })

  it('does not approve from a ghost reviewer', () => {
    expect(pullRequestApproval(polled({ author: 'me', reviews: [review(null, 'APPROVED', T1)] }), 'me')).toBeNull()
  })

  it('is null when my PR only has comments', () => {
    expect(pullRequestApproval(polled({ author: 'me', reviews: [review('a', 'COMMENTED', T1)] }), 'me')).toBeNull()
  })
})

describe('ciViewCommand', () => {
  it('reads one PR by number with the full field list, reviews and never latestReviews', () => {
    const command = ciViewCommand(123)
    expect(command).toBe('gh pr view 123 --json number,title,url,headRefName,state,isDraft,author,statusCheckRollup,reviews,reviewRequests')
    expect(command.split('--json ')[1]!.split(',')).toContain('reviews')
    expect(command).not.toContain('latestReviews')
    expect(command).not.toContain('--repo')
    expect(command).not.toContain('pr list')
  })

  it('uses the given gh tool word in place of gh', () => {
    expect(ciViewCommand(7, 'ghe').startsWith('ghe pr view 7 --json ')).toBe(true)
  })
})

function workspace(overrides: Partial<Workspace> & { id: string }): Workspace {
  return {
    name: overrides.id, path: `~/${overrides.id}`, parentID: 'repo', group: null, archivedAt: null, plainWorktree: false,
    claudeCommand: null, remoteCommand: null, ghCommand: null, browserURL: null, workStatus: null, parked: false, autoPullOnActivate: null, issuesEnabled: null, issueSource: null, fizzyBoardID: null, pullRequestsEnabled: null, pullRequestsFilter: null, commands: null, ...overrides,
  }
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

  it('skips a parentless workspace', () => {
    expect(buildCIPollItems([workspace({ id: 'a', parentID: null })], { a: pr(1) }, HOME)).toEqual([])
  })

  it('skips an archived worktree', () => {
    expect(buildCIPollItems([workspace({ id: 'a', archivedAt: 1 })], { a: pr(1) }, HOME)).toEqual([])
  })

  it('skips a plain worktree', () => {
    expect(buildCIPollItems([workspace({ id: 'a', plainWorktree: true })], { a: pr(1) }, HOME)).toEqual([])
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

  it('is empty between sweeps when nothing is running', () => {
    expect(dueItems(3, items, { a: pollWith('failed') }, 10)).toEqual([])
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
  it('reads the login under the key the detector publishes it under', () => {
    const logins = { [loginHostKey('gh', null)]: 'me', [loginHostKey('gh', 'orb -m dev-vm')]: 'vm-me' }
    expect(viewerLoginFor(workspace({ id: 'a' }), logins)).toBe('me')
    expect(viewerLoginFor(workspace({ id: 'b', remoteCommand: 'orb -m dev-vm' }), logins)).toBe('vm-me')
  })

  it("keys on the workspace's resolved gh command, so two remote workspaces differing only in it never share a login", () => {
    const logins = { [loginHostKey('gh', 'orb -m dev-vm')]: 'vm-me', [loginHostKey('ghe', 'orb -m dev-vm')]: 'vm-enterprise' }
    expect(viewerLoginFor(workspace({ id: 'a', remoteCommand: 'orb -m dev-vm' }), logins)).toBe('vm-me')
    expect(viewerLoginFor(workspace({ id: 'b', remoteCommand: 'orb -m dev-vm', ghCommand: ' ghe ' }), logins)).toBe('vm-enterprise')
  })

  it('is null while the login for the host is unknown, even when another host has one', () => {
    expect(viewerLoginFor(workspace({ id: 'b', remoteCommand: 'orb -m dev-vm' }), { [loginHostKey('gh', null)]: 'me' })).toBeNull()
    expect(viewerLoginFor(workspace({ id: 'a' }), {})).toBeNull()
  })
})

describe('shownPullRequest', () => {
  const discovered = pr(1)
  const poll = (pullRequest: WorktreePullRequest): WorktreeCIPoll => ({ pullRequest, ciStatus: null, reviews: [], reviewRequests: [], checkCounts: countChecks([]) })

  it('prefers the poll over discovery', () => {
    const polledPR = { ...pr(1), title: 'renamed on GitHub' }
    expect(shownPullRequest('a', { a: poll(polledPR) }, { a: discovered })).toEqual(polledPR)
  })

  it('shows a merged poll over a discovered open PR', () => {
    expect(shownPullRequest('a', { a: poll(pr(1, 'MERGED')) }, { a: discovered })?.state).toBe('MERGED')
  })

  it('falls back to discovery without a poll, and is null with neither', () => {
    expect(shownPullRequest('a', {}, { a: discovered })).toEqual(discovered)
    expect(shownPullRequest('a', { b: poll(pr(2)) }, { b: pr(2) })).toBeNull()
  })
})
