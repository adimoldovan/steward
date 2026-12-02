import { describe, expect, it } from 'vitest'
import {
  decodeMyPullRequestsSections,
  decodeMyPullRequestsQuery,
  decodeSectionResult,
  sectionCommand,
  sectionBrowseURL,
  sectionSearch,
} from '../../../src/shared/myPullRequests.ts'

function node(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 7, title: 'Fix', url: 'https://github.com/o/r/pull/7', isDraft: false, state: 'OPEN',
    updatedAt: '2026-11-04T00:00:00Z', closedAt: null,
    author: { login: 'ann', avatarUrl: 'https://avatars.githubusercontent.com/u/1?s=40' },
    repository: { nameWithOwner: 'o/r', owner: { __typename: 'Organization', avatarUrl: 'https://avatars.githubusercontent.com/u/2?s=40' } },
    reviewRequests: { nodes: [{ requestedReviewer: { combinedSlug: 'o/qa' } }, { requestedReviewer: { login: 'bob' } }] },
    commits: { nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE', contexts: {
      checkRunCount: 4, checkRunCountsByState: [{ state: 'SUCCESS', count: 2 }, { state: 'SKIPPED', count: 1 }, { state: 'FAILURE', count: 1 }],
      statusContextCount: 1, statusContextCountsByState: [{ state: 'SUCCESS', count: 1 }],
    } } } }] },
    ...overrides,
  }
}

const ok = (result: unknown) => ({ status: 0, stdout: JSON.stringify({ data: { result } }), stderr: '', timedOut: false })
const section = (nodes: unknown[], issueCount = nodes.length) => ({ issueCount, nodes })

describe('my pull requests', () => {
  it('splits explicit and team review requests, and sorts only the first two sections', () => {
    const query = { created: 'created', review: 'updated', excludedOwners: [] } as const
    expect(sectionSearch('created', query)).toBe('is:pr is:open archived:false author:@me sort:created-desc')
    expect(sectionSearch('review', query)).toContain('user-review-requested:@me sort:updated-desc')
    expect(sectionSearch('team', { created: 'created', review: 'created', excludedOwners: [] })).toBe(
      'is:pr is:open archived:false review-requested:@me -user-review-requested:@me sort:updated-desc',
    )
    expect(sectionBrowseURL('created', query)).toBe(
      'https://github.com/pulls?q=is%3Apr%20is%3Aopen%20archived%3Afalse%20author%3A%40me%20sort%3Acreated-desc',
    )
  })

  it('leaves the excluded owners out of every section', () => {
    const query = { created: 'updated', review: 'updated', excludedOwners: ['acme', 'ann'] } as const
    expect(sectionSearch('closed', query)).toBe('is:pr is:closed archived:false involves:@me -org:acme -org:ann sort:updated-desc')
    expect(decodeURIComponent(sectionBrowseURL('team', query))).toContain('-org:acme -org:ann sort:updated-desc')
  })

  it('only takes the two known sorts and GitHub logins from the renderer', () => {
    expect(decodeMyPullRequestsQuery({ created: 'created', review: "x'; echo", excludedOwners: ['acme', 'a-b_c', "x'; echo", 'x" y', '-lead', 7] })).toEqual({
      created: 'created',
      review: 'updated',
      excludedOwners: ['acme', 'a-b_c'],
    })
    expect(decodeMyPullRequestsQuery(null)).toEqual({ created: 'updated', review: 'updated', excludedOwners: [] })
    expect(decodeMyPullRequestsQuery({ excludedOwners: 'acme' }).excludedOwners).toEqual([])
    expect(sectionCommand('created', { created: 'updated', review: 'updated', excludedOwners: [] })).toMatch(
      /^gh api graphql -f query='query \{ result: search\(type: ISSUE, first: 20,/,
    )
  })

  it('asks for the opinionated reviews and for the users asked to review', () => {
    const command = sectionCommand('created', { created: 'updated', review: 'updated', excludedOwners: [] })
    expect(command).toContain('reviews(last: 50, states: [APPROVED, CHANGES_REQUESTED, DISMISSED]) { nodes { state submittedAt author { login } } }')
    expect(command).toContain('... on User { login }')
  })

  it('reads only the sections asked for, and all four when the answer names none', () => {
    expect(decodeMyPullRequestsSections(['review', 'nope', 'created'])).toEqual(['created', 'review'])
    expect(decodeMyPullRequestsSections('review')).toEqual(['created', 'review', 'team', 'closed'])
    expect(decodeMyPullRequestsSections([])).toEqual(['created', 'review', 'team', 'closed'])
  })

  it('reads the verdict and its reviewers from each reviewer\'s latest review', () => {
    const review = (reviews: [string | null, string][], asked: string[] = []) => {
      const overrides = {
        reviews: { nodes: reviews.map(([login, state], index) => ({ state, submittedAt: `2026-11-0${index + 1}T00:00:00Z`, author: login === null ? null : { login } })) },
        reviewRequests: { nodes: asked.map((login) => ({ requestedReviewer: { login } })) },
      }
      const result = decodeSectionResult('created', ok(section([node(overrides)])), 1000)
      if (result.status !== 'ok') throw new Error('unavailable')
      const { reviewDecision, reviewers } = result.value.items[0]!
      return [reviewDecision, reviewers]
    }
    expect(review([])).toEqual([null, []])
    expect(review([['ann', 'APPROVED'], ['Bob', 'APPROVED']])).toEqual(['APPROVED', ['ann', 'Bob']])
    expect(review([['ann', 'APPROVED'], ['bob', 'CHANGES_REQUESTED']])).toEqual(['CHANGES_REQUESTED', ['bob']])
    expect(review([['bob', 'CHANGES_REQUESTED'], ['bob', 'APPROVED']])).toEqual(['APPROVED', ['bob']])
    expect(review([['ann', 'APPROVED'], ['ann', 'DISMISSED']])).toEqual([null, []])
    expect(review([['ann', 'APPROVED'], ['bob', 'APPROVED']], ['Ann'])).toEqual(['APPROVED', ['bob']])
    expect(review([['ann', 'CHANGES_REQUESTED']], ['ann'])).toEqual(['CHANGES_REQUESTED', ['ann']])
    expect(review([['ann', 'APPROVED']], ['ann'])).toEqual([null, []])
    expect(review([['ann', 'APPROVED'], ['bob', 'CHANGES_REQUESTED'], ['bob', 'DISMISSED']])).toEqual(['APPROVED', ['ann']])
    expect(review([[null, 'APPROVED']])).toEqual([null, []])
    expect(review([['ann', 'APPROVED'], ['ann', 'COMMENTED']])).toEqual(['APPROVED', ['ann']])
  })

  it('decodes review state, team requests and check counts', () => {
    const result = decodeSectionResult('created', ok(section([node()], 25)), 1000)
    expect(result.status).toBe('ok')
    if (result.status !== 'ok') return
    expect(result.value.total).toBe(25)
    expect(result.value.items[0]).toMatchObject({
      repository: 'o/r', author: 'ann', reviewDecision: null, teams: ['o/qa'],
      checks: { state: 'failure', passed: 4, total: 5 },
    })
  })

  it('reads the author and owner avatars and the owner kind, and drops an avatar that is not https', () => {
    const read = (overrides: Record<string, unknown>) => {
      const result = decodeSectionResult('created', ok(section([node(overrides)])), 1000)
      if (result.status !== 'ok') throw new Error('unavailable')
      const { authorAvatar, ownerAvatar, ownerIsUser } = result.value.items[0]!
      return [authorAvatar, ownerAvatar, ownerIsUser]
    }
    expect(read({})).toEqual(['https://avatars.githubusercontent.com/u/1?s=40', 'https://avatars.githubusercontent.com/u/2?s=40', false])
    expect(read({ author: null, repository: { nameWithOwner: 'o/r', owner: { __typename: 'User', avatarUrl: 'javascript:alert(1)' } } }))
      .toEqual([null, null, true])
  })

  it('orders the closed section by close date and keeps ten', () => {
    const closed = Array.from({ length: 12 }, (_, index) =>
      node({ number: index, state: 'MERGED', closedAt: `2026-10-${String(10 + index).padStart(2, '0')}T00:00:00Z` }),
    )
    const result = decodeSectionResult('closed', ok(section([...closed.filter((_, i) => i % 2 === 0), ...closed.filter((_, i) => i % 2 === 1)], 40)), 1000)
    if (result.status !== 'ok') throw new Error('unavailable')
    expect(result.value.items.map((pr) => pr.number)).toEqual([11, 10, 9, 8, 7, 6, 5, 4, 3, 2])
  })

  it('reports a failed or malformed answer as unavailable, not as empty', () => {
    expect(decodeSectionResult('team', { status: 1, stdout: '', stderr: 'HTTP 502\n', timedOut: false }, 1000)).toEqual({ status: 'unavailable', message: 'HTTP 502' })
    expect(decodeSectionResult('team', ok(null), 1000).status).toBe('unavailable')
  })
})
