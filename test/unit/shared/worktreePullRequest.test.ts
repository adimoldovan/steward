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
  PULL_REQUEST_STATE_LABEL,
  shouldRescan,
  workspaceCommandLine,
  worktreePullRequestListCommand,
  type PullRequestRead,
  type WorktreePullRequest,
  type WorktreePullRequestState,
} from '../../../src/shared/worktreePullRequest.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'

function pr(number: number, state: WorktreePullRequestState = 'OPEN'): WorktreePullRequest {
  return { number, title: `PR ${number}`, url: `https://github.com/o/r/pull/${number}`, headRefName: 'feature', state, isDraft: false, author: { login: 'me' } }
}

function raw(number: number, state = 'OPEN', extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { number, title: `PR ${number}`, url: `https://github.com/o/r/pull/${number}`, headRefName: 'feature', state, author: { login: 'me' }, ...extra }
}

const ok = (stdout: string) => ({ status: 0, stdout, stderr: '', timedOut: false })

describe('parseWorktreePullRequests', () => {
  it('parses a pull request list', () => {
    expect(parseWorktreePullRequests(JSON.stringify([raw(7)]))?.values).toEqual([pr(7)])
  })

  it('parses each state', () => {
    const decoded = parseWorktreePullRequests(JSON.stringify([raw(1, 'OPEN'), raw(2, 'MERGED'), raw(3, 'CLOSED')]))
    expect(decoded?.values.map((value) => value.state)).toEqual(['OPEN', 'MERGED', 'CLOSED'])
  })

  it('decodes an empty array to an empty list', () => {
    expect(parseWorktreePullRequests('[]')).toEqual({ values: [], total: 0 })
  })

  it('returns null for malformed output', () => {
    expect(parseWorktreePullRequests('not json')).toBeNull()
    expect(parseWorktreePullRequests('{"number": 1}')).toBeNull()
  })

  it('reads through rc chatter printed around the array', () => {
    expect(parseWorktreePullRequests(`Last login: today\n${JSON.stringify([raw(7)])}\n`)?.values).toEqual([pr(7)])
  })

  it('skips an element with an unknown state and keeps the rest', () => {
    expect(parseWorktreePullRequests(JSON.stringify([raw(1, 'DRAFTED'), raw(2)]))?.values).toEqual([pr(2)])
  })

  it('skips one bad element and keeps the rest', () => {
    expect(parseWorktreePullRequests(JSON.stringify([raw(1, 'OPEN', { number: 'one' }), raw(2)]))?.values).toEqual([pr(2)])
  })

  it('skips an element missing a required key', () => {
    const { headRefName: _dropped, ...missing } = raw(1)
    expect(parseWorktreePullRequests(JSON.stringify([missing, raw(2)]))?.values).toEqual([pr(2)])
  })

  it('parses draftness, and reads a missing or non-boolean isDraft as not a draft', () => {
    const decoded = parseWorktreePullRequests(
      JSON.stringify([raw(1, 'OPEN', { isDraft: true }), raw(2), raw(3, 'OPEN', { isDraft: 'yes' })]),
    )
    expect(decoded?.values.map((value) => value.isDraft)).toEqual([true, false, false])
  })

  // Unlike every other field: draftness only tints a line in the hover sheet, and failing the
  // element over it would take the whole PR line off the row.
  it('keeps an element whose isDraft is malformed', () => {
    expect(parseWorktreePullRequests(JSON.stringify([raw(1, 'OPEN', { isDraft: {} })]))?.values.map((value) => value.number)).toEqual([1])
  })

  it('parses an author, including a ghost author as null', () => {
    const decoded = parseWorktreePullRequests(JSON.stringify([raw(1), raw(2, 'OPEN', { author: null })]))
    expect(decoded?.values.map((value) => value.author)).toEqual([{ login: 'me' }, null])
  })

  it('skips an element whose author is present but malformed', () => {
    expect(parseWorktreePullRequests(JSON.stringify([raw(1, 'OPEN', { author: { name: 'x' } }), raw(2)]))?.values).toEqual([pr(2)])
  })
})

describe('bestPullRequest', () => {
  it('picks a single pull request', () => {
    expect(bestPullRequest([pr(3, 'CLOSED')])).toEqual(pr(3, 'CLOSED'))
  })

  it('returns null for no pull requests', () => {
    expect(bestPullRequest([])).toBeNull()
  })

  it('prefers an open PR over a newer closed or merged one, in either order', () => {
    expect(bestPullRequest([pr(9, 'OPEN'), pr(10, 'CLOSED')])?.number).toBe(9)
    expect(bestPullRequest([pr(10, 'MERGED'), pr(9, 'OPEN')])?.number).toBe(9)
  })

  it('prefers the highest number among open PRs, numerically, in either order', () => {
    expect(bestPullRequest([pr(9), pr(10)])?.number).toBe(10)
    expect(bestPullRequest([pr(10), pr(9)])?.number).toBe(10)
  })

  it('prefers the highest number among non-open PRs, numerically, in either order', () => {
    expect(bestPullRequest([pr(9, 'MERGED'), pr(10, 'CLOSED')])?.number).toBe(10)
    expect(bestPullRequest([pr(10, 'CLOSED'), pr(9, 'MERGED')])?.number).toBe(10)
  })
})

describe('worktreePullRequestListCommand', () => {
  it('pins the scope and the fields, with no --repo', () => {
    const command = worktreePullRequestListCommand('feature/x')
    expect(command).toBe("gh pr list --state all --head 'feature/x' --json number,title,url,headRefName,state,isDraft,author --limit 100")
    expect(command).not.toContain('--repo')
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
  it('reads a non-zero status as failed, even with a parseable empty array', () => {
    expect(classifyWorktreePullRequests({ status: 1, stdout: '[]', stderr: 'boom', timedOut: false })).toEqual({ type: 'failed' })
  })

  it('reads a launch failure and a timeout as failed, even with a parseable empty array', () => {
    expect(classifyWorktreePullRequests({ status: null, stdout: '[]', stderr: '', timedOut: false })).toEqual({ type: 'failed' })
    expect(classifyWorktreePullRequests({ status: null, stdout: '[]', stderr: '', timedOut: true })).toEqual({ type: 'failed' })
  })

  it('reads an empty array as absent', () => {
    expect(classifyWorktreePullRequests(ok('[]'))).toEqual({ type: 'absent' })
  })

  it('reads unparseable output as failed, never as no PR', () => {
    expect(classifyWorktreePullRequests(ok('gh: something went wrong'))).toEqual({ type: 'failed' })
  })

  it('returns the best pull request when found', () => {
    expect(classifyWorktreePullRequests(ok(JSON.stringify([raw(9), raw(10, 'CLOSED')])))).toEqual({ type: 'found', pullRequest: pr(9) })
  })

  it('reads a non-empty array whose every element fails to decode as failed, not absent', () => {
    expect(classifyWorktreePullRequests(ok(JSON.stringify([raw(1, 'DRAFTED'), { nope: true }])))).toEqual({ type: 'failed' })
  })

  it('still finds the good element when only some fail to decode', () => {
    expect(classifyWorktreePullRequests(ok(JSON.stringify([raw(1, 'DRAFTED'), raw(2)])))).toEqual({ type: 'found', pullRequest: pr(2) })
  })
})

describe('shouldRescan', () => {
  it('reads never scanned as stale', () => {
    expect(shouldRescan(undefined, 'main', 1_000, 60_000)).toBe(true)
  })

  it('reads within the window as fresh', () => {
    expect(shouldRescan({ branch: 'main', at: 1_000 }, 'main', 60_999, 60_000)).toBe(false)
  })

  it('reads exactly at the threshold as stale', () => {
    expect(shouldRescan({ branch: 'main', at: 1_000 }, 'main', 61_000, 60_000)).toBe(true)
  })

  it('reads a branch change as stale even when recent', () => {
    expect(shouldRescan({ branch: 'main', at: 1_000 }, 'other', 1_000, 60_000)).toBe(true)
  })

  it('reads a zero threshold as always stale', () => {
    expect(shouldRescan({ branch: 'main', at: 1_000 }, 'main', 1_000, 0)).toBe(true)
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
  function workspace(overrides: Partial<Workspace> & { id: string }): Workspace {
    return {
      name: overrides.id, path: `~/${overrides.id}`, parentID: null, group: null, archivedAt: null, plainWorktree: false,
      claudeCommand: null, remoteCommand: null, ghCommand: null, browserURL: null, workStatus: null, parked: false, autoPullOnActivate: null, issuesEnabled: null, issueSource: null, fizzyBoardID: null, pullRequestsEnabled: null, pullRequestsFilter: null, commands: null, ...overrides,
    }
  }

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

describe('PULL_REQUEST_STATE_LABEL', () => {
  it('names every state, the open one included', () => {
    expect(PULL_REQUEST_STATE_LABEL).toEqual({ OPEN: 'Open', MERGED: 'Merged', CLOSED: 'Closed' })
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
  it('markdownLink names the repo and the number', () => {
    expect(pullRequestMarkdownLink({ number: 2, url: 'https://github.com/adimoldovan/steward/pull/2' })).toBe(
      '[steward#2](https://github.com/adimoldovan/steward/pull/2)',
    )
  })

  it('markdownLink names the upstream repo of a fork PR, from the URL, not the origin', () => {
    expect(pullRequestMarkdownLink({ number: 481, url: 'https://github.com/upstream-org/project/pull/481' })).toBe(
      '[project#481](https://github.com/upstream-org/project/pull/481)',
    )
  })

  it('markdownLink falls back to the bare number when the URL has no pull tail', () => {
    expect(pullRequestMarkdownLink({ number: 7, url: 'https://example.com/elsewhere' })).toBe('[#7](https://example.com/elsewhere)')
  })
})
