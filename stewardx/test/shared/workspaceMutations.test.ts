import { describe, expect, it } from 'vitest'
import { displayOrder } from '../../src/shared/grouping.ts'
import type { Workspace } from '../../src/shared/workspace.ts'
import {
  add,
  addWorktree,
  archive,
  idsToRemove,
  moveRoots,
  remove,
  rename,
  setGroup,
  unarchive,
} from '../../src/shared/workspaceMutations.ts'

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
  }
}

function ids(list: readonly Workspace[] | null): string[] | null {
  return list === null ? null : list.map((w) => w.id)
}

describe('add', () => {
  it('appends to the end', () => {
    const list = [workspace({ id: 'a' })]
    expect(ids(add(list, workspace({ id: 'b' })))).toEqual(['a', 'b'])
  })

  it('appends to an empty list', () => {
    expect(ids(add([], workspace({ id: 'a' })))).toEqual(['a'])
  })
})

describe('addWorktree', () => {
  // testAddWorktreeGroupsAfterParent
  it('inserts right after the parent', () => {
    const list = [workspace({ id: 'a' }), workspace({ id: 'b' })]
    const result = addWorktree(list, workspace({ id: 'a1', parentID: 'a' }))
    expect(ids(result)).toEqual(['a', 'a1', 'b'])
  })

  // survey-store §7 item 10: the naive port's mistake is appending at the end.
  it('inserts past the parent\'s last existing child, not after the parent and not at the end', () => {
    const list = [
      workspace({ id: 'a' }),
      workspace({ id: 'a1', parentID: 'a' }),
      workspace({ id: 'a2', parentID: 'a' }),
      workspace({ id: 'b' }),
      workspace({ id: 'c' }),
    ]
    const result = addWorktree(list, workspace({ id: 'a3', parentID: 'a' }))
    expect(ids(result)).toEqual(['a', 'a1', 'a2', 'a3', 'b', 'c'])
  })

  // The loop counts every child at that position, archived ones included.
  it('counts an archived child as part of the parent\'s block', () => {
    const list = [
      workspace({ id: 'a' }),
      workspace({ id: 'a1', parentID: 'a', archivedAt: 100 }),
      workspace({ id: 'b' }),
    ]
    const result = addWorktree(list, workspace({ id: 'a2', parentID: 'a' }))
    expect(ids(result)).toEqual(['a', 'a1', 'a2', 'b'])
  })

  // testAddWorktreeIgnoresUnknownParent
  it('returns null for a parentID naming a workspace not in the list', () => {
    const list = [workspace({ id: 'a' })]
    expect(addWorktree(list, workspace({ id: 'x', parentID: 'nope' }))).toBeNull()
  })

  it('returns null when parentID is null', () => {
    const list = [workspace({ id: 'a' })]
    expect(addWorktree(list, workspace({ id: 'x', parentID: null }))).toBeNull()
  })
})

describe('idsToRemove', () => {
  // testRemoveByIdsCascadesParentAndChildren
  it('composes a top-level id with its worktrees, archived ones included', () => {
    const list = [
      workspace({ id: 'repo' }),
      workspace({ id: 'wt1', parentID: 'repo' }),
      workspace({ id: 'wt2', parentID: 'repo', archivedAt: 100 }),
      workspace({ id: 'other' }),
    ]
    expect(idsToRemove(list, 'repo')).toEqual(new Set(['repo', 'wt1', 'wt2']))
  })

  it('is just the id itself for a worktree or an unknown id', () => {
    const list = [workspace({ id: 'repo' }), workspace({ id: 'wt', parentID: 'repo' })]
    expect(idsToRemove(list, 'wt')).toEqual(new Set(['wt']))
    expect(idsToRemove(list, 'ghost')).toEqual(new Set(['ghost']))
  })
})

describe('remove', () => {
  // testRemoveByIdsRemovesAndPersists
  it('drops exactly the listed workspaces', () => {
    const list = [workspace({ id: 'repo' }), workspace({ id: 'wt1' }), workspace({ id: 'wt2' })]
    expect(ids(remove(list, new Set(['wt1'])))).toEqual(['repo', 'wt2'])
  })

  it('applies a cascade set built by idsToRemove', () => {
    const list = [
      workspace({ id: 'repo' }),
      workspace({ id: 'wt1', parentID: 'repo' }),
      workspace({ id: 'wt2', parentID: 'repo' }),
      workspace({ id: 'other' }),
    ]
    expect(ids(remove(list, idsToRemove(list, 'repo')))).toEqual(['other'])
  })

  it('returns null, not the unchanged list, for an id that is not present', () => {
    const list = [workspace({ id: 'a' })]
    expect(remove(list, new Set(['ghost']))).toBeNull()
  })

  it('returns null for an empty id set', () => {
    const list = [workspace({ id: 'a' })]
    expect(remove(list, new Set())).toBeNull()
  })
})

describe('moveRoots', () => {
  // testMoveRootsKeepsWorktreesGrouped
  it('keeps each root\'s worktrees grouped beneath it', () => {
    const list = [
      workspace({ id: 'a' }),
      workspace({ id: 'a1', parentID: 'a' }),
      workspace({ id: 'b' }),
    ]
    const result = moveRoots(list, ['b'], 'a', null)
    expect(ids(result)).toEqual(['b', 'a', 'a1'])
  })

  // testMoveRootsPreservesDeeperNesting
  it('never drops a workspace the one-level regroup would not place', () => {
    const list = [
      workspace({ id: 'a' }),
      workspace({ id: 'a1', parentID: 'a' }),
      workspace({ id: 'deep', parentID: 'a1' }),
      workspace({ id: 'b' }),
    ]
    const result = moveRoots(list, ['b'], 'a', null)
    expect(result).not.toBeNull()
    expect(new Set(ids(result))).toEqual(new Set(['a', 'a1', 'deep', 'b']))
  })

  // testMoveRootsWithAnAnchorThatIsMovingFallsBackToTheEnd
  it('a beforeID that is itself among the moved ids falls back to the end', () => {
    const list = [workspace({ id: 'a' }), workspace({ id: 'b' }), workspace({ id: 'c' })]
    const result = moveRoots(list, ['a', 'b'], 'a', null)
    expect(ids(result)).toEqual(['c', 'a', 'b'])
  })

  it('a beforeID naming an unknown or null anchor also falls back to the end', () => {
    const list = [workspace({ id: 'a' }), workspace({ id: 'b' }), workspace({ id: 'c' })]
    expect(ids(moveRoots(list, ['a'], null, null))).toEqual(['b', 'c', 'a'])
    expect(ids(moveRoots(list, ['a'], 'ghost', null))).toEqual(['b', 'c', 'a'])
  })

  // testMoveRootsMovesSeveralAsOneBlock
  it('moves several ids as one block, in the order given, into the target group', () => {
    const list = [workspace({ id: 'a' }), workspace({ id: 'b' }), workspace({ id: 'c' })]
    const result = moveRoots(list, ['b', 'c'], 'a', 'Work')
    expect(ids(result)).toEqual(['b', 'c', 'a'])
    expect(result?.filter((w) => w.group === 'Work').map((w) => w.id)).toEqual(['b', 'c'])
  })

  // testMoveRootsIgnoresNonRootIDs
  it('filters out a worktree id; if nothing survives, returns null', () => {
    const list = [
      workspace({ id: 'a' }),
      workspace({ id: 'a1', parentID: 'a' }),
      workspace({ id: 'b' }),
    ]
    expect(moveRoots(list, ['a1'], 'a', 'Work')).toBeNull()
    expect(moveRoots(list, ['ghost'], 'a', 'Work')).toBeNull()
  })

  it('filters a worktree id out of a mixed list and still moves the roots', () => {
    const list = [
      workspace({ id: 'a' }),
      workspace({ id: 'a1', parentID: 'a' }),
      workspace({ id: 'b' }),
      workspace({ id: 'c' }),
    ]
    const result = moveRoots(list, ['a1', 'c'], 'a', null)
    expect(ids(result)).toEqual(['c', 'a', 'a1', 'b'])
  })

  // testMoveRootsAssignsTheDropTargetGroup
  it('assigns the drop target group to the moved workspace', () => {
    const list = [
      workspace({ id: 'a', group: 'Work' }),
      workspace({ id: 'b' }),
      workspace({ id: 'c' }),
    ]
    const result = moveRoots(list, ['c'], 'b', 'Work')
    expect(ids(result)).toEqual(['a', 'c', 'b'])
    expect(result?.find((w) => w.id === 'c')?.group).toBe('Work')
  })

  // testMoveRootsWithNilGroupAndNilAnchorUngroupsAtTheEnd
  it('a null group and null anchor ungroups and drops the workspace last', () => {
    const list = [
      workspace({ id: 'a', group: 'Work' }),
      workspace({ id: 'b', group: 'Work' }),
      workspace({ id: 'c' }),
    ]
    const result = moveRoots(list, ['a'], null, null)
    expect(ids(result)).toEqual(['b', 'c', 'a'])
    expect(result?.find((w) => w.id === 'a')?.group).toBeNull()
  })

  // testMoveRootsOrdersByWhatTheSidebarShows
  it('reorders the display order, not the raw stored order', () => {
    const list = [
      workspace({ id: 'a', group: 'Work' }),
      workspace({ id: 'b' }),
      workspace({ id: 'c', group: 'Work' }),
    ]
    const result = moveRoots(list, ['b'], 'c', 'Work')
    expect(ids(result)).toEqual(['a', 'b', 'c'])
    expect(displayOrder(result ?? []).map((w) => w.id)).toEqual(['a', 'b', 'c'])
  })

  it('never emits an id twice', () => {
    const list = [
      workspace({ id: 'a' }),
      workspace({ id: 'a1', parentID: 'a' }),
      workspace({ id: 'b' }),
      workspace({ id: 'c' }),
    ]
    const result = moveRoots(list, ['c', 'a'], 'b', null)
    const resultIds = ids(result) ?? []
    expect(resultIds).toHaveLength(new Set(resultIds).size)
    expect(new Set(resultIds)).toEqual(new Set(['a', 'a1', 'b', 'c']))
  })

  // The behaviour named in the brief: worktreesOf drops archived children from a root's block, so
  // an archived worktree lands in the leftover pass at the end, not pinned under its parent.
  it('puts an archived worktree at the end, not grouped under its moved parent', () => {
    const list = [
      workspace({ id: 'a' }),
      workspace({ id: 'a1', parentID: 'a' }),
      workspace({ id: 'a2', parentID: 'a', archivedAt: 100 }),
      workspace({ id: 'b' }),
    ]
    const result = moveRoots(list, ['b'], 'a', null)
    expect(ids(result)).toEqual(['b', 'a', 'a1', 'a2'])
  })
})

describe('setGroup', () => {
  // testSetGroupAssignsAndClearsAndPersists
  it('sets the normalized group', () => {
    const list = [workspace({ id: 'a' })]
    const result = setGroup(list, 'a', '  Work  ')
    expect(result?.[0]?.group).toBe('Work')
  })

  it('clears the group with null', () => {
    const list = [workspace({ id: 'a', group: 'Work' })]
    const result = setGroup(list, 'a', null)
    expect(result?.[0]?.group).toBeNull()
  })

  it('returns null when the id is absent', () => {
    const list = [workspace({ id: 'a' })]
    expect(setGroup(list, 'ghost', 'Work')).toBeNull()
  })

  // "setting one on a worktree is inert, not corrupting, so it is not refused"
  it('is not refused for a worktree id', () => {
    const list = [workspace({ id: 'a' }), workspace({ id: 'a1', parentID: 'a' })]
    const result = setGroup(list, 'a1', 'Work')
    expect(result?.find((w) => w.id === 'a1')?.group).toBe('Work')
  })
})

describe('archive', () => {
  // testArchiveHidesFromSidebarAndListsInArchive
  it('stamps archivedAt and keeps the workspace in place', () => {
    const list = [workspace({ id: 'repo' }), workspace({ id: 'wt1' }), workspace({ id: 'wt2' })]
    const result = archive(list, 'wt1', 1000)
    expect(ids(result)).toEqual(['repo', 'wt1', 'wt2'])
    expect(result?.find((w) => w.id === 'wt1')?.archivedAt).toBe(1000)
  })

  // testArchiveIsIdempotentAndKeepsOriginalTimestamp, per the brief's refusal convention
  it('returns null for an already-archived workspace', () => {
    const list = [workspace({ id: 'wt', archivedAt: 1000 })]
    expect(archive(list, 'wt', 9999)).toBeNull()
  })

  it('returns null when the id is absent', () => {
    const list = [workspace({ id: 'a' })]
    expect(archive(list, 'ghost', 1000)).toBeNull()
  })
})

describe('unarchive', () => {
  // testUnarchiveRestoresToSidebar
  it('clears archivedAt', () => {
    const list = [workspace({ id: 'wt', archivedAt: 1000 })]
    const result = unarchive(list, 'wt')
    expect(result?.[0]?.archivedAt).toBeNull()
  })

  it('returns null when the workspace is not archived', () => {
    const list = [workspace({ id: 'wt' })]
    expect(unarchive(list, 'wt')).toBeNull()
  })

  it('returns null when the id is absent', () => {
    const list = [workspace({ id: 'a' })]
    expect(unarchive(list, 'ghost')).toBeNull()
  })
})

describe('rename', () => {
  it('sets the name', () => {
    const list = [workspace({ id: 'a', name: 'Old' })]
    const result = rename(list, 'a', 'New')
    expect(result?.[0]?.name).toBe('New')
  })

  it('returns null when the id is absent', () => {
    const list = [workspace({ id: 'a' })]
    expect(rename(list, 'ghost', 'New')).toBeNull()
  })

  it('returns null for an empty or whitespace-only name', () => {
    const list = [workspace({ id: 'a', name: 'Old' })]
    expect(rename(list, 'a', '')).toBeNull()
    expect(rename(list, 'a', '   ')).toBeNull()
  })
})

describe('immutability', () => {
  it('never mutates the input array or its objects', () => {
    const original = [workspace({ id: 'a' }), workspace({ id: 'b' })]
    const snapshotA = { ...original[0] }
    const snapshotB = { ...original[1] }

    archive(original, 'a', 1000)
    setGroup(original, 'b', 'Work')
    remove(original, new Set(['a']))
    moveRoots(original, ['b'], 'a', 'Other')

    expect(original).toHaveLength(2)
    expect(original[0]).toEqual(snapshotA)
    expect(original[1]).toEqual(snapshotB)
  })

  it('a caller holding the old array still sees the old values after a mutation', () => {
    const list = [workspace({ id: 'a' })]
    const result = setGroup(list, 'a', 'Work')
    expect(list[0]?.group).toBeNull()
    expect(result?.[0]?.group).toBe('Work')
  })
})
