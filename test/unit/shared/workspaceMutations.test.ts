import { describe, expect, it } from 'vitest'
import { displayOrder } from '../../../src/shared/grouping.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'
import { workspace } from '../helpers/workspace.ts'
import {
  add,
  addWorktree,
  archive,
  idsToRemove,
  moveRoots,
  moveWorktree,
  remove,
  rename,
  setCommands,
  setGroup,
  setParked,
  setOnHold,
  setPermanent,
  setWorkspaceSettings,
  setWorkStatus,
  unarchive,
  type WorkspaceSettingsPatch,
} from '../../../src/shared/workspaceMutations.ts'

function ids(list: readonly Workspace[] | null): string[] | null {
  return list === null ? null : list.map((w) => w.id)
}

// The sheet always sends every field; each test overrides the ones it is about.
function settings(overrides: Partial<WorkspaceSettingsPatch> = {}): WorkspaceSettingsPatch {
  return {
    claudeCommand: null,
    remoteCommand: null,
    archiveCommand: null,
    ghCommand: null,
    browserURL: null,
    autoPullOnActivate: true,
    issuesEnabled: true,
    issueSource: 'github',
    fizzyBoardID: null,
    pullRequestsFilter: 'mine',
    ...overrides,
  }
}

describe('a setter given an id that is not in the list', () => {
  const list = [workspace({ id: 'a' })]
  it.each([
    ['setGroup', () => setGroup(list, 'ghost', 'Work')],
    ['archive', () => archive(list, 'ghost', 1000)],
    ['unarchive', () => unarchive(list, 'ghost')],
    ['rename', () => rename(list, 'ghost', 'New')],
    ['setParked', () => setParked(list, 'ghost', true)],
    ['setPermanent', () => setPermanent(list, 'ghost', true)],
    ['setOnHold', () => setOnHold(list, 'ghost', true)],
    ['setWorkStatus', () => setWorkStatus(list, 'ghost', 'waitingForCI')],
    ['setCommands', () => setCommands(list, 'ghost', [])],
    ['setWorkspaceSettings', () => setWorkspaceSettings(list, 'ghost', settings())],
  ])('%s refuses it', (_name, call) => {
    expect(call()).toBeNull()
  })
})

describe('add', () => {
  it('appends to the end', () => {
    const list = [workspace({ id: 'a' })]
    expect(ids(add(list, workspace({ id: 'b' })))).toEqual(['a', 'b'])
  })

  // Appending regardless and rejecting the duplicate at the next load leaves a file no in-app
  // action can repair: every read fails, so every mutation is refused.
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

  // Same convention as `add`.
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
  it('drops exactly the listed workspaces', () => {
    const list = [workspace({ id: 'repo' }), workspace({ id: 'wt1' }), workspace({ id: 'wt2' })]
    expect(ids(remove(list, new Set(['wt1'])))).toEqual(['repo', 'wt2'])
  })

  it.each([
    ['an id that is not present', new Set(['ghost'])],
    ['an empty id set', new Set<string>()],
  ])('returns null, not the unchanged list, for %s', (_name, idSet) => {
    const list = [workspace({ id: 'a' })]
    expect(remove(list, idSet)).toBeNull()
  })
})

describe('moveRoots', () => {
  it('keeps each root\'s worktrees grouped beneath it', () => {
    const list = [
      workspace({ id: 'a' }),
      workspace({ id: 'a1', parentID: 'a' }),
      workspace({ id: 'b' }),
    ]
    const result = moveRoots(list, ['b'], 'a', null)
    expect(ids(result)).toEqual(['b', 'a', 'a1'])
  })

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

  // The group is passed unnormalized to prove moveRoots normalizes it too, the way setGroup does:
  // both ways into a group store the name in the one form the sidebar matches on.
  it('moves several ids as one block, in the order given, into the normalized target group', () => {
    const list = [workspace({ id: 'a' }), workspace({ id: 'b' }), workspace({ id: 'c' })]
    const result = moveRoots(list, ['b', 'c'], 'a', '  Work  ')
    expect(ids(result)).toEqual(['b', 'c', 'a'])
    expect(result?.filter((w) => w.group === 'Work').map((w) => w.id)).toEqual(['b', 'c'])
  })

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

  // Three roots would put the anchor at the same index in both the stored and the display order,
  // so they could not tell the two apart. A fourth separates them: stored order is [a,b,c,d],
  // display order gathers the "Work" group first as [a,c,b,d], so anchoring on "b" resolves to a
  // different index depending on which order `indexOf` runs against.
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

  // Without the dedupe, "a" is emitted twice — the duplicate-id config the next load() rejects.
  it('dedupes a repeated id in ids rather than emitting it twice', () => {
    const list = [workspace({ id: 'a' }), workspace({ id: 'b' }), workspace({ id: 'c' })]
    const result = moveRoots(list, ['a', 'a'], 'c', null)
    expect(ids(result)).toEqual(['b', 'a', 'c'])
  })

  // worktreesOf drops archived children from a root's block, so
  // an archived worktree lands in the leftover pass at the end, not pinned under its parent. The
  // parent must NOT be the last root moved to, or the archived-including "fix" lands the child in
  // the same slot by coincidence — here `a`'s block sits in the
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

describe('moveWorktree', () => {
  const list = [
    workspace({ id: 'a' }),
    workspace({ id: 'a1', parentID: 'a' }),
    workspace({ id: 'a2', parentID: 'a' }),
    workspace({ id: 'a3', parentID: 'a' }),
    workspace({ id: 'b' }),
    workspace({ id: 'b1', parentID: 'b' }),
  ]

  it('puts the worktree in front of the named sibling, in either direction', () => {
    expect(ids(moveWorktree(list, 'a3', 'a1'))).toEqual(['a', 'a3', 'a1', 'a2', 'b', 'b1'])
    expect(ids(moveWorktree(list, 'a1', 'a3'))).toEqual(['a', 'a2', 'a1', 'a3', 'b', 'b1'])
  })

  it('a null anchor puts it after its last sibling, inside the parent’s block', () => {
    expect(ids(moveWorktree(list, 'a1', null))).toEqual(['a', 'a2', 'a3', 'a1', 'b', 'b1'])
  })

  it('counts only active siblings: an archived one is neither the last nor an anchor', () => {
    const withArchived = [...list.slice(0, 3), workspace({ id: 'a3', parentID: 'a', archivedAt: 100 }), ...list.slice(4)]
    expect(ids(moveWorktree(withArchived, 'a1', null))).toEqual(['a', 'a2', 'a1', 'a3', 'b', 'b1'])
    expect(moveWorktree(withArchived, 'a1', 'a3')).toBeNull()
  })

  it('refuses an anchor that is not a sibling, a root, an unknown id, and an only child', () => {
    expect(moveWorktree(list, 'a1', 'b1')).toBeNull()
    expect(moveWorktree(list, 'a1', 'b')).toBeNull()
    expect(moveWorktree(list, 'a1', 'a1')).toBeNull()
    expect(moveWorktree(list, 'a1', 'ghost')).toBeNull()
    expect(moveWorktree(list, 'b', 'a')).toBeNull()
    expect(moveWorktree(list, 'ghost', 'a1')).toBeNull()
    expect(moveWorktree(list, 'b1', null)).toBeNull()
  })
})

describe('setGroup', () => {
  it('sets the normalized group, and clears it with null', () => {
    expect(setGroup([workspace({ id: 'a' })], 'a', '  Work  ')?.[0]?.group).toBe('Work')
    expect(setGroup([workspace({ id: 'a', group: 'Work' })], 'a', null)?.[0]?.group).toBeNull()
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
  it('stamps archivedAt and keeps the workspace in place', () => {
    const list = [workspace({ id: 'repo' }), workspace({ id: 'wt1' }), workspace({ id: 'wt2' })]
    const result = archive(list, 'wt1', 1000)
    expect(ids(result)).toEqual(['repo', 'wt1', 'wt2'])
    expect(result?.find((w) => w.id === 'wt1')?.archivedAt).toBe(1000)
  })

  // testArchiveIsIdempotentAndKeepsOriginalTimestamp, under the refusal convention
  it('returns null for an already-archived workspace', () => {
    const list = [workspace({ id: 'wt', archivedAt: 1000 })]
    expect(archive(list, 'wt', 9999)).toBeNull()
  })
})

describe('unarchive', () => {
  it('clears archivedAt', () => {
    const list = [workspace({ id: 'wt', archivedAt: 1000 })]
    const result = unarchive(list, 'wt')
    expect(result?.[0]?.archivedAt).toBeNull()
  })

  it('returns null when the workspace is not archived', () => {
    const list = [workspace({ id: 'wt' })]
    expect(unarchive(list, 'wt')).toBeNull()
  })
})

describe('rename', () => {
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

describe('setParked', () => {
  it('sets and clears the flag', () => {
    expect(setParked([workspace({ id: 'a' })], 'a', true)?.[0]?.parked).toBe(true)
    expect(setParked([workspace({ id: 'a', parked: true })], 'a', false)?.[0]?.parked).toBe(false)
  })

  it('leaves a permanent workspace unparked', () => {
    expect(setParked([workspace({ id: 'a', permanent: true })], 'a', true)?.[0]?.parked).toBe(false)
  })
})

describe('setOnHold', () => {
  const worktree = (overrides: Partial<Workspace>) => workspace({ id: 'a1', parentID: 'a', ...overrides })

  it('sets and clears the flag', () => {
    expect(setOnHold([worktree({})], 'a1', true)?.[0]?.onHold).toBe(true)
    expect(setOnHold([worktree({ onHold: true })], 'a1', false)?.[0]?.onHold).toBe(false)
  })

  it('and parked clear each other, and only when they are set', () => {
    expect(setOnHold([worktree({ parked: true })], 'a1', true)?.[0]).toMatchObject({ onHold: true, parked: false })
    expect(setParked([worktree({ onHold: true })], 'a1', true)?.[0]).toMatchObject({ onHold: false, parked: true })
    expect(setOnHold([worktree({ parked: true })], 'a1', false)?.[0]).toMatchObject({ parked: true })
    expect(setParked([worktree({ onHold: true })], 'a1', false)?.[0]).toMatchObject({ onHold: true })
  })

  it('stays when Park is refused because the worktree is permanent', () => {
    expect(setParked([worktree({ onHold: true, permanent: true })], 'a1', true)?.[0]).toMatchObject({ onHold: true, parked: false })
  })

  it('refuses a root', () => {
    expect(setOnHold([workspace({ id: 'a' })], 'a', true)).toBeNull()
  })
})

describe('setPermanent', () => {
  it('sets the flag and unparks, and clearing it leaves the workspace unparked', () => {
    expect(setPermanent([workspace({ id: 'a', parked: true })], 'a', true)?.[0]).toMatchObject({ permanent: true, parked: false })
    expect(setPermanent([workspace({ id: 'a', permanent: true })], 'a', false)?.[0]).toMatchObject({ permanent: false, parked: false })
  })
})

describe('setWorkStatus', () => {
  // Re-saving the same status is harmless, so — unlike most setters in this file — it is no refusal.
  it('sets, clears and re-saves the status', () => {
    expect(setWorkStatus([workspace({ id: 'a' })], 'a', 'waitingForCI')?.[0]?.workStatus).toBe('waitingForCI')
    expect(setWorkStatus([workspace({ id: 'a', workStatus: 'waitingForCI' })], 'a', null)?.[0]?.workStatus).toBeNull()
    expect(setWorkStatus([workspace({ id: 'a', workStatus: 'workOnItLater' })], 'a', 'workOnItLater')?.[0]?.workStatus).toBe('workOnItLater')
  })
})

describe('setCommands', () => {
  it('sets the commands array', () => {
    const list = [workspace({ id: 'a' })]
    const result = setCommands(list, 'a', [{ name: 'Build', command: 'npm run build', shortcut: 'cmd+shift+b' }])
    expect(result?.[0]?.commands).toEqual([{ name: 'Build', command: 'npm run build', shortcut: 'cmd+shift+b' }])
  })

  // Storing `[]` keeps the key present-but-empty, distinct from `null`.
  it('storing an empty array stores [], not null', () => {
    const list = [workspace({ id: 'a', commands: [{ name: 'Old', command: 'echo old', shortcut: null }] })]
    const result = setCommands(list, 'a', [])
    expect(result?.[0]?.commands).toEqual([])
    expect(result?.[0]?.commands).not.toBeNull()
  })
})

describe('setWorkspaceSettings', () => {
  it.each(['browserURL', 'ghCommand', 'claudeCommand', 'remoteCommand', 'archiveCommand', 'fizzyBoardID'] as const)(
    'stores %s trimmed, and a blank one as null',
    (field) => {
      const list = [workspace({ id: 'a', [field]: 'old' })]
      expect(setWorkspaceSettings(list, 'a', settings({ [field]: '  new value  ' }))?.list[0]?.[field]).toBe('new value')
      expect(setWorkspaceSettings(list, 'a', settings({ [field]: '   ' }))?.list[0]?.[field]).toBeNull()
    },
  )

  // The sheet always writes an explicit boolean, so a save can turn an absent (tri-state) field
  // into a concrete false. MUTATION: not passing `settings.autoPullOnActivate` through in the
  // no-cascade branch (the `remoteCommand === previousRemote` early return) would leave it stale.
  it.each([
    ['as given, including turning an absent value into an explicit false', null, null],
    ['even when there is no remote-command cascade to run', 'orb -m dev', true],
  ])('writes autoPullOnActivate %s', (_name, remoteCommand, autoPullOnActivate) => {
    const list = [workspace({ id: 'a', remoteCommand, autoPullOnActivate })]
    const result = setWorkspaceSettings(list, 'a', settings({ remoteCommand, autoPullOnActivate: false }))
    expect(result?.list[0]?.autoPullOnActivate).toBe(false)
  })

  // It does not join the remote-command cascade — auto-pull is per workspace, not copied to
  // worktree children the way remoteCommand is.
  it('does not cascade autoPullOnActivate to a worktree child', () => {
    const list = [
      workspace({ id: 'a', remoteCommand: null, autoPullOnActivate: null }),
      workspace({ id: 'a1', parentID: 'a', remoteCommand: null, autoPullOnActivate: null }),
    ]
    const result = setWorkspaceSettings(list, 'a', settings({ remoteCommand: 'orb -m dev', autoPullOnActivate: false }))
    expect(result?.list[0]?.autoPullOnActivate).toBe(false)
    expect(result?.list.find((w) => w.id === 'a1')?.autoPullOnActivate).toBeNull()
  })

  // A gh-only edit must not evict a running session, but the pull request detector has to drop the
  // answers the old tool word gave; blank and `gh` resolve to the same tool, so that is no change.
  it('lists the target for the pull request detector, and nothing to evict, when only the resolved gh command changes', () => {
    const list = [workspace({ id: 'a', ghCommand: null })]
    const edited = setWorkspaceSettings(list, 'a', settings({ ghCommand: 'ghe' }))
    expect(edited?.changedIDs).toEqual([])
    expect(edited?.pullRequestIDs).toEqual(['a'])
    const same = setWorkspaceSettings(list, 'a', settings({ ghCommand: ' gh ' }))
    expect(same?.pullRequestIDs).toEqual([])
    const both = setWorkspaceSettings(list, 'a', settings({ claudeCommand: 'claude', ghCommand: 'ghe' }))
    expect(both?.pullRequestIDs).toEqual(['a'])
  })

  // Mutation 4 (raw-vs-resolved): a stray-whitespace edit that resolves to the same value must
  // not read as a change — comparing raw strings instead of trimmed ones would.
  it('a whitespace-only edit to the same resolved remote command is not a change', () => {
    const list = [workspace({ id: 'a', remoteCommand: 'orb -m dev' })]
    const result = setWorkspaceSettings(list, 'a', settings({ remoteCommand: '  orb -m dev  ' }))
    expect(result?.changedIDs).toEqual([])
  })

  // A `claudeCommand`-only edit still has to evict the running session, or the pane keeps the stale
  // command line. The cascade is remote-only, so it must not touch a child with its own distinct
  // remote command.
  it('a claudeCommand-only save lists the target, but does not cascade or touch a child with its own remote command', () => {
    const list = [
      workspace({ id: 'a', remoteCommand: 'orb -m dev' }),
      workspace({ id: 'a1', parentID: 'a', remoteCommand: 'orb -m other' }),
    ]
    const result = setWorkspaceSettings(list, 'a', settings({ claudeCommand: 'claude', remoteCommand: 'orb -m dev' }))
    expect(result?.changedIDs).toEqual(['a'])
    expect(result?.list.find((w) => w.id === 'a1')?.remoteCommand).toBe('orb -m other')
  })

  // A *set* (new remote non-null) cascades to a non-plain worktree child only. Deleting or
  // inverting the plainWorktree condition permits or forbids this in the wrong direction, so the
  // same value is set on both a plain and a non-plain worktree.
  it('a set skips a plain worktree child, unlike a same-shaped non-plain sibling', () => {
    const list = [
      workspace({ id: 'a', remoteCommand: null }),
      workspace({ id: 'a1', parentID: 'a', plainWorktree: true, remoteCommand: null }),
      workspace({ id: 'a2', parentID: 'a', plainWorktree: false, remoteCommand: null }),
    ]
    const result = setWorkspaceSettings(list, 'a', settings({ remoteCommand: 'orb -m dev' }))
    expect(result?.list.find((w) => w.id === 'a1')?.remoteCommand).toBeNull()
    expect(result?.list.find((w) => w.id === 'a2')?.remoteCommand).toBe('orb -m dev')
    expect(result?.changedIDs).toEqual(['a', 'a2'])
  })

  // A *clear* (new remote null) still reaches a plain worktree — a deliberate asymmetry,
  // and exactly what mutation 2 (inverting the condition) gets backwards.
  it('a clear reaches a plain worktree child too', () => {
    const list = [
      workspace({ id: 'a', remoteCommand: 'orb -m dev' }),
      workspace({ id: 'a1', parentID: 'a', plainWorktree: true, remoteCommand: 'orb -m dev' }),
    ]
    const result = setWorkspaceSettings(list, 'a', settings())
    expect(result?.list.find((w) => w.id === 'a1')?.remoteCommand).toBeNull()
    expect(result?.changedIDs).toEqual(['a', 'a1'])
  })

  it('does not touch or list a child whose own resolved remote already matches the new value', () => {
    const list = [
      workspace({ id: 'a', remoteCommand: null }),
      workspace({ id: 'a1', parentID: 'a', remoteCommand: '  orb -m dev  ' }),
    ]
    const result = setWorkspaceSettings(list, 'a', settings({ remoteCommand: 'orb -m dev' }))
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
    const result = setWorkspaceSettings(list, 'a', settings({ remoteCommand: 'orb -m dev' }))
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
    const result = setWorkspaceSettings(list, 'a', settings({ remoteCommand: 'orb -m dev' }))
    expect(result?.list.find((w) => w.id === 'a1x')?.remoteCommand).toBeNull()
    expect(result?.list.find((w) => w.id === 'b')?.remoteCommand).toBeNull()
    expect(result?.changedIDs).toEqual(['a', 'a1'])
  })
})

describe('setWorkspaceSettings — the issue and pull request settings', () => {
  it('writes the issue settings, and evicts nothing for them', () => {
    const result = setWorkspaceSettings([workspace({ id: 'a' })], 'a', settings({ issuesEnabled: false, issueSource: 'fizzy', fizzyBoardID: 'b1' }))
    expect(result?.list[0]).toMatchObject({ issuesEnabled: false, issueSource: 'fizzy', fizzyBoardID: 'b1' })
    expect(result?.changedIDs).toEqual([])
  })

  it('writes the filter explicitly and clears the legacy pullRequestsEnabled', () => {
    const list = [workspace({ id: 'a', pullRequestsEnabled: false }), workspace({ id: 'b' })]
    const off = setWorkspaceSettings(list, 'a', settings({ pullRequestsFilter: 'all' }))
    expect(off?.list[0]).toMatchObject({ pullRequestsFilter: 'all', pullRequestsEnabled: null })
    const untouched = setWorkspaceSettings(list, 'b', settings({ pullRequestsFilter: 'mine' }))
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
})
