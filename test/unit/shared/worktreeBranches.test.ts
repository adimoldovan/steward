import { describe, expect, it } from 'vitest'
import type { Workspace } from '../../../src/shared/workspace.ts'
import {
  branchMapsEqual,
  isBranchRelevantGitPath,
  inScope,
  mergeBranchReads,
  scanTargets,
  unionScopes,
  type BranchRead,
} from '../../../src/shared/worktreeBranches.ts'

function workspace(overrides: Partial<Workspace> & { id: string }): Workspace {
  return {
    id: overrides.id,
    name: overrides.name ?? overrides.id,
    path: overrides.path ?? `~/${overrides.id}`,
    parentID: overrides.parentID ?? null,
    group: overrides.group ?? null,
    archivedAt: overrides.archivedAt ?? null,
    plainWorktree: overrides.plainWorktree ?? false,
    claudeCommand: overrides.claudeCommand ?? null,
    remoteCommand: overrides.remoteCommand ?? null,
    ghCommand: overrides.ghCommand ?? null,
    browserURL: overrides.browserURL ?? null,
    workStatus: overrides.workStatus ?? null,
    parked: false,
    autoPullOnActivate: overrides.autoPullOnActivate ?? null,
    issuesEnabled: overrides.issuesEnabled ?? null,
    issueSource: overrides.issueSource ?? null,
    fizzyBoardID: overrides.fizzyBoardID ?? null,
    pullRequestsEnabled: overrides.pullRequestsEnabled ?? null,
    pullRequestsFilter: overrides.pullRequestsFilter ?? null,
    commands: overrides.commands ?? null,
  }
}

describe('scanTargets', () => {
  it('keeps a git-backed worktree', () => {
    const worktree = workspace({ id: 'w1', parentID: 'repo' })
    expect(scanTargets([worktree])).toEqual([worktree])
  })

  it('drops a plain worktree — it shares a non-git folder and has no branch of its own', () => {
    const plain = workspace({ id: 'w1', parentID: 'repo', plainWorktree: true })
    expect(scanTargets([plain])).toEqual([])
  })

  it('drops an archived worktree — it draws no row, and scanning it would keep the gh chain alive', () => {
    const archived = workspace({ id: 'w1', parentID: 'repo', archivedAt: 1000 })
    expect(scanTargets([archived])).toEqual([])
  })

  it('drops a top-level workspace — it has no parent, so it is not a worktree at all', () => {
    const root = workspace({ id: 'repo' })
    expect(scanTargets([root])).toEqual([])
  })
})

describe('mergeBranchReads', () => {
  const found = (branch: string): BranchRead => ({ type: 'found', branch })
  const absent: BranchRead = { type: 'absent' }
  const failed: BranchRead = { type: 'failed' }

  it('found: sets the entry to the read branch', () => {
    const next = mergeBranchReads({}, new Map([['w1', found('main')]]), new Set(['w1']))
    expect(next).toEqual({ w1: 'main' })
  })

  it('found: overwrites a stale entry with the newly read branch', () => {
    const next = mergeBranchReads({ w1: 'old' }, new Map([['w1', found('new')]]), new Set(['w1']))
    expect(next).toEqual({ w1: 'new' })
  })

  it('absent: clears the entry — git answered, and there is no branch to show', () => {
    const next = mergeBranchReads({ w1: 'main' }, new Map([['w1', absent]]), new Set(['w1']))
    expect(next).toEqual({})
  })

  it('failed: keeps the last-known branch rather than clearing it — stale beats gone', () => {
    const next = mergeBranchReads({ w1: 'main' }, new Map([['w1', failed]]), new Set(['w1']))
    expect(next).toEqual({ w1: 'main' })
  })

  it('failed: produces no entry when there was never one to keep', () => {
    const next = mergeBranchReads({}, new Map([['w1', failed]]), new Set(['w1']))
    expect(next).toEqual({})
  })

  // The three reads together, on ids that share nothing but co-occurring in one tick — the case
  // that shows `absent` clearing and `failed` keeping are actually different rules, not two labels
  // for the same behavior.
  it('folds found, absent and failed correctly in the same tick', () => {
    const current = { w1: 'old-main', w2: 'feature', w3: 'stale' }
    const reads = new Map<string, BranchRead>([
      ['w1', found('new-main')],
      ['w2', absent],
      ['w3', failed],
    ])
    expect(mergeBranchReads(current, reads, new Set(reads.keys()))).toEqual({ w1: 'new-main', w3: 'stale' })
  })

  it('drops an id no longer live — removed or archived since the last tick', () => {
    const current = { w1: 'main', gone: 'orphaned' }
    const next = mergeBranchReads(current, new Map([['w1', found('main')]]), new Set(['w1']))
    expect(next).toEqual({ w1: 'main' })
  })
})

describe('mergeBranchReads over a scoped run', () => {
  const found = (branch: string): BranchRead => ({ type: 'found', branch })

  it('keeps a live, out-of-scope entry exactly as it stands', () => {
    const current = { a1: 'old-a', b1: 'feature-b' }
    const next = mergeBranchReads(current, new Map([['a1', found('new-a')]]), new Set(['a1', 'b1']))
    expect(next).toEqual({ a1: 'new-a', b1: 'feature-b' })
  })

  it('drops an out-of-scope entry that is no longer live', () => {
    const current = { a1: 'old-a', b1: 'feature-b' }
    const next = mergeBranchReads(current, new Map([['a1', found('new-a')]]), new Set(['a1']))
    expect(next).toEqual({ a1: 'new-a' })
  })

  it('adds nothing for a live, out-of-scope id that never had an entry', () => {
    const next = mergeBranchReads({}, new Map(), new Set(['b1']))
    expect(next).toEqual({})
  })
})

describe('unionScopes and inScope', () => {
  it('unions two repo scopes', () => {
    expect(unionScopes(new Set(['a']), new Set(['b', 'a']))).toEqual(new Set(['a', 'b']))
  })

  it("lets 'all' absorb a scope from either side", () => {
    expect(unionScopes('all', new Set(['a']))).toBe('all')
    expect(unionScopes(new Set(['a']), 'all')).toBe('all')
  })

  it('matches a worktree by its parent repo id', () => {
    const worktree = workspace({ id: 'w1', parentID: 'repo' })
    expect(inScope(worktree, new Set(['repo']))).toBe(true)
    expect(inScope(worktree, new Set(['other']))).toBe(false)
    expect(inScope(worktree, 'all')).toBe(true)
  })
})

describe('branchMapsEqual', () => {
  it('is true for two maps with the same entries', () => {
    expect(branchMapsEqual({ w1: 'main', w2: 'feature' }, { w2: 'feature', w1: 'main' })).toBe(true)
  })

  it('is false when a value differs', () => {
    expect(branchMapsEqual({ w1: 'main' }, { w1: 'other' })).toBe(false)
  })

  it('is false when one map has an extra id', () => {
    expect(branchMapsEqual({ w1: 'main' }, { w1: 'main', w2: 'feature' })).toBe(false)
  })

  it('is true for two empty maps', () => {
    expect(branchMapsEqual({}, {})).toBe(true)
  })
})

describe('isBranchRelevantGitPath', () => {
  it('keeps the repo’s own HEAD', () => {
    expect(isBranchRelevantGitPath('HEAD')).toBe(true)
  })

  it('keeps a linked worktree’s HEAD, nested under worktrees/<name>', () => {
    expect(isBranchRelevantGitPath('worktrees/fix-thing/HEAD')).toBe(true)
  })

  it('keeps packed-refs', () => {
    expect(isBranchRelevantGitPath('packed-refs')).toBe(true)
  })

  it('keeps a ref under refs/heads', () => {
    expect(isBranchRelevantGitPath('refs/heads/main')).toBe(true)
  })

  // Plausibly-under-.git paths, not an unrelated string — FETCH_HEAD and an object path are the
  // two named as the churn this filter exists to drop.
  it('rejects FETCH_HEAD', () => {
    expect(isBranchRelevantGitPath('FETCH_HEAD')).toBe(false)
  })

  it('rejects an object store path', () => {
    expect(isBranchRelevantGitPath('objects/4b/825dc642cb6eb9a060e54bf8d69288fbee4904')).toBe(false)
  })

  it('rejects the index', () => {
    expect(isBranchRelevantGitPath('index')).toBe(false)
  })

  // Deliberate, not a gap: logs/HEAD's basename is HEAD, so it passes — the no-op-publish skip
  // upstream of this filter makes that free.
  it('lets logs/HEAD slip through, on purpose', () => {
    expect(isBranchRelevantGitPath('logs/HEAD')).toBe(true)
  })

  it('rejects the rest of logs/, which does not share HEAD’s basename', () => {
    expect(isBranchRelevantGitPath('logs/refs/remotes/origin/main')).toBe(false)
  })
})
