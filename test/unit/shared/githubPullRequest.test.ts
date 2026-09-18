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

/** Port of `GitHubPullRequestsParserTests` and `GitHubPullRequestTests` (survey §2, §3, §6, §7, §8). */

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

  it('searchCommand carries no @me term of its own', () => {
    expect(searchCommand('bugfix')).not.toContain('@me')
  })

  it.each([
    ['involvedCommand', involvedCommand],
    ['allCommand', allCommand],
    ['reviewRequestedCommand', reviewRequestedCommand],
  ])('%s swaps in an overridden gh token', (_name, builder) => {
    expect(builder('ghe').startsWith('ghe pr list')).toBe(true)
  })

  describe('primaryCommand', () => {
    it("'all' selects allCommand", () => {
      expect(primaryCommand('all')).toBe(allCommand())
    })

    it("'mine' selects involvedCommand", () => {
      expect(primaryCommand('mine')).toBe(involvedCommand())
    })

    it("'noPullRequests' defensively falls back to involvedCommand", () => {
      expect(primaryCommand('noPullRequests')).toBe(involvedCommand())
    })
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

  it('decodes a null author to null, not a drop (a ghost/deleted GitHub user)', () => {
    const raw = { number: 1, title: 'T', url: 'https://x/1', author: null, isDraft: false, updatedAt: '2026-07-01T16:11:01Z' }
    expect(decodeGitHubPullRequest(raw)?.author).toBeNull()
  })

  it('decodes a missing author key to null too', () => {
    const raw = { number: 1, title: 'T', url: 'https://x/1', isDraft: false, updatedAt: '2026-07-01T16:11:01Z' }
    expect(decodeGitHubPullRequest(raw)?.author).toBeNull()
  })

  it('drops an element whose present author is malformed', () => {
    const raw = { number: 1, title: 'T', url: 'https://x/1', author: { notLogin: 'x' }, isDraft: false, updatedAt: '2026-07-01T16:11:01Z' }
    expect(decodeGitHubPullRequest(raw)).toBeNull()
  })

  it('drops an element with an empty url', () => {
    expect(decodeGitHubPullRequest({ ...pr(), url: '' })).toBeNull()
  })

  it('drops an element missing a required key', () => {
    const raw = { number: 1, title: 'T', url: 'https://x/1', author: null, updatedAt: '2026-07-01T16:11:01Z' }
    expect(decodeGitHubPullRequest(raw)).toBeNull()
  })

  it('rejects a malformed top-level element', () => {
    expect(decodeGitHubPullRequest('nope')).toBeNull()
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

  // P7-R9: unlike issues, an array where every element fails to decode is `unavailable`, never an
  // empty list — an all-bad payload must not read as "this repo has no open pull requests".
  it('P7-R9: reports unavailable, not an empty list, when every element is poisoned', () => {
    const stdout = JSON.stringify([{ number: 1, title: 'T', url: '', author: null, isDraft: false, updatedAt: 'x' }])
    expect(decodeGitHubPullRequestsResult(outcome({ stdout }), TIMEOUT_MS)).toEqual({
      status: 'unavailable',
      message: "Couldn't read the pull requests gh returned.",
    })
  })

  it('launch failure', () => {
    expect(decodeGitHubPullRequestsResult(outcome({ status: null, timedOut: false }), TIMEOUT_MS)).toEqual({
      status: 'unavailable',
      message: "Couldn't run gh. Is the GitHub CLI installed?",
    })
  })

  it('timeout, interpolating the timeout constant', () => {
    expect(decodeGitHubPullRequestsResult(outcome({ status: null, timedOut: true }), TIMEOUT_MS)).toEqual({
      status: 'unavailable',
      message: "gh didn't respond within 30 seconds.",
    })
  })

  it('non-zero exit with readable stderr uses that first line verbatim', () => {
    expect(decodeGitHubPullRequestsResult(outcome({ status: 1, stderr: 'HTTP 401: Bad credentials\n' }), TIMEOUT_MS)).toEqual({
      status: 'unavailable',
      message: 'HTTP 401: Bad credentials',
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

  // The deterministic tie-break: three PRs sharing a timestamp sort by number descending, proving
  // an exact order rather than merely "some stable order".
  it('tie-breaks equal updatedAt by number descending', () => {
    const same = '2026-07-01T16:11:01Z'
    const one = pr({ number: 1, url: 'https://x/1', updatedAt: same })
    const two = pr({ number: 2, url: 'https://x/2', updatedAt: same })
    const three = pr({ number: 3, url: 'https://x/3', updatedAt: same })
    expect(mergePullRequests([one, two, three], []).map((p) => p.number)).toEqual([3, 2, 1])
  })

  // F1: 1/2/3 can't tell numeric from string order apart — string-descending happens to agree with
  // numeric-descending there. 9/10/100 disagree: numeric descending is [100, 10, 9], but a string
  // compare (`"10"` sorts before `"100"`, which sorts before `"9"`) gives [10, 100, 9]. A fixture
  // that can't distinguish the two proves nothing about which one the code does.
  it('tie-breaks numerically, not lexicographically — pinned with 9/10/100 where the two orders disagree', () => {
    const same = '2026-07-01T16:11:01Z'
    const nine = pr({ number: 9, url: 'https://x/9', updatedAt: same })
    const ten = pr({ number: 10, url: 'https://x/10', updatedAt: same })
    const hundred = pr({ number: 100, url: 'https://x/100', updatedAt: same })
    expect(mergePullRequests([nine, ten, hundred], []).map((p) => p.number)).toEqual([100, 10, 9])
  })

  it('reuses the same dedup/sort with an empty reviewRequested list (the New Worktree sheet search path)', () => {
    const a = pr({ number: 1, url: 'https://x/1' })
    expect(mergePullRequests([a], [])).toEqual([{ ...a, reviewRequested: false }])
  })
})
