import { describe, expect, it } from 'vitest'
import { insertionIndex, resolveDrop } from '../../../src/shared/sidebarDrop.ts'
import type { SidebarItem } from '../../../src/shared/sidebarItems.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'

function workspace(id: string, group: string | null, parentID: string | null = null): Workspace {
  return {
    id,
    name: id,
    path: `~/code/${id}`,
    parentID,
    group,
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

function root(id: string, group: string | null = null): SidebarItem {
  return { kind: 'workspace', workspace: workspace(id, group), id }
}

function worktree(id: string, of: string): SidebarItem {
  return { kind: 'worktree', workspace: workspace(id, null, of), id }
}

function header(name: string, count: number, first: string): SidebarItem {
  return { kind: 'group', name, count, needsAttention: false, firstRootID: first, id: `steward.group:${name}` }
}

// The ten cases of Steward's `SidebarDropTests`, ported one for one.
describe('resolveDrop', () => {
  it('moves a row to the top', () => {
    expect(resolveDrop([root('a'), root('b'), root('c')], [2], 0)).toEqual({
      ids: ['c'],
      before: 'a',
      group: null,
    })
  })

  it('appends when the drop runs off the end', () => {
    expect(resolveDrop([root('a'), root('b')], [0], 2)).toEqual({ ids: ['a'], before: null, group: null })
  })

  it('joins the group of the workspace row above the insertion point', () => {
    const items = [header('Work', 2, 'a'), root('a', 'Work'), root('c', 'Work'), root('b')]
    expect(resolveDrop(items, [3], 2)).toEqual({ ids: ['b'], before: 'c', group: 'Work' })
  })

  it('joins a group when the header itself is the row above', () => {
    const items = [root('b'), header('Work', 1, 'a'), root('a', 'Work')]
    expect(resolveDrop(items, [0], 2)).toEqual({ ids: ['b'], before: 'a', group: 'Work' })
  })

  // A collapsed group renders only its header, so a drop above it is ungrouped — nothing above
  // position 1 names a group — and yet it has to anchor to `a`, a member row that is not on screen.
  it('anchors to a collapsed group’s first member without joining the group', () => {
    const items = [root('b'), header('Work', 2, 'a'), root('d')]
    expect(resolveDrop(items, [2], 1)).toEqual({ ids: ['d'], before: 'a', group: null })
  })

  it('reads through a worktree row to the grouped parent above it', () => {
    const items = [root('a', 'Work'), worktree('a1', 'a'), root('b'), root('c')]
    expect(resolveDrop(items, [3], 1)).toEqual({ ids: ['c'], before: 'b', group: 'Work' })
  })

  // Including the gap immediately after the block: without it, dropping an ungrouped row back where
  // it started would pull it into the group above.
  it('refuses a zero-distance drag, in its own span and in the gap after it', () => {
    const items = [header('Work', 1, 'a'), root('a', 'Work'), root('b')]
    expect(resolveDrop(items, [2], 2)).toBeNull()
    expect(resolveDrop(items, [2], 3)).toBeNull()
  })

  it('moves a contiguous block of two', () => {
    const items = [root('a'), root('b'), root('c'), root('d')]
    expect(resolveDrop(items, [2, 3], 0)).toEqual({ ids: ['c', 'd'], before: 'a', group: null })
  })

  it('refuses a contiguous block dropped inside its own span', () => {
    expect(resolveDrop([root('a'), root('b'), root('c'), root('d')], [2, 3], 3)).toBeNull()
  })

  it('moves a non-contiguous selection, which its own span does not refuse', () => {
    expect(resolveDrop([root('a'), root('b'), root('c')], [0, 2], 1)).toEqual({
      ids: ['a', 'c'],
      before: 'b',
      group: null,
    })
  })

  it('refuses a group row, a worktree row, an out-of-range index, and an empty selection', () => {
    const items = [header('Work', 1, 'a'), root('a', 'Work'), worktree('a1', 'a')]
    expect(resolveDrop(items, [0], 3)).toBeNull()
    expect(resolveDrop(items, [2], 0)).toBeNull()
    expect(resolveDrop(items, [7], 0)).toBeNull()
    expect(resolveDrop(items, [], 0)).toBeNull()
  })

  // `resolvedGroup`, not the raw field: a stored group carrying stray whitespace is the same group
  // the sidebar renders under, and the payload has to name it the way the file will be grouped by.
  it('normalizes the group it reads off the row above', () => {
    expect(resolveDrop([root('a', ' Work '), root('b'), root('c')], [2], 1)?.group).toBe('Work')
  })

  // Not one of the ported ten: none of them lands `to` on a dragged row, so none of them can tell
  // whether the anchor scan skips the block being moved. Anchoring to a row that is about to leave
  // its place is what this catches.
  it('skips the dragged rows when it looks for the anchor', () => {
    expect(resolveDrop([root('a'), root('b'), root('c')], [0, 2], 2)).toEqual({
      ids: ['a', 'c'],
      before: null,
      group: null,
    })
  })
})

describe('insertionIndex', () => {
  it('inserts above the row in its top half and below it in its bottom half', () => {
    const rect = { top: 100, height: 20 }
    expect(insertionIndex(3, rect, 104)).toBe(3)
    expect(insertionIndex(3, rect, 116)).toBe(4)
  })
})
