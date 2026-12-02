import { describe, expect, it } from 'vitest'
import { visible } from '../../../src/shared/activeFilter.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'
import { workspace } from '../helpers/workspace.ts'

function worktree(id: string, parentID: string): Workspace {
  return workspace({ id, parentID, path: `~/${parentID}-worktrees/${id}` })
}

function run(active: Set<string>) {
  const worktrees: Record<string, Workspace[]> = { a: [worktree('a1', 'a'), worktree('a2', 'a')] }
  return visible([workspace({ id: 'a' }), workspace({ id: 'b' })], (id) => worktrees[id] ?? [], (id) => active.has(id))
    .map((entry) => [entry.root.id, entry.worktrees.map((w) => w.id)])
}

describe('visible', () => {
  it('keeps an inactive root for one active worktree, showing only that worktree, and drops a root with neither', () => {
    expect(run(new Set(['a2']))).toEqual([['a', ['a2']]])
  })

  it('keeps an active root but filters its worktrees to the active ones', () => {
    expect(run(new Set(['a', 'b']))).toEqual([['a', []], ['b', []]])
  })
})
