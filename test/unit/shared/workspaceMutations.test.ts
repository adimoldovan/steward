import { describe, expect, it } from 'vitest'
import { displayOrder } from '../../../src/shared/grouping.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'
import {
  add,
  addWorktree,
  archive,
  idsToRemove,
  moveRoots,
  remove,
  rename,
  setCommands,
  setGroup,
  setWorkspaceSettings,
  setWorkStatus,
  unarchive,
} from '../../../src/shared/workspaceMutations.ts'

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
    autoPullOnActivate: overrides.autoPullOnActivate ?? null,
    issuesEnabled: overrides.issuesEnabled ?? null,
    issueSource: overrides.issueSource ?? null,
    fizzyBoardID: overrides.fizzyBoardID ?? null,
    pullRequestsEnabled: overrides.pullRequestsEnabled ?? null,
    pullRequestsFilter: overrides.pullRequestsFilter ?? null,
    commands: overrides.commands ?? null,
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

  // P5-R17. Steward appends regardless and rejects the duplicate at the next load, which leaves a
  // file no in-app action can repair: every read fails, so every mutation is refused.
  it('refuses an id already in the list rather than writing a file the next load will reject', () => {
    const list = [workspace({ id: 'a' })]
    expect(add(list, workspace({ id: 'a', name: 'Second' }))).toBeNull()
  })
})

describe('addWorktree', () => {
  it('refuses when parentID is absent', () => {
    const list = [workspace({ id: 'a' })]
    expect(addWorktree(list, workspace({ id: 'w' }))).toBeNull()
  })

  it('refuses when parentID names no workspace in the list', () => {
    const list = [workspace({ id: 'a' })]
    expect(addWorktree(list, workspace({ id: 'w', parentID: 'ghost' }))).toBeNull()
  })

  // P5-R17, same convention as `add`.
  it('refuses a duplicate id', () => {
    const list = [workspace({ id: 'a' }), workspace({ id: 'a1', parentID: 'a' })]
    expect(addWorktree(list, workspace({ id: 'a1', parentID: 'a' }))).toBeNull()
  })

  // Degenerate on its own: with the parent last in the list, parentIndex + 1 and list.length are
  // the same number, so this alone can't tell "insert right after the parent" apart from "always
  // append at the end". It only means something paired with the next two, which put something
  // after the insertion point.
  it('inserts right after a parent at the end of the list', () => {
    const list = [workspace({ id: 'other' }), workspace({ id: 'a' })]
    const result = addWorktree(list, workspace({ id: 'w', parentID: 'a' }))
    expect(ids(result)).toEqual(['other', 'a', 'w'])
  })

  it('inserts past two existing children, ahead of an unrelated workspace that follows them', () => {
    const list = [
      workspace({ id: 'a' }),
      workspace({ id: 'a1', parentID: 'a' }),
      workspace({ id: 'a2', parentID: 'a' }),
      workspace({ id: 'b' }),
    ]
    const result = addWorktree(list, workspace({ id: 'w', parentID: 'a' }))
    expect(ids(result)).toEqual(['a', 'a1', 'a2', 'w', 'b'])
  })

  // MUTATION: skipping archived children in the advance would insert the new worktree into the
  // middle of the parent's block (between "a1" and "b") instead of past the end of it.
  it('advances past an archived child too', () => {
    const list = [
      workspace({ id: 'a' }),
      workspace({ id: 'a1', parentID: 'a', archivedAt: 100 }),
      workspace({ id: 'b' }),
    ]
    const result = addWorktree(list, workspace({ id: 'w', parentID: 'a' }))
    expect(ids(result)).toEqual(['a', 'a1', 'w', 'b'])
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

  // The guard that matters: `a1` is not a genuine top-level workspace (its own parentID is
  // non-null), so its grandchild `deep` must not be swept in.
  it('does not cascade into a grandchild of a non-top-level id', () => {
    const list = [
      workspace({ id: 'a' }),
      workspace({ id: 'a1', parentID: 'a' }),
      workspace({ id: 'deep', parentID: 'a1' }),
    ]
    expect(idsToRemove(list, 'a1')).toEqual(new Set(['a1']))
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

  // testMoveRootsMovesSeveralAsOneBlock. The group is passed unnormalized to prove moveRoots
  // normalizes it too, the way setGroup does (Steward: "both ways into a group store the name
  // in the one form the sidebar matches on").
  it('moves several ids as one block, in the order given, into the normalized target group', () => {
    const list = [workspace({ id: 'a' }), workspace({ id: 'b' }), workspace({ id: 'c' })]
    const result = moveRoots(list, ['b', 'c'], 'a', '  Work  ')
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

  // testMoveRootsOrdersByWhatTheSidebarShows, strengthened: the Swift fixture (3 roots, moving
  // the lone ungrouped one) happens to put the anchor at the same index in both the stored and
  // the display order, so it can't tell the two apart — it stays inert here too if translated
  // literally. A fourth root separates them: stored order is [a,b,c,d], display order gathers
  // the "Work" group first as [a,c,b,d], so anchoring on "b" resolves to a different index
  // depending on which order `indexOf` runs against. Deliberate divergence from the Swift
  // fixture (see task-3-fix-brief.md finding 3).
  it('reorders the display order, not the raw stored order', () => {
    const list = [
      workspace({ id: 'a', group: 'Work' }),
      workspace({ id: 'b' }),
      workspace({ id: 'c', group: 'Work' }),
      workspace({ id: 'd' }),
    ]
    const result = moveRoots(list, ['d'], 'b', 'Work')
    expect(ids(result)).toEqual(['a', 'c', 'd', 'b'])
    expect(displayOrder(result ?? []).map((w) => w.id)).toEqual(['a', 'c', 'd', 'b'])
  })

  it('never emits an id twice', () => {
    const list = [
      workspace({ id: 'a' }),
      workspace({ id: 'a1', parentID: 'a' }),
      workspace({ id: 'b' }),
      workspace({ id: 'c' }),
    ]
    const result = moveRoots(list, ['c', 'a'], 'b', null)
    expect(ids(result)).toEqual(['c', 'a', 'a1', 'b'])
  })

  // P5-R14: a deliberate divergence from Steward, which does not dedupe here and would emit
  // "a" twice — the duplicate-id config the next load() rejects.
  it('dedupes a repeated id in ids rather than emitting it twice', () => {
    const list = [workspace({ id: 'a' }), workspace({ id: 'b' }), workspace({ id: 'c' })]
    const result = moveRoots(list, ['a', 'a'], 'c', null)
    expect(ids(result)).toEqual(['b', 'a', 'c'])
  })

  // The behaviour named in the brief: worktreesOf drops archived children from a root's block, so
  // an archived worktree lands in the leftover pass at the end, not pinned under its parent. The
  // parent must NOT be the last root moved to, or the archived-including "fix" lands the child in
  // the same slot by coincidence (task-3-fix-brief.md finding 1) — here `a`'s block sits in the
  // middle of the result, so only the real behaviour puts `a2` after `b`.
  it('puts an archived worktree at the end, not grouped under its moved parent', () => {
    const list = [
      workspace({ id: 'a' }),
      workspace({ id: 'a1', parentID: 'a' }),
      workspace({ id: 'a2', parentID: 'a', archivedAt: 100 }),
      workspace({ id: 'b' }),
    ]
    const result = moveRoots(list, ['a'], 'b', null)
    expect(ids(result)).toEqual(['a', 'a1', 'b', 'a2'])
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

  // testSetGroupKeepsStoredOrder: grouping is a render-time concern, so a hand-ordered file must
  // not be rewritten just because a workspace joined a group.
  it('leaves the stored order untouched — grouping is applied only at render time', () => {
    const list = [workspace({ id: 'a' }), workspace({ id: 'b' }), workspace({ id: 'c' })]
    const afterA = setGroup(list, 'a', 'Work')
    const afterC = setGroup(afterA ?? list, 'c', 'Work')
    expect(ids(afterC)).toEqual(['a', 'b', 'c'])
    expect(displayOrder(afterC ?? []).map((w) => w.id)).toEqual(['a', 'c', 'b'])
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

  // The refusal treats surrounding whitespace as meaningless; the stored value must agree.
  it('stores the name trimmed', () => {
    const list = [workspace({ id: 'a', name: 'Old' })]
    const result = rename(list, 'a', '  New  ')
    expect(result?.[0]?.name).toBe('New')
  })
})

describe('setWorkStatus', () => {
  it('sets the status', () => {
    const list = [workspace({ id: 'a' })]
    const result = setWorkStatus(list, 'a', 'waitingForCI')
    expect(result?.[0]?.workStatus).toBe('waitingForCI')
  })

  it('clears the status with null', () => {
    const list = [workspace({ id: 'a', workStatus: 'waitingForAuthorReply' })]
    const result = setWorkStatus(list, 'a', null)
    expect(result?.[0]?.workStatus).toBeNull()
  })

  it('returns null for an unknown id', () => {
    const list = [workspace({ id: 'a' })]
    expect(setWorkStatus(list, 'ghost', 'waitingForCI')).toBeNull()
  })

  // Survey-store §2 line 99: re-saving the same status is harmless in Steward, so — unlike
  // most setters in this file — this one does not refuse a no-op write.
  it('does not refuse re-saving the same status', () => {
    const list = [workspace({ id: 'a', workStatus: 'workOnItLater' })]
    const result = setWorkStatus(list, 'a', 'workOnItLater')
    expect(result?.[0]?.workStatus).toBe('workOnItLater')
  })
})

describe('setCommands', () => {
  it('sets the commands array', () => {
    const list = [workspace({ id: 'a' })]
    const result = setCommands(list, 'a', [{ name: 'Build', command: 'npm run build', shortcut: 'cmd+shift+b' }])
    expect(result?.[0]?.commands).toEqual([{ name: 'Build', command: 'npm run build', shortcut: 'cmd+shift+b' }])
  })

  // Survey-store §2 line 100: storing `[]` keeps the key present-but-empty, distinct from `null`.
  it('storing an empty array stores [], not null', () => {
    const list = [workspace({ id: 'a', commands: [{ name: 'Old', command: 'echo old', shortcut: null }] })]
    const result = setCommands(list, 'a', [])
    expect(result?.[0]?.commands).toEqual([])
    expect(result?.[0]?.commands).not.toBeNull()
  })

  it('returns null for an unknown id', () => {
    const list = [workspace({ id: 'a' })]
    expect(setCommands(list, 'ghost', [])).toBeNull()
  })
})

describe('setWorkspaceSettings', () => {
  it('returns null for an unknown id', () => {
    const list = [workspace({ id: 'a' })]
    expect(setWorkspaceSettings(list, 'ghost', { claudeCommand: null, remoteCommand: null, ghCommand: null, browserURL: null, autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' })).toBeNull()
  })

  it('sets browserURL trimmed, and a blank one as null', () => {
    const list = [workspace({ id: 'a', browserURL: 'http://old' })]
    const patch = { claudeCommand: null, remoteCommand: null, ghCommand: null, autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github' as const, fizzyBoardID: null, pullRequestsFilter: 'mine' as const }
    expect(setWorkspaceSettings(list, 'a', { ...patch, browserURL: '  localhost:3000  ' })?.list[0]?.browserURL).toBe('localhost:3000')
    expect(setWorkspaceSettings(list, 'a', { ...patch, browserURL: '   ' })?.list[0]?.browserURL).toBeNull()
  })

  it('sets ghCommand trimmed, and a blank one as null', () => {
    const list = [workspace({ id: 'a', ghCommand: 'ghe' })]
    const trimmed = setWorkspaceSettings(list, 'a', { claudeCommand: null, remoteCommand: null, ghCommand: '  ghe2  ', browserURL: null, autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' })
    expect(trimmed?.list[0]?.ghCommand).toBe('ghe2')
    const cleared = setWorkspaceSettings(list, 'a', { claudeCommand: null, remoteCommand: null, ghCommand: '   ', browserURL: null, autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' })
    expect(cleared?.list[0]?.ghCommand).toBeNull()
  })

  it('sets claudeCommand and remoteCommand, trimmed, blank collapsing to null', () => {
    const list = [workspace({ id: 'a' })]
    const result = setWorkspaceSettings(list, 'a', { claudeCommand: '  claude --model opus  ', remoteCommand: '   ', ghCommand: null, browserURL: null, autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' })
    expect(result?.list[0]?.claudeCommand).toBe('claude --model opus')
    expect(result?.list[0]?.remoteCommand).toBeNull()
  })

  // The sheet always writes an explicit boolean (survey §1): a save can turn a previously-absent
  // (tri-state) field into a concrete false, same as it can turn it into true.
  it('writes autoPullOnActivate as given, including turning an absent value into an explicit false', () => {
    const list = [workspace({ id: 'a', autoPullOnActivate: null })]
    const result = setWorkspaceSettings(list, 'a', { claudeCommand: null, remoteCommand: null, ghCommand: null, browserURL: null, autoPullOnActivate: false, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' })
    expect(result?.list[0]?.autoPullOnActivate).toBe(false)
  })

  // MUTATION: not passing `settings.autoPullOnActivate` through in the no-cascade branch (the
  // `remoteCommand === previousRemote` early return) would leave this stuck on its old value.
  it('writes autoPullOnActivate even when there is no remote-command cascade to run', () => {
    const list = [workspace({ id: 'a', remoteCommand: 'orb -m dev', autoPullOnActivate: true })]
    const result = setWorkspaceSettings(list, 'a', {
      claudeCommand: null,
      remoteCommand: 'orb -m dev',
      ghCommand: null,
      browserURL: null,
      autoPullOnActivate: false, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine',
    })
    expect(result?.list[0]?.autoPullOnActivate).toBe(false)
  })

  // It does not join the remote-command cascade — auto-pull is per workspace, not copied to
  // worktree children the way remoteCommand is.
  it('does not cascade autoPullOnActivate to a worktree child', () => {
    const list = [
      workspace({ id: 'a', remoteCommand: null, autoPullOnActivate: null }),
      workspace({ id: 'a1', parentID: 'a', remoteCommand: null, autoPullOnActivate: null }),
    ]
    const result = setWorkspaceSettings(list, 'a', {
      claudeCommand: null,
      remoteCommand: 'orb -m dev',
      ghCommand: null,
      browserURL: null,
      autoPullOnActivate: false, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine',
    })
    expect(result?.list[0]?.autoPullOnActivate).toBe(false)
    expect(result?.list.find((w) => w.id === 'a1')?.autoPullOnActivate).toBeNull()
  })

  // BUG 1 (controller ruling B, task 7b review): `changedIDs` lists the target when *either*
  // resolved setting changed, not only the remote command — a `claudeCommand`-only edit still has
  // to evict the running session, or the pane keeps the stale command line with no sign of it.
  it('lists the target when claudeCommand changes, even though the resolved remote command does not', () => {
    const list = [workspace({ id: 'a', remoteCommand: 'orb -m dev' })]
    const result = setWorkspaceSettings(list, 'a', { claudeCommand: 'claude', remoteCommand: 'orb -m dev', ghCommand: null, browserURL: null, autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' })
    expect(result?.changedIDs).toEqual(['a'])
  })

  // A gh-only edit must not evict a running session, but the pull request detector has to drop the
  // answers the old tool word gave; blank and `gh` resolve to the same tool, so that is no change.
  it('lists the target for the pull request detector, and nothing to evict, when only the resolved gh command changes', () => {
    const settings = { claudeCommand: null, remoteCommand: null, browserURL: null, autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' } as const
    const list = [workspace({ id: 'a', ghCommand: null })]
    const edited = setWorkspaceSettings(list, 'a', { ...settings, ghCommand: 'ghe' })
    expect(edited?.changedIDs).toEqual([])
    expect(edited?.pullRequestIDs).toEqual(['a'])
    const same = setWorkspaceSettings(list, 'a', { ...settings, ghCommand: ' gh ' })
    expect(same?.pullRequestIDs).toEqual([])
    const both = setWorkspaceSettings(list, 'a', { ...settings, claudeCommand: 'claude', ghCommand: 'ghe' })
    expect(both?.pullRequestIDs).toEqual(['a'])
  })

  // Mutation 4 (raw-vs-resolved): a stray-whitespace edit that resolves to the same value must
  // not read as a change — comparing raw strings instead of trimmed ones would.
  it('a whitespace-only edit to the same resolved remote command is not a change', () => {
    const list = [workspace({ id: 'a', remoteCommand: 'orb -m dev' })]
    const result = setWorkspaceSettings(list, 'a', { claudeCommand: null, remoteCommand: '  orb -m dev  ', ghCommand: null, browserURL: null, autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' })
    expect(result?.changedIDs).toEqual([])
  })

  // Mutation 3 (drop the changed-only guard) + BUG 1: a claudeCommand-only save lists the target —
  // its own command line is stale — but the cascade is remote-only (fact 7), so it must not touch a
  // child with its own distinct remote command.
  it('a claudeCommand-only save lists the target, but does not cascade or touch a child with its own remote command', () => {
    const list = [
      workspace({ id: 'a', remoteCommand: 'orb -m dev' }),
      workspace({ id: 'a1', parentID: 'a', remoteCommand: 'orb -m other' }),
    ]
    const result = setWorkspaceSettings(list, 'a', { claudeCommand: 'claude', remoteCommand: 'orb -m dev', ghCommand: null, browserURL: null, autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' })
    expect(result?.changedIDs).toEqual(['a'])
    expect(result?.list.find((w) => w.id === 'a1')?.remoteCommand).toBe('orb -m other')
  })

  // Fact 7: a *set* (new remote non-null) cascades to a non-plain worktree child...
  it('a set cascades the new remote command to a non-plain worktree child', () => {
    const list = [
      workspace({ id: 'a', remoteCommand: null }),
      workspace({ id: 'a1', parentID: 'a', remoteCommand: null }),
    ]
    const result = setWorkspaceSettings(list, 'a', { claudeCommand: null, remoteCommand: 'orb -m dev', ghCommand: null, browserURL: null, autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' })
    expect(result?.list.find((w) => w.id === 'a1')?.remoteCommand).toBe('orb -m dev')
    expect(result?.changedIDs).toEqual(['a', 'a1'])
  })

  // ...but mutations 1 and 2 (delete/invert the plainWorktree condition) both permit or forbid
  // this in the wrong direction. Set the same value on both a plain and a non-plain worktree so
  // only the correct condition tells them apart.
  it('a set skips a plain worktree child, unlike a same-shaped non-plain sibling', () => {
    const list = [
      workspace({ id: 'a', remoteCommand: null }),
      workspace({ id: 'a1', parentID: 'a', plainWorktree: true, remoteCommand: null }),
      workspace({ id: 'a2', parentID: 'a', plainWorktree: false, remoteCommand: null }),
    ]
    const result = setWorkspaceSettings(list, 'a', { claudeCommand: null, remoteCommand: 'orb -m dev', ghCommand: null, browserURL: null, autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' })
    expect(result?.list.find((w) => w.id === 'a1')?.remoteCommand).toBeNull()
    expect(result?.list.find((w) => w.id === 'a2')?.remoteCommand).toBe('orb -m dev')
    expect(result?.changedIDs).toEqual(['a', 'a2'])
  })

  // A *clear* (new remote null) still reaches a plain worktree — the asymmetry fact 7 requires,
  // and exactly what mutation 2 (inverting the condition) gets backwards.
  it('a clear reaches a plain worktree child too', () => {
    const list = [
      workspace({ id: 'a', remoteCommand: 'orb -m dev' }),
      workspace({ id: 'a1', parentID: 'a', plainWorktree: true, remoteCommand: 'orb -m dev' }),
    ]
    const result = setWorkspaceSettings(list, 'a', { claudeCommand: null, remoteCommand: null, ghCommand: null, browserURL: null, autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' })
    expect(result?.list.find((w) => w.id === 'a1')?.remoteCommand).toBeNull()
    expect(result?.changedIDs).toEqual(['a', 'a1'])
  })

  it('does not touch or list a child whose own resolved remote already matches the new value', () => {
    const list = [
      workspace({ id: 'a', remoteCommand: null }),
      workspace({ id: 'a1', parentID: 'a', remoteCommand: '  orb -m dev  ' }),
    ]
    const result = setWorkspaceSettings(list, 'a', { claudeCommand: null, remoteCommand: 'orb -m dev', ghCommand: null, browserURL: null, autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' })
    // Unchanged (not overwritten to the trimmed spelling) and not reported as changed.
    expect(result?.list.find((w) => w.id === 'a1')?.remoteCommand).toBe('  orb -m dev  ')
    expect(result?.changedIDs).toEqual(['a'])
  })

  // The cascade reaches archived worktrees too (`allWorktreesOf`, unlike `worktreesOf`).
  it('cascades to an archived worktree child', () => {
    const list = [
      workspace({ id: 'a', remoteCommand: null }),
      workspace({ id: 'a1', parentID: 'a', archivedAt: 100, remoteCommand: null }),
    ]
    const result = setWorkspaceSettings(list, 'a', { claudeCommand: null, remoteCommand: 'orb -m dev', ghCommand: null, browserURL: null, autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' })
    expect(result?.list.find((w) => w.id === 'a1')?.remoteCommand).toBe('orb -m dev')
    expect(result?.changedIDs).toEqual(['a', 'a1'])
  })

  it('does not cascade to a grandchild or an unrelated workspace', () => {
    const list = [
      workspace({ id: 'a', remoteCommand: null }),
      workspace({ id: 'a1', parentID: 'a', remoteCommand: null }),
      workspace({ id: 'a1x', parentID: 'a1', remoteCommand: null }),
      workspace({ id: 'b', remoteCommand: null }),
    ]
    const result = setWorkspaceSettings(list, 'a', { claudeCommand: null, remoteCommand: 'orb -m dev', ghCommand: null, browserURL: null, autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' })
    expect(result?.list.find((w) => w.id === 'a1x')?.remoteCommand).toBeNull()
    expect(result?.list.find((w) => w.id === 'b')?.remoteCommand).toBeNull()
    expect(result?.changedIDs).toEqual(['a', 'a1'])
  })
})

describe('setWorkspaceSettings — the issue settings', () => {
  const patch = { claudeCommand: null, remoteCommand: null, ghCommand: null, browserURL: null, autoPullOnActivate: true, pullRequestsFilter: 'mine' as const }

  it('writes all three, the board ID trimmed', () => {
    const list = [workspace({ id: 'a' })]
    const result = setWorkspaceSettings(list, 'a', { ...patch, issuesEnabled: false, issueSource: 'fizzy', fizzyBoardID: '  b1 ' })
    expect(result?.list[0]).toMatchObject({ issuesEnabled: false, issueSource: 'fizzy', fizzyBoardID: 'b1' })
  })

  it('collapses a blank board ID to null', () => {
    const list = [workspace({ id: 'a', fizzyBoardID: 'b1' })]
    const result = setWorkspaceSettings(list, 'a', { ...patch, issuesEnabled: true, issueSource: 'github', fizzyBoardID: '   ' })
    expect(result?.list[0]?.fizzyBoardID).toBeNull()
  })

  it('evicts nothing for an issue-settings-only change', () => {
    const list = [workspace({ id: 'a' })]
    const result = setWorkspaceSettings(list, 'a', { ...patch, issuesEnabled: false, issueSource: 'fizzy', fizzyBoardID: 'b1' })
    expect(result?.changedIDs).toEqual([])
  })
})

describe('setWorkspaceSettings — the pull requests filter', () => {
  const patch = { claudeCommand: null, remoteCommand: null, ghCommand: null, browserURL: null, autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github' as const, fizzyBoardID: null }

  it('writes the filter explicitly and clears the legacy pullRequestsEnabled', () => {
    const list = [workspace({ id: 'a', pullRequestsEnabled: false }), workspace({ id: 'b' })]
    const off = setWorkspaceSettings(list, 'a', { ...patch, pullRequestsFilter: 'all' })
    expect(off?.list[0]).toMatchObject({ pullRequestsFilter: 'all', pullRequestsEnabled: null })
    const untouched = setWorkspaceSettings(list, 'b', { ...patch, pullRequestsFilter: 'mine' })
    expect(untouched?.list[1]).toMatchObject({ pullRequestsFilter: 'mine', pullRequestsEnabled: null })
    expect(untouched?.changedIDs).toEqual([])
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
