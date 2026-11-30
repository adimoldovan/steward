import { describe, expect, it } from 'vitest'
import {
  allCommand,
  decodeGitHubPullRequest,
  decodeGitHubPullRequestsResult,
  involvedCommand,
  mergePullRequests,
  primaryCommand,
  reviewRequestedCommand,
  searchCommand,
  type GitHubPullRequest,
} from '../../../src/shared/githubPullRequest.ts'
import type { GhCliOutcome } from '../../../src/shared/githubCliResult.ts'

/** Port of `GitHubPullRequestsParserTests` and `GitHubPullRequestTests`. */

function outcome(overrides: Partial<GhCliOutcome> = {}): GhCliOutcome {
  return { status: 0, stdout: '', stderr: '', timedOut: false, ...overrides }
}

const TIMEOUT_MS = 30_000
const JSON_FIELDS = 'number,title,url,author,isDraft,updatedAt'

function pr(overrides: Partial<GitHubPullRequest> = {}): GitHubPullRequest {
  return {
    number: 1,
    title: 'Title',
    url: 'https://github.com/a/b/pull/1',
    author: { login: 'adi' },
    isDraft: false,
    updatedAt: '2026-07-01T16:11:01Z',
    reviewRequested: false,
    ...overrides,
  }
}

describe('command builders', () => {
  it('involvedCommand: gh pr list --state open, single-quoted involves:@me search, verbatim json fields, limit 100', () => {
    expect(involvedCommand()).toBe(`gh pr list --state open --search 'involves:@me' --json ${JSON_FIELDS} --limit 100`)
  })

  it('reviewRequestedCommand: same shape with review-requested:@me', () => {
    expect(reviewRequestedCommand()).toBe(`gh pr list --state open --search 'review-requested:@me' --json ${JSON_FIELDS} --limit 100`)
  })

  it('allCommand: no --search at all', () => {
    const command = allCommand()
    expect(command).toBe(`gh pr list --state open --json ${JSON_FIELDS} --limit 100`)
    expect(command).not.toContain('--search')
    expect(command).not.toContain('involves:@me')
  })

  it('searchCommand: single-quotes arbitrary user input, pinned to the exact POSIX escape', () => {
    expect(searchCommand('a"; echo hi')).toBe(`gh pr list --state open --search 'a"; echo hi' --json ${JSON_FIELDS} --limit 100`)
    expect(searchCommand("it's")).toBe(`gh pr list --state open --search 'it'\\''s' --json ${JSON_FIELDS} --limit 100`)
  })

  it.each([
    ['involvedCommand', involvedCommand],
    ['allCommand', allCommand],
    ['reviewRequestedCommand', reviewRequestedCommand],
  ])('%s swaps in an overridden gh token', (_name, builder) => {
    expect(builder('ghe').startsWith('ghe pr list')).toBe(true)
  })

  it.each([
    ["'all' selects allCommand", 'all', allCommand],
    ["'mine' selects involvedCommand", 'mine', involvedCommand],
    ["'noPullRequests' defensively falls back to involvedCommand", 'noPullRequests', involvedCommand],
  ] as const)('primaryCommand: %s', (_name, filter, builder) => {
    expect(primaryCommand(filter)).toBe(builder())
  })
})

describe('decodeGitHubPullRequest', () => {
  it('decodes every field, including reviewRequested defaulting to false', () => {
    const raw = { number: 76, title: 'T', url: 'https://x/76', author: { login: 'adi' }, isDraft: true, updatedAt: '2026-07-01T16:11:01Z' }
    expect(decodeGitHubPullRequest(raw)).toEqual({
      number: 76,
      title: 'T',
      url: 'https://x/76',
      author: { login: 'adi' },
      isDraft: true,
      updatedAt: '2026-07-01T16:11:01Z',
      reviewRequested: false,
    })
  })

  it.each([
    ['a null author to null, not a drop (a ghost/deleted GitHub user)', { author: null }],
    ['a missing author key to null too', {}],
  ])('decodes %s', (_name, authorPart) => {
    const raw = { number: 1, title: 'T', url: 'https://x/1', ...authorPart, isDraft: false, updatedAt: '2026-07-01T16:11:01Z' }
    expect(decodeGitHubPullRequest(raw)?.author).toBeNull()
  })

  it.each([
    ['an element whose present author is malformed', { number: 1, title: 'T', url: 'https://x/1', author: { notLogin: 'x' }, isDraft: false, updatedAt: '2026-07-01T16:11:01Z' }],
    ['an element with an empty url', { ...pr(), url: '' }],
    ['an element missing a required key', { number: 1, title: 'T', url: 'https://x/1', author: null, updatedAt: '2026-07-01T16:11:01Z' }],
    ['a malformed top-level element', 'nope'],
  ])('drops %s', (_name, raw) => {
    expect(decodeGitHubPullRequest(raw)).toBeNull()
  })
})

describe('decodeGitHubPullRequestsResult', () => {
  it('decodes a well-formed array', () => {
    const raw = { number: 1, title: 'T', url: 'https://x/1', author: null, isDraft: false, updatedAt: '2026-07-01T16:11:01Z' }
    const stdout = JSON.stringify([raw])
    expect(decodeGitHubPullRequestsResult(outcome({ stdout }), TIMEOUT_MS)).toEqual({
      status: 'ok',
      value: [{ ...raw, reviewRequested: false }],
    })
  })

  it('decodes a genuinely empty array as ok, not unavailable', () => {
    expect(decodeGitHubPullRequestsResult(outcome({ stdout: '[]' }), TIMEOUT_MS)).toEqual({ status: 'ok', value: [] })
  })

  // Constraint 8: one poisoned element dropped, the good one survives.
  it('drops one poisoned element and keeps the rest', () => {
    const good = { number: 1, title: 'T', url: 'https://x/1', author: null, isDraft: false, updatedAt: '2026-07-01T16:11:01Z' }
    const bad = { ...good, number: 2, url: '' }
    const stdout = JSON.stringify([good, bad])
    expect(decodeGitHubPullRequestsResult(outcome({ stdout }), TIMEOUT_MS)).toEqual({
      status: 'ok',
      value: [{ ...good, reviewRequested: false }],
    })
  })

  // Unlike issues, an array where every element fails to decode is `unavailable`, never an
  // empty list — an all-bad payload must not read as "this repo has no open pull requests".
  it('reports unavailable, not an empty list, when every element is poisoned', () => {
    const stdout = JSON.stringify([{ number: 1, title: 'T', url: '', author: null, isDraft: false, updatedAt: 'x' }])
    expect(decodeGitHubPullRequestsResult(outcome({ stdout }), TIMEOUT_MS)).toEqual({
      status: 'unavailable',
      message: "Couldn't read the pull requests gh returned.",
    })
  })

  it('non-zero exit is a failure even when stdout holds a parseable list', () => {
    expect(decodeGitHubPullRequestsResult(outcome({ status: 1, stdout: '[]', stderr: 'HTTP 502\n' }), TIMEOUT_MS)).toEqual({
      status: 'unavailable',
      message: 'HTTP 502',
    })
  })

  it('non-zero exit with silent stderr uses the pull-request-specific fixed message', () => {
    expect(decodeGitHubPullRequestsResult(outcome({ status: 1, stderr: '' }), TIMEOUT_MS)).toEqual({
      status: 'unavailable',
      message: 'No pull requests available for this workspace.',
    })
  })

  it('exit 0 but unparseable stdout uses the pull-request-specific read-failure message', () => {
    expect(decodeGitHubPullRequestsResult(outcome({ status: 0, stdout: 'nope' }), TIMEOUT_MS)).toEqual({
      status: 'unavailable',
      message: "Couldn't read the pull requests gh returned.",
    })
  })
})

describe('mergePullRequests', () => {
  it('includes a review-only PR and tags it reviewRequested', () => {
    const reviewOnly = pr({ number: 5, url: 'https://x/5' })
    expect(mergePullRequests([], [reviewOnly])).toEqual([{ ...reviewOnly, reviewRequested: true }])
  })

  it('leaves an involved-only PR untagged', () => {
    const involvedOnly = pr({ number: 6, url: 'https://x/6' })
    expect(mergePullRequests([involvedOnly], [])).toEqual([{ ...involvedOnly, reviewRequested: false }])
  })

  it('dedups a PR present in both queries by url, keeping the primary copy of every other field', () => {
    const primaryCopy = pr({ number: 7, url: 'https://x/7', title: 'primary title' })
    const reviewCopy = pr({ number: 7, url: 'https://x/7', title: 'stale review title' })
    expect(mergePullRequests([primaryCopy], [reviewCopy])).toEqual([{ ...primaryCopy, reviewRequested: true }])
  })

  it('sorts newest-first across both inputs', () => {
    const older = pr({ number: 1, url: 'https://x/1', updatedAt: '2026-01-01T00:00:00Z' })
    const newer = pr({ number: 2, url: 'https://x/2', updatedAt: '2026-06-01T00:00:00Z' })
    expect(mergePullRequests([older], [newer]).map((p) => p.number)).toEqual([2, 1])
  })

  // 9/10/100 is where numeric and string order disagree: a string compare gives [10, 100, 9].
  it('tie-breaks numerically, not lexicographically — pinned with 9/10/100 where the two orders disagree', () => {
    const same = '2026-07-01T16:11:01Z'
    const nine = pr({ number: 9, url: 'https://x/9', updatedAt: same })
    const ten = pr({ number: 10, url: 'https://x/10', updatedAt: same })
    const hundred = pr({ number: 100, url: 'https://x/100', updatedAt: same })
    expect(mergePullRequests([nine, ten, hundred], []).map((p) => p.number)).toEqual([100, 10, 9])
  })
})
