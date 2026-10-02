import { describe, expect, it } from 'vitest'
import { workspaceStats } from '../../../src/renderer/home.ts'
import { workspace } from '../helpers/workspace.ts'

describe('workspaceStats', () => {
  it('counts what the sidebar draws: roots, their live worktrees, and the parked flag', () => {
    const stats = workspaceStats([
      workspace({ id: 'a', parked: true }),
      workspace({ id: 'b' }),
      workspace({ id: 'a1', parentID: 'a' }),
      workspace({ id: 'a2', parentID: 'a', parked: true }),
      workspace({ id: 'a3', parentID: 'a', archivedAt: 5, parked: true }),
      // Its parent is gone, so the sidebar draws it as a root.
      workspace({ id: 'orphan', parentID: 'gone' }),
    ])

    expect(stats).toEqual({ workspaces: 3, worktrees: 2, parked: 2 })
  })

  // Only a hand edit archives a root, and the sidebar draws it anyway, with its live worktrees under it.
  it('counts a root archived by hand, and its live worktree as a worktree', () => {
    const stats = workspaceStats([
      workspace({ id: 'a', archivedAt: 5 }),
      workspace({ id: 'a1', parentID: 'a' }),
    ])

    expect(stats).toEqual({ workspaces: 1, worktrees: 1, parked: 0 })
  })
})
