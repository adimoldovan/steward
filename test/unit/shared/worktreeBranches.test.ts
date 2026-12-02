import { describe, expect, it } from 'vitest'
import { workspace } from '../helpers/workspace.ts'
import {
  branchMapsEqual,
  isBranchRelevantGitPath,
  inScope,
  mergeBranchReads,
  scanTargets,
  unionScopes,
  type BranchRead,
} from '../../../src/shared/worktreeBranches.ts'

describe('scanTargets', () => {
  it.each([
    ['keeps a git-backed worktree', workspace({ id: 'w1', parentID: 'repo' }), true],
    ['drops a plain worktree — it shares a non-git folder and has no branch of its own', workspace({ id: 'w1', parentID: 'repo', plainWorktree: true }), false],
    ['drops an archived worktree — it draws no row, and scanning it would keep the gh chain alive', workspace({ id: 'w1', parentID: 'repo', archivedAt: 1000 }), false],
    ['drops a top-level workspace — it has no parent, so it is not a worktree at all', workspace({ id: 'repo' }), false],
  ])('%s', (_name, candidate, kept) => {
    expect(scanTargets([candidate])).toEqual(kept ? [candidate] : [])
  })
})

describe('mergeBranchReads', () => {
  // `found` overwrites, `absent` clears (git answered: no branch), `failed` keeps the last-known
  // branch (stale beats gone). A live id with no read was out of scope and keeps its entry; an id
  // that is no longer live is dropped even by a scoped run.
  it('folds each read kind, keeps out-of-scope entries and prunes ids no longer live', () => {
    const current = { w1: 'old-main', w2: 'feature', w3: 'stale', out: 'kept', gone: 'orphaned' }
    const reads = new Map<string, BranchRead>([
      ['w1', { type: 'found', branch: 'new-main' }],
      ['w2', { type: 'absent' }],
      ['w3', { type: 'failed' }],
      ['new', { type: 'failed' }],
    ])
    const live = new Set(['w1', 'w2', 'w3', 'new', 'out'])
    expect(mergeBranchReads(current, reads, live)).toStrictEqual({ w1: 'new-main', w3: 'stale', out: 'kept' })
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
  it.each([
    [{ w1: 'main', w2: 'feature' }, { w2: 'feature', w1: 'main' }, true],
    [{ w1: 'main' }, { w1: 'other' }, false],
    [{ w1: 'main' }, { w1: 'main', w2: 'feature' }, false],
  ])('compares %j and %j as %s', (a, b, equal) => {
    expect(branchMapsEqual(a, b)).toBe(equal)
  })
})

describe('isBranchRelevantGitPath', () => {
  // FETCH_HEAD, the object store and the index are the churn this filter exists to drop.
  // logs/HEAD passes on purpose: its basename is HEAD, and the no-op-publish skip upstream of this
  // filter makes that free.
  it.each([
    ['keeps the repo’s own HEAD', 'HEAD', true],
    ['keeps a linked worktree’s HEAD, nested under worktrees/<name>', 'worktrees/fix-thing/HEAD', true],
    ['keeps packed-refs', 'packed-refs', true],
    ['keeps a ref under refs/heads', 'refs/heads/main', true],
    ['rejects FETCH_HEAD', 'FETCH_HEAD', false],
    ['rejects an object store path', 'objects/4b/825dc642cb6eb9a060e54bf8d69288fbee4904', false],
    ['rejects the index', 'index', false],
    ['lets logs/HEAD slip through, on purpose', 'logs/HEAD', true],
    ['rejects the rest of logs/, which does not share HEAD’s basename', 'logs/refs/remotes/origin/main', false],
  ])('%s', (_name, path, expected) => {
    expect(isBranchRelevantGitPath(path)).toBe(expected)
  })
})
