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
    parked: false,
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
    parked: false,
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
  it('returns every root with all its worktrees when everything is active', () => {
    const roots = [root('a'), root('b')]
    const worktrees = { a: [worktree('a1', 'a'), worktree('a2', 'a')] }
    const result = visible(roots, (id) => worktrees[id as keyof typeof worktrees] ?? [], () => true)
    expect(result.map((r) => r.root.id)).toEqual(['a', 'b'])
    expect(result.map((r) => r.worktrees.map((w) => w.id))).toEqual([['a1', 'a2'], []])
  })

  it('drops an inactive root with no active worktrees', () => {
    const result = run([root('a'), root('b')], {}, new Set(['a']))
    expect(result.map((r) => r.root.id)).toEqual(['a'])
  })

  it('keeps an inactive root that has one active worktree, showing only that worktree', () => {
    const worktrees = { a: [worktree('a1', 'a'), worktree('a2', 'a')] }
    const result = run([root('a')], worktrees, new Set(['a2']))
    expect(result.map((r) => r.root.id)).toEqual(['a'])
    expect(result[0]?.worktrees.map((w) => w.id)).toEqual(['a2'])
  })

  it('keeps an active root but filters its worktrees to active only', () => {
    const worktrees = { a: [worktree('a1', 'a')] }
    const result = run([root('a')], worktrees, new Set(['a']))
    expect(result.map((r) => r.root.id)).toEqual(['a'])
    expect(result[0]?.worktrees).toEqual([])
  })
})
