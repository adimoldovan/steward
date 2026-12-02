import { describe, expect, it } from 'vitest'
import {
  bestPullRequest,
  classifyWorktreePullRequests,
  liveWorktreeIDs,
  mergePullRequestReads,
  parseWorktreePullRequests,
  pullRequestBadgeLabel,
  pullRequestMapsEqual,
  pullRequestMarkdownLink,
  shouldRescan,
  workspaceCommandLine,
  worktreePullRequestListCommand,
  type PullRequestRead,
  type WorktreePullRequest,
  type WorktreePullRequestState,
} from '../../../src/shared/worktreePullRequest.ts'
import { workspace } from '../helpers/workspace.ts'

function pr(number: number, state: WorktreePullRequestState = 'OPEN'): WorktreePullRequest {
  return { number, title: `PR ${number}`, url: `https://github.com/o/r/pull/${number}`, headRefName: 'feature', state, isDraft: false, author: { login: 'me' } }
}

function raw(number: number, state = 'OPEN', extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { number, title: `PR ${number}`, url: `https://github.com/o/r/pull/${number}`, headRefName: 'feature', state, author: { login: 'me' }, ...extra }
}

const ok = (stdout: string) => ({ status: 0, stdout, stderr: '', timedOut: false })

describe('parseWorktreePullRequests', () => {
  it('parses each state', () => {
    expect(parseWorktreePullRequests(JSON.stringify([raw(1, 'OPEN'), raw(2, 'MERGED'), raw(3, 'CLOSED')]))?.values).toEqual([
      pr(1, 'OPEN'),
      pr(2, 'MERGED'),
      pr(3, 'CLOSED'),
    ])
  })

  it('returns null for malformed output', () => {
    expect(parseWorktreePullRequests('not json')).toBeNull()
    expect(parseWorktreePullRequests('{"number": 1}')).toBeNull()
  })

  it('reads through rc chatter printed around the array', () => {
    expect(parseWorktreePullRequests(`Last login: today\n${JSON.stringify([raw(7)])}\n`)?.values).toEqual([pr(7)])
  })

  it.each([
    ['an element with an unknown state', raw(1, 'DRAFTED')],
    ['one bad element', raw(1, 'OPEN', { number: 'one' })],
    ['an element missing a required key', raw(1, 'OPEN', { headRefName: undefined })],
    ['an element whose author is present but malformed', raw(1, 'OPEN', { author: { name: 'x' } })],
  ])('skips %s and keeps the rest', (_name, bad) => {
    expect(parseWorktreePullRequests(JSON.stringify([bad, raw(2)]))?.values).toEqual([pr(2)])
  })

  // Unlike every other field, a malformed isDraft keeps the element: draftness only tints a line in
  // the hover sheet, and failing the element over it would take the whole PR line off the row.
  it('parses draftness, and reads a missing or non-boolean isDraft as not a draft', () => {
    const decoded = parseWorktreePullRequests(
      JSON.stringify([raw(1, 'OPEN', { isDraft: true }), raw(2), raw(3, 'OPEN', { isDraft: 'yes' })]),
    )
    expect(decoded?.values.map((value) => value.isDraft)).toEqual([true, false, false])
  })

  it('parses an author, including a ghost author as null', () => {
    const decoded = parseWorktreePullRequests(JSON.stringify([raw(1), raw(2, 'OPEN', { author: null })]))
    expect(decoded?.values.map((value) => value.author)).toEqual([{ login: 'me' }, null])
  })
})

describe('bestPullRequest', () => {
  it.each([
    [[pr(9, 'OPEN'), pr(10, 'CLOSED')], 9],
    [[pr(10, 'MERGED'), pr(9, 'OPEN')], 9],
    [[pr(9), pr(10)], 10],
    [[pr(10), pr(9)], 10],
    [[pr(9, 'MERGED'), pr(10, 'CLOSED')], 10],
    [[pr(10, 'CLOSED'), pr(9, 'MERGED')], 10],
  ])('picks from %j the PR numbered %i', (prs, expected) => {
    expect(bestPullRequest(prs)?.number).toBe(expected)
  })
})

describe('worktreePullRequestListCommand', () => {
  it('lists PRs of every state for the branch, with no --repo', () => {
    expect(worktreePullRequestListCommand('feature/x')).toBe(
      "gh pr list --state all --head 'feature/x' --json number,title,url,headRefName,state,isDraft,author --limit 100",
    )
  })

  it('quotes the branch', () => {
    expect(worktreePullRequestListCommand("a b'; echo x")).toContain("--head 'a b'\\''; echo x' ")
  })

  it('uses the given gh override in place of gh, not as a prefix', () => {
    const command = worktreePullRequestListCommand('main', 'ghe')
    expect(command.startsWith('ghe pr list ')).toBe(true)
    expect(command).not.toContain('gh pr list')
  })
})

describe('workspaceCommandLine', () => {
  const command = 'gh pr list'

  it('leaves the command bare with no remote command', () => {
    expect(workspaceCommandLine(command, null, '/Users/me/OrbStack/vm/srv/app')).toBe(command)
  })

  it('roots the command in the VM path for a bridge path', () => {
    expect(workspaceCommandLine(command, 'orb -m vm', '/Users/me/OrbStack/vm/srv/app')).toBe(
      "orb -m vm sh -c 'cd '\\''/srv/app'\\'' && exec gh pr list'",
    )
  })

  it('falls back to a plain prefix when the path is not a bridge path', () => {
    expect(workspaceCommandLine(command, 'orb -m vm', '/Users/me/code/app')).toBe('orb -m vm gh pr list')
  })
})

describe('classifyWorktreePullRequests', () => {
  it.each([
    ['a non-zero status', { status: 1, stdout: '[]', stderr: 'boom', timedOut: false }],
    ['a launch failure', { status: null, stdout: '[]', stderr: '', timedOut: false }],
    ['a timeout', { status: null, stdout: '[]', stderr: '', timedOut: true }],
    ['unparseable output', ok('gh: something went wrong')],
    // Every element bad means a changed schema, not every PR closed.
    ['an array whose every element fails to decode', ok(JSON.stringify([raw(1, 'DRAFTED'), { nope: true }]))],
  ])('reads %s as failed', (_name, result) => {
    expect(classifyWorktreePullRequests(result)).toEqual({ type: 'failed' })
  })

  it('reads an empty array as absent', () => {
    expect(classifyWorktreePullRequests(ok('[]'))).toEqual({ type: 'absent' })
  })

  it('returns the best decodable pull request when found', () => {
    expect(classifyWorktreePullRequests(ok(JSON.stringify([raw(1, 'DRAFTED'), raw(9), raw(10, 'CLOSED')])))).toEqual({
      type: 'found',
      pullRequest: pr(9),
    })
  })
})

describe('shouldRescan', () => {
  const stamp = { branch: 'main', at: 1_000 }

  it.each([
    ['never scanned as stale', undefined, 'main', 1_000, 60_000, true],
    ['within the window as fresh', stamp, 'main', 60_999, 60_000, false],
    ['exactly at the threshold as stale', stamp, 'main', 61_000, 60_000, true],
    ['a branch change as stale even when recent', stamp, 'other', 1_000, 60_000, true],
    ['a zero threshold as always stale', stamp, 'main', 1_000, 0, true],
  ])('reads %s', (_name, last, branch, now, thresholdMs, expected) => {
    expect(shouldRescan(last, branch, now, thresholdMs)).toBe(expected)
  })
})

describe('mergePullRequestReads', () => {
  it('applies each result kind: found sets, absent clears, failed keeps, and only definitive reads are scanned', () => {
    const results = new Map<string, PullRequestRead>([
      ['found', { type: 'found', pullRequest: pr(2) }],
      ['absent', { type: 'absent' }],
      ['failed', { type: 'failed' }],
    ])
    const merged = mergePullRequestReads({ absent: pr(1), failed: pr(3) }, new Set(['found', 'absent', 'failed']), results)
    expect(merged.next).toEqual({ found: pr(2), failed: pr(3) })
    expect([...merged.scanned].sort()).toEqual(['absent', 'found'])
  })

  it('drops removed worktrees, carried or freshly read', () => {
    const results = new Map<string, PullRequestRead>([['gone2', { type: 'found', pullRequest: pr(2) }]])
    const merged = mergePullRequestReads({ gone: pr(1), kept: pr(3) }, new Set(['kept']), results)
    expect(merged.next).toEqual({ kept: pr(3) })
    expect(merged.scanned.size).toBe(0)
  })
})

describe('liveWorktreeIDs', () => {
  it('covers every git-backed worktree and excludes the repo, plain and archived worktrees', () => {
    const ids = liveWorktreeIDs([
      workspace({ id: 'repo' }),
      workspace({ id: 'live', parentID: 'repo' }),
      workspace({ id: 'plain', parentID: 'repo', plainWorktree: true }),
      workspace({ id: 'archived', parentID: 'repo', archivedAt: 1 }),
    ])
    expect([...ids]).toEqual(['live'])
  })
})

// The detector republishes only when this says the map changed, so a field it ignores is a field
// the sidebar never sees move.
describe('pullRequestMapsEqual', () => {
  it('sees a PR leaving draft', () => {
    expect(pullRequestMapsEqual({ a: pr(1) }, { a: { ...pr(1), isDraft: true } })).toBe(false)
  })

  it('sees an unchanged map as unchanged', () => {
    expect(pullRequestMapsEqual({ a: pr(1) }, { a: pr(1) })).toBe(true)
  })
})

describe('pullRequestBadgeLabel', () => {
  it('badgeLabel is nil for open, Merged and Closed for the settled states', () => {
    expect(pullRequestBadgeLabel('OPEN')).toBeNull()
    expect(pullRequestBadgeLabel('MERGED')).toBe('Merged')
    expect(pullRequestBadgeLabel('CLOSED')).toBe('Closed')
  })
})

describe('pullRequestMarkdownLink', () => {
  it.each([
    [
      'names the upstream repo of a fork PR, from the URL, not the origin',
      481,
      'https://github.com/upstream-org/project/pull/481',
      '[project#481](https://github.com/upstream-org/project/pull/481)',
    ],
    ['falls back to the bare number when the URL has no pull tail', 7, 'https://example.com/elsewhere', '[#7](https://example.com/elsewhere)'],
  ])('markdownLink %s', (_name, number, url, expected) => {
    expect(pullRequestMarkdownLink({ number, url })).toBe(expected)
  })
})
