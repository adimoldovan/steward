import { describe, expect, it } from 'vitest'
import { buildSidebarItems, ROW_STATES, selectableRowIDs, type RowState } from '../../../src/shared/sidebarItems.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'
import { workspace } from '../helpers/workspace.ts'

function root(id: string, group: string | null = null): Workspace {
  return workspace({ id, group })
}

function worktree(id: string, parentID: string, archivedAt: number | null = null): Workspace {
  return workspace({ id, parentID, archivedAt, path: `~/${parentID}/${id}` })
}

function build(overrides: {
  workspaces: Workspace[]
  selection?: string | null
  shownStates?: readonly RowState[]
  runningWorkspaceIDs?: Set<string>
  attentionWorkspaceIDs?: Set<string>
  collapsedGroups?: Set<string>
  foldedWorkspaceIDs?: Set<string>
  openOnHoldIDs?: Set<string>
}) {
  return buildSidebarItems({
    workspaces: overrides.workspaces,
    selection: overrides.selection ?? null,
    shownStates: new Set(overrides.shownStates ?? ROW_STATES),
    runningWorkspaceIDs: overrides.runningWorkspaceIDs ?? new Set(),
    attentionWorkspaceIDs: overrides.attentionWorkspaceIDs ?? new Set(),
    collapsedGroups: overrides.collapsedGroups ?? new Set(),
    foldedWorkspaceIDs: overrides.foldedWorkspaceIDs ?? new Set(),
    openOnHoldIDs: overrides.openOnHoldIDs ?? new Set(),
  })
}

describe('buildSidebarItems', () => {
  // section 4, rule 1: with the filter off, isActive is always true.
  it('shows every workspace and worktree when the filter shows every state', () => {
    const items = build({ workspaces: [root('a'), worktree('a1', 'a'), root('b')] })
    expect(items.map((i) => i.id)).toEqual(['a', 'a1', 'b'])
  })

  // section 4, rule 1: on, isActive is running ∪ attention ∪ the current selection.
  it('keeps only a running, attention-needing or selected root when the filter is on', () => {
    const workspaces = [root('a'), root('b'), root('c'), root('d')]
    const items = build({
      workspaces,
      shownStates: ['active'],
      selection: 'c',
      runningWorkspaceIDs: new Set(['a']),
      attentionWorkspaceIDs: new Set(['b']),
    })
    expect(items.map((i) => i.id)).toEqual(['a', 'b', 'c'])
  })

  it('shows idle and hides parked under the default filter, but keeps a parked one that runs or is selected', () => {
    const workspaces = [root('idle'), { ...root('parked'), parked: true }, { ...root('parkedRunning'), parked: true }, { ...root('parkedSelected'), parked: true }]
    const ids = (shownStates: readonly RowState[]) =>
      build({ workspaces, shownStates, selection: 'parkedSelected', runningWorkspaceIDs: new Set(['parkedRunning']) }).map((i) => i.id)

    expect(ids(['active', 'idle'])).toEqual(['idle', 'parkedRunning', 'parkedSelected'])
    expect(ids(['parked'])).toEqual(['parked', 'parkedSelected'])
    expect(ids(ROW_STATES)).toEqual(['idle', 'parked', 'parkedRunning', 'parkedSelected'])
  })

  it('shows a permanent worktree of a parked root as idle, and keeps the root on screen for it', () => {
    const workspaces = [{ ...root('p'), parked: true }, { ...worktree('p1', 'p'), permanent: true }, worktree('p2', 'p')]
    expect(build({ workspaces, shownStates: ['active', 'idle'] }).map((i) => i.id)).toEqual(['p', 'p1'])
  })

  it('hides a parked root with its idle worktrees, but keeps it for a worktree that runs', () => {
    const workspaces = [{ ...root('p'), parked: true }, worktree('p1', 'p'), worktree('p2', 'p')]
    expect(build({ workspaces, shownStates: ['active', 'idle'] }).map((i) => i.id)).toEqual([])
    expect(
      build({ workspaces, shownStates: ['active', 'idle'], runningWorkspaceIDs: new Set(['p2']) }).map((i) => i.id),
    ).toEqual(['p', 'p2'])
    expect(build({ workspaces, shownStates: ['parked'] }).map((i) => i.id)).toEqual(['p', 'p1', 'p2'])
  })

  // section 4, rule 2: the filter runs before grouping — an inactive root's group never appears.
  it('runs the active filter before grouping, so a filtered-out root drops its group header too', () => {
    const workspaces = [root('a', 'Work'), root('b', 'Work')]
    const items = build({
      workspaces,
      shownStates: ['active'],
      runningWorkspaceIDs: new Set(['a']),
    })
    expect(items).toEqual([
      { kind: 'group', name: 'Work', rootIDs: ['a'], needsAttention: false, id: 'steward.group:Work' },
      { kind: 'workspace', workspace: workspaces[0], id: 'a', worktreeCount: 0, hiddenAttention: false },
    ])
  })

  // section 4, rule 4: a named group emits one header, then each member's rows.
  it('emits one header for a named group, with its members and needsAttention', () => {
    const workspaces = [root('a', 'Work'), worktree('a1', 'a'), root('b', 'Work')]
    const items = build({
      workspaces,
      attentionWorkspaceIDs: new Set(['a1']),
    })
    expect(items.map((i) => i.id)).toEqual(['steward.group:Work', 'a', 'a1', 'b'])
    const header = items[0]
    expect(header).toMatchObject({ kind: 'group', name: 'Work', rootIDs: ['a', 'b'], needsAttention: true })
  })

  // section 4, rule 4: a collapsed group still emits the member holding the selection.
  it('omits members of a collapsed group except the one holding the selection', () => {
    const workspaces = [root('a', 'Work'), worktree('a1', 'a'), root('b', 'Work')]
    const ids = (selection: string | null) => build({ workspaces, selection, collapsedGroups: new Set(['Work']) }).map((i) => i.id)
    expect(ids('a1')).toEqual(['steward.group:Work', 'a', 'a1'])
    expect(ids(null)).toEqual(['steward.group:Work'])
  })

  // An archived worktree (the real on-disk numeric archivedAt shape) must
  // emit no row — worktreesOf, which buildSidebarItems routes through, drops it.
  it('excludes an archived worktree from the built rows', () => {
    const items = build({
      workspaces: [root('a'), worktree('a1', 'a', 810644285.038697)],
    })
    expect(items.map((i) => i.id)).toEqual(['a'])
  })
})

describe('folding a workspace\'s worktrees', () => {
  const workspaces = [root('a'), worktree('a1', 'a'), worktree('a2', 'a'), root('b')]
  const fold = { foldedWorkspaceIDs: new Set(['a']) }
  const parent = (items: ReturnType<typeof build>) => items.find((i) => i.kind === 'workspace' && i.id === 'a')

  it('omits a folded root\'s worktree rows but the selected one, and still counts them all', () => {
    expect(build({ workspaces, ...fold }).map((i) => i.id)).toEqual(['a', 'b'])
    expect(build({ workspaces, ...fold, selection: 'a2' }).map((i) => i.id)).toEqual(['a', 'a2', 'b'])
    expect(parent(build({ workspaces, ...fold }))).toMatchObject({ worktreeCount: 2 })
  })

  // The selected worktree is still rendered, so its bell needs no stand-in on the root.
  it('marks the root only while a worktree that needs attention is folded out of sight', () => {
    const attentionWorkspaceIDs = new Set(['a1'])
    expect(parent(build({ workspaces, attentionWorkspaceIDs, ...fold }))).toMatchObject({ hiddenAttention: true })
    expect(parent(build({ workspaces, attentionWorkspaceIDs }))).toMatchObject({ hiddenAttention: false })
    expect(parent(build({ workspaces, attentionWorkspaceIDs, ...fold, selection: 'a1' }))).toMatchObject({ hiddenAttention: false })
  })
})

describe('the On Hold group', () => {
  const held = (id: string): Workspace => ({ ...worktree(id, 'a'), onHold: true })
  const workspaces = [root('a'), held('h1'), worktree('a1', 'a'), held('h2'), root('b')]
  const group = 'steward.onHold:a'
  const ids = (overrides: Partial<Parameters<typeof build>[0]> = {}) => build({ workspaces, ...overrides }).map((i) => i.id)
  const header = (overrides: Partial<Parameters<typeof build>[0]> = {}) =>
    build({ workspaces, ...overrides }).find((i) => i.kind === 'onHold')

  it('comes after the other worktrees, closed until it is opened', () => {
    expect(ids()).toEqual(['a', 'a1', group, 'b'])
    expect(ids({ openOnHoldIDs: new Set(['a']) })).toEqual(['a', 'a1', group, 'h1', 'h2', 'b'])
    expect(header()).toMatchObject({ rootID: 'a', count: 2, needsAttention: false })
  })

  it('keeps the selected worktree on screen while it is closed', () => {
    expect(ids({ selection: 'h2' })).toEqual(['a', 'a1', group, 'h2', 'b'])
  })

  it('marks the header while a member needs attention', () => {
    expect(header({ attentionWorkspaceIDs: new Set(['h1']) })).toMatchObject({ needsAttention: true })
    expect(header({ attentionWorkspaceIDs: new Set(['a1']) })).toMatchObject({ needsAttention: false })
  })

  it('is not thinned by the state filter, but does not keep its workspace on screen', () => {
    const open = { shownStates: ['active'] as const, openOnHoldIDs: new Set(['a']) }
    expect(ids(open)).toEqual([])
    expect(ids({ ...open, runningWorkspaceIDs: new Set(['a']) })).toEqual(['a', group, 'h1', 'h2'])
  })

  it('folds away with the other worktrees, and counts in the fold', () => {
    const folded = { foldedWorkspaceIDs: new Set(['a']), openOnHoldIDs: new Set(['a']) }
    expect(ids(folded)).toEqual(['a', 'b'])
    expect(ids({ ...folded, selection: 'h1' })).toEqual(['a', 'h1', 'b'])
    expect(build({ workspaces, ...folded, attentionWorkspaceIDs: new Set(['h1']) })[0]).toMatchObject({
      worktreeCount: 3,
      hiddenAttention: true,
    })
  })

  it('is not a row that can be selected', () => {
    expect(selectableRowIDs(build({ workspaces }))).toEqual(['a', 'a1', 'b'])
  })
})

describe('selectableRowIDs', () => {
  // section 4, rule 5: group headers are excluded from the selectable id list.
  it('excludes group headers', () => {
    const items = build({ workspaces: [root('a', 'Work'), root('b', 'Work')] })
    expect(selectableRowIDs(items)).toEqual(['a', 'b'])
  })
})
