import { describe, expect, it } from 'vitest'
import { visible } from '../../../src/shared/activeFilter.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'

function root(id: string): Workspace {
  return {
    id,
    name: id,
    path: `~/${id}`,
    parentID: null,
    group: null,
    archivedAt: null,
    plainWorktree: false,
    claudeCommand: null,
    remoteCommand: null,
    ghCommand: null,
    browserURL: null,
    workStatus: null,
    autoPullOnActivate: null,
    issuesEnabled: null,
    issueSource: null,
    fizzyBoardID: null,
    pullRequestsEnabled: null,
    pullRequestsFilter: null,
    commands: null,
  }
}

function worktree(id: string, parentID: string): Workspace {
  return {
    id,
    name: id,
    path: `~/${parentID}-worktrees/${id}`,
    parentID,
    group: null,
    archivedAt: null,
    plainWorktree: false,
    claudeCommand: null,
    remoteCommand: null,
    ghCommand: null,
    browserURL: null,
    workStatus: null,
    autoPullOnActivate: null,
    issuesEnabled: null,
    issueSource: null,
    fizzyBoardID: null,
    pullRequestsEnabled: null,
    pullRequestsFilter: null,
    commands: null,
  }
}

function run(
  roots: Workspace[],
  worktreesByRoot: Record<string, Workspace[]>,
  active: Set<string>,
) {
  return visible(roots, (id) => worktreesByRoot[id] ?? [], (id) => active.has(id))
}

describe('visible', () => {
  // testAlwaysActiveReturnsEverything
  it('returns every root with all its worktrees when everything is active', () => {
    const roots = [root('a'), root('b')]
    const worktrees = { a: [worktree('a1', 'a'), worktree('a2', 'a')] }
    const result = visible(roots, (id) => worktrees[id as keyof typeof worktrees] ?? [], () => true)
    expect(result.map((r) => r.root.id)).toEqual(['a', 'b'])
    expect(result.map((r) => r.worktrees.map((w) => w.id))).toEqual([['a1', 'a2'], []])
  })

  // testInactiveRootDropped
  it('drops an inactive root with no active worktrees', () => {
    const result = run([root('a'), root('b')], {}, new Set(['a']))
    expect(result.map((r) => r.root.id)).toEqual(['a'])
  })

  // testInactiveRootKeptForActiveWorktree
  it('keeps an inactive root that has one active worktree, showing only that worktree', () => {
    const worktrees = { a: [worktree('a1', 'a'), worktree('a2', 'a')] }
    const result = run([root('a')], worktrees, new Set(['a2']))
    expect(result.map((r) => r.root.id)).toEqual(['a'])
    expect(result[0]?.worktrees.map((w) => w.id)).toEqual(['a2'])
  })

  // testActiveRootHidesInactiveWorktrees
  it('keeps an active root but filters its worktrees to active only', () => {
    const worktrees = { a: [worktree('a1', 'a')] }
    const result = run([root('a')], worktrees, new Set(['a']))
    expect(result.map((r) => r.root.id)).toEqual(['a'])
    expect(result[0]?.worktrees).toEqual([])
  })

  // testNothingActiveReturnsEmpty
  it('returns nothing when nothing is active', () => {
    const worktrees = { a: [worktree('a1', 'a')] }
    const result = run([root('a'), root('b')], worktrees, new Set())
    expect(result).toEqual([])
  })

  // testOrderPreserved
  it('preserves input order across roots and worktrees', () => {
    const worktrees = { b: [worktree('b1', 'b'), worktree('b2', 'b')] }
    const result = run([root('a'), root('b'), root('c')], worktrees, new Set(['a', 'c', 'b1', 'b2']))
    expect(result.map((r) => r.root.id)).toEqual(['a', 'b', 'c'])
    expect(result.map((r) => r.worktrees.map((w) => w.id))).toEqual([[], ['b1', 'b2'], []])
  })
})
