import { describe, expect, it } from 'vitest'
import { insertionIndex, resolveDrop } from '../../../src/shared/sidebarDrop.ts'
import type { SidebarItem } from '../../../src/shared/sidebarItems.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'
import { workspace as makeWorkspace } from '../helpers/workspace.ts'

function workspace(id: string, group: string | null, parentID: string | null = null): Workspace {
  return makeWorkspace({ id, group, parentID, path: `~/code/${id}` })
}

function root(id: string, group: string | null = null): SidebarItem {
  return { kind: 'workspace', workspace: workspace(id, group), id, worktreeCount: 0, hiddenAttention: false }
}

function worktree(id: string, of: string): SidebarItem {
  return { kind: 'worktree', workspace: workspace(id, null, of), id }
}

function header(name: string, ...rootIDs: string[]): SidebarItem {
  return { kind: 'group', name, rootIDs, shownCount: rootIDs.length, needsAttention: false, id: `steward.group:${name}` }
}

describe('resolveDrop', () => {
  it('moves a row to the top', () => {
    expect(resolveDrop([root('a'), root('b'), root('c')], [2], 0)).toEqual({
      ids: ['c'],
      before: 'a',
      group: null,
      at: 0,
    })
  })

  it('appends when the drop runs off the end', () => {
    expect(resolveDrop([root('a'), root('b')], [0], 2)).toEqual({ ids: ['a'], before: null, group: null, at: 2 })
  })

  it('joins the group of the workspace row above the insertion point', () => {
    const items = [header('Work', 'a', 'c'), root('a', 'Work'), root('c', 'Work'), root('b')]
    expect(resolveDrop(items, [3], 2)).toEqual({ ids: ['b'], before: 'c', group: 'Work', at: 2 })
  })

  it('joins a group when the header itself is the row above', () => {
    const items = [root('b'), header('Work', 'a'), root('a', 'Work')]
    expect(resolveDrop(items, [0], 2)).toEqual({ ids: ['b'], before: 'a', group: 'Work', at: 2 })
  })

  // A collapsed group renders only its header, so a drop above it is ungrouped — nothing above
  // position 1 names a group — and yet it has to anchor to `a`, a member row that is not on screen.
  it('anchors to a collapsed group’s first member without joining the group', () => {
    const items = [root('b'), header('Work', 'a', 'c'), root('d')]
    expect(resolveDrop(items, [2], 1)).toEqual({ ids: ['d'], before: 'a', group: null, at: 1 })
  })

  it('reads through a worktree row to the grouped parent above it', () => {
    const items = [root('a', 'Work'), worktree('a1', 'a'), root('b'), root('c')]
    expect(resolveDrop(items, [3], 1)).toEqual({ ids: ['c'], before: 'b', group: 'Work', at: 1 })
  })

  it('reads through an On Hold header to the grouped parent above it', () => {
    const onHold: SidebarItem = { kind: 'onHold', rootID: 'a', count: 1, needsAttention: false, id: 'steward.onHold:a' }
    const items = [root('a', 'Work'), onHold, root('b'), root('c')]
    expect(resolveDrop(items, [3], 2)).toEqual({ ids: ['c'], before: 'b', group: 'Work', at: 2 })
    expect(resolveDrop(items, [3], 1)).toEqual({ ids: ['c'], before: 'b', group: 'Work', at: 1 })
  })

  // Including the gap immediately after the block: without it, dropping an ungrouped row back where
  // it started would pull it into the group above.
  it('refuses a zero-distance drag, in its own span and in the gap after it, for a row and for a block', () => {
    const items = [header('Work', 'a'), root('a', 'Work'), root('b')]
    expect(resolveDrop(items, [2], 2)).toBeNull()
    expect(resolveDrop(items, [2], 3)).toBeNull()
    expect(resolveDrop([root('a'), root('b'), root('c'), root('d')], [2, 3], 3)).toBeNull()
  })

  it('moves a contiguous block of two', () => {
    const items = [root('a'), root('b'), root('c'), root('d')]
    expect(resolveDrop(items, [2, 3], 0)).toEqual({ ids: ['c', 'd'], before: 'a', group: null, at: 0 })
  })

  it('moves a non-contiguous selection, which its own span does not refuse', () => {
    expect(resolveDrop([root('a'), root('b'), root('c')], [0, 2], 1)).toEqual({
      ids: ['a', 'c'],
      before: 'b',
      group: null,
      at: 1,
    })
  })

  describe('a worktree row', () => {
    const items = [root('a'), worktree('a1', 'a'), worktree('a2', 'a'), worktree('a3', 'a'), root('b'), worktree('b1', 'b')]

    it('lands in front of a sibling', () => {
      expect(resolveDrop(items, [3], 1)).toEqual({ ids: ['a3'], before: 'a1', group: null, at: 1 })
      expect(resolveDrop(items, [1], 3)).toEqual({ ids: ['a1'], before: 'a3', group: null, at: 3 })
    })

    it('lands last in the gap below its last sibling', () => {
      expect(resolveDrop(items, [1], 4)).toEqual({ ids: ['a1'], before: null, group: null, at: 4 })
    })

    it('refuses the two gaps it already sits between', () => {
      expect(resolveDrop(items, [2], 2)).toBeNull()
      expect(resolveDrop(items, [2], 3)).toBeNull()
    })

    it('refuses every gap outside its own workspace', () => {
      expect(resolveDrop(items, [2], 0)).toBeNull()
      expect(resolveDrop(items, [2], 5)).toBeNull()
      expect(resolveDrop(items, [2], 6)).toBeNull()
      expect(resolveDrop(items, [5], 4)).toBeNull()
    })
  })

  it('refuses a workspace dropped among or right under its own worktrees', () => {
    const items = [root('a'), worktree('a1', 'a'), worktree('a2', 'a'), root('b')]
    expect(resolveDrop(items, [0], 2)).toBeNull()
    expect(resolveDrop(items, [0], 3)).toBeNull()
    expect(resolveDrop(items, [0], 4)).toEqual({ ids: ['a'], before: null, group: null, at: 4 })
  })

  it('refuses a workspace dropped under its own On Hold group', () => {
    const onHold: SidebarItem = { kind: 'onHold', rootID: 'a', count: 1, needsAttention: false, id: 'steward.onHold:a' }
    const items = [root('a'), worktree('a1', 'a'), onHold, worktree('a2', 'a'), root('b')]
    expect(resolveDrop(items, [0], 3)).toBeNull()
    expect(resolveDrop(items, [0], 4)).toBeNull()
  })

  it('lands the selected first member of a collapsed group above its own header', () => {
    const items = [header('Work', 'a', 'b'), root('a', 'Work'), root('c')]
    expect(resolveDrop(items, [1], 0)).toEqual({ ids: ['a'], before: 'b', group: null, at: 0 })
  })

  it('refuses a worktree row inside a multi-row selection, an out-of-range index, and an empty selection', () => {
    const items = [header('Work', 'a'), root('a', 'Work'), worktree('a1', 'a')]
    expect(resolveDrop(items, [1, 2], 0)).toBeNull()
    expect(resolveDrop(items, [7], 0)).toBeNull()
    expect(resolveDrop(items, [], 0)).toBeNull()
  })

  // A group header can only be dragged on its own: `from` is a block of workspace rows otherwise,
  // and a header mixed into one names no workspace to move.
  it('refuses a group row inside a multi-row selection', () => {
    expect(resolveDrop([header('Work', 'a'), root('a', 'Work'), root('b')], [0, 2], 3)).toBeNull()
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
      at: 2,
    })
  })
})

// A group moves whole, keeps its own name, and lands only on a section boundary — it can neither
// join another group nor come apart inside one.
describe('resolveDrop of a group header', () => {
  // [Work, a, b, c] — the whole group jumps over the ungrouped root below it.
  const oneGroup = [header('Work', 'a', 'b'), root('a', 'Work'), root('b', 'Work'), root('c')]

  it('moves every member, the ones a collapse has hidden included', () => {
    const collapsed = [header('Work', 'a', 'b'), root('c')]
    expect(resolveDrop(collapsed, [0], 2)).toEqual({ ids: ['a', 'b'], before: null, group: 'Work', at: 2 })
  })

  it('appends the group when the drop runs off the end', () => {
    expect(resolveDrop(oneGroup, [0], 4)).toEqual({ ids: ['a', 'b'], before: null, group: 'Work', at: 4 })
  })

  it('keeps its own group rather than joining the one it is dropped into', () => {
    const items = [root('c'), header('Other', 'd'), root('d', 'Other'), header('Work', 'a'), root('a', 'Work')]
    expect(resolveDrop(items, [3], 1)).toEqual({ ids: ['a'], before: 'd', group: 'Work', at: 1 })
  })

  // Other spans rows 0..2, so its own halves decide: above the middle is before it, below is after.
  // The pointer's gap is snapped past either way, and the insertion line has to follow — hence `at`.
  it('snaps a drop inside another group to the nearer of that group’s two boundaries', () => {
    const items = [header('Other', 'd', 'e'), root('d', 'Other'), root('e', 'Other'), root('f'), header('Work', 'a'), root('a', 'Work')]
    expect(resolveDrop(items, [4], 0)).toEqual({ ids: ['a'], before: 'd', group: 'Work', at: 0 })
    expect(resolveDrop(items, [4], 1)).toEqual({ ids: ['a'], before: 'd', group: 'Work', at: 0 })
    expect(resolveDrop(items, [4], 2)).toEqual({ ids: ['a'], before: 'f', group: 'Work', at: 3 })
    expect(resolveDrop(items, [4], 3)).toEqual({ ids: ['a'], before: 'f', group: 'Work', at: 3 })
  })

  it('refuses a drop on its own header and in the gap that ends its own span', () => {
    expect(resolveDrop(oneGroup, [0], 0)).toBeNull()
    expect(resolveDrop(oneGroup, [0], 1)).toBeNull()
    expect(resolveDrop(oneGroup, [0], 2)).toBeNull()
    expect(resolveDrop(oneGroup, [0], 3)).toBeNull()
  })

  // A gap is a whole row wide, so the tie at a two-row section's middle is a real pointer position
  // and not a knife edge. Broken towards its own side it would refuse — and with two adjacent
  // groups that leaves every position but the header's top half inert.
  it('breaks a tie at a section’s middle away from the group being dragged', () => {
    const items = [header('Work', 'a'), root('a', 'Work'), header('Other', 'd'), root('d', 'Other')]
    expect(resolveDrop(items, [2], 1)).toEqual({ ids: ['d'], before: 'a', group: 'Other', at: 0 })
    expect(resolveDrop(items, [0], 3)).toEqual({ ids: ['a'], before: null, group: 'Work', at: 4 })
  })

  // A worktree starts no section of its own, so it widens the one it hangs under — which is what
  // puts the boundaries here at 0, 3 and 5 and makes `to = 4` a tie.
  it('counts a worktree row in the width of the section it hangs under', () => {
    const items = [header('Work', 'a'), root('a', 'Work'), worktree('a1', 'a'), root('c'), worktree('c1', 'c')]
    expect(resolveDrop(items, [0], 4)).toEqual({ ids: ['a'], before: null, group: 'Work', at: 5 })
  })
})

describe('insertionIndex', () => {
  it('inserts above the row in its top half and below it in its bottom half', () => {
    const rect = { top: 100, height: 20 }
    expect(insertionIndex(3, rect, 104)).toBe(3)
    expect(insertionIndex(3, rect, 116)).toBe(4)
  })
})
