import { describe, expect, it } from 'vitest'
import { buildSidebarItems, ROW_STATES, selectableRowIDs, type RowState } from '../../../src/shared/sidebarItems.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'

function root(id: string, group: string | null = null): Workspace {
  return {
    id,
    name: id,
    path: `~/${id}`,
    parentID: null,
    group,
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

function worktree(id: string, parentID: string, archivedAt: number | null = null): Workspace {
  return {
    id,
    name: id,
    path: `~/${parentID}/${id}`,
    parentID,
    group: null,
    archivedAt,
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

function build(overrides: {
  workspaces: Workspace[]
  selection?: string | null
  shownStates?: readonly RowState[]
  runningWorkspaceIDs?: Set<string>
  attentionWorkspaceIDs?: Set<string>
  collapsedGroups?: Set<string>
  foldedWorkspaceIDs?: Set<string>
}) {
  return buildSidebarItems({
    workspaces: overrides.workspaces,
    selection: overrides.selection ?? null,
    shownStates: new Set(overrides.shownStates ?? ROW_STATES),
    runningWorkspaceIDs: overrides.runningWorkspaceIDs ?? new Set(),
    attentionWorkspaceIDs: overrides.attentionWorkspaceIDs ?? new Set(),
    collapsedGroups: overrides.collapsedGroups ?? new Set(),
    foldedWorkspaceIDs: overrides.foldedWorkspaceIDs ?? new Set(),
  })
}

describe('buildSidebarItems', () => {
  // section 4, rule 1: with the filter off, isActive is always true.
  it('shows every workspace and worktree when the filter shows every state', () => {
    const items = build({ workspaces: [root('a'), worktree('a1', 'a'), root('b')] })
    expect(items.map((i) => i.id)).toEqual(['a', 'a1', 'b'])
  })

  // section 4, rule 1: on, isActive is running ∪ attention ∪ the current selection.
  it('hides an inactive root when the filter is on, but keeps the selected one', () => {
    const workspaces = [root('a'), root('b')]
    const withoutSelection = build({ workspaces, shownStates: ['active'] })
    expect(withoutSelection.map((i) => i.id)).toEqual([])

    const withSelection = build({ workspaces, shownStates: ['active'], selection: 'b' })
    expect(withSelection.map((i) => i.id)).toEqual(['b'])
  })

  it('keeps a running or attention-needing root when the filter is on', () => {
    const workspaces = [root('a'), root('b')]
    const items = build({
      workspaces,
      shownStates: ['active'],
      runningWorkspaceIDs: new Set(['a']),
      attentionWorkspaceIDs: new Set(['b']),
    })
    expect(items.map((i) => i.id)).toEqual(['a', 'b'])
  })

  it('shows idle and hides parked under the default filter, but keeps a parked one that runs or is selected', () => {
    const workspaces = [root('idle'), { ...root('parked'), parked: true }, { ...root('parkedRunning'), parked: true }, { ...root('parkedSelected'), parked: true }]
    const ids = (shownStates: readonly RowState[]) =>
      build({ workspaces, shownStates, selection: 'parkedSelected', runningWorkspaceIDs: new Set(['parkedRunning']) }).map((i) => i.id)

    expect(ids(['active', 'idle'])).toEqual(['idle', 'parkedRunning', 'parkedSelected'])
    expect(ids(['parked'])).toEqual(['parked', 'parkedSelected'])
    expect(ids(ROW_STATES)).toEqual(['idle', 'parked', 'parkedRunning', 'parkedSelected'])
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

  // section 4, rule 3: ungrouped roots emit no header.
  it('emits no header for an ungrouped root', () => {
    const items = build({ workspaces: [root('a')] })
    expect(items).toEqual([
      { kind: 'workspace', workspace: expect.objectContaining({ id: 'a' }), id: 'a', worktreeCount: 0, hiddenAttention: false },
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
    const items = build({
      workspaces,
      selection: 'a1',
      collapsedGroups: new Set(['Work']),
    })
    expect(items.map((i) => i.id)).toEqual(['steward.group:Work', 'a', 'a1'])
  })

  it('omits every member of a collapsed group when none holds the selection', () => {
    const workspaces = [root('a', 'Work'), root('b', 'Work')]
    const items = build({ workspaces, collapsedGroups: new Set(['Work']) })
    expect(items.map((i) => i.id)).toEqual(['steward.group:Work'])
  })

  it('uses steward.group:<name> as the group header id', () => {
    const items = build({ workspaces: [root('a', 'Personal')] })
    expect(items[0]?.id).toBe('steward.group:Personal')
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
  it('omits the worktree rows of a folded root, keeping the root', () => {
    const items = build({
      workspaces: [root('a'), worktree('a1', 'a'), worktree('a2', 'a'), root('b')],
      foldedWorkspaceIDs: new Set(['a']),
    })
    expect(items.map((i) => i.id)).toEqual(['a', 'b'])
  })

  it('keeps the folded-away worktree that holds the selection', () => {
    const items = build({
      workspaces: [root('a'), worktree('a1', 'a'), worktree('a2', 'a')],
      selection: 'a2',
      foldedWorkspaceIDs: new Set(['a']),
    })
    expect(items.map((i) => i.id)).toEqual(['a', 'a2'])
  })

  it('counts every worktree the root has, folded or not', () => {
    const open = build({ workspaces: [root('a'), worktree('a1', 'a'), worktree('a2', 'a')] })
    const folded = build({
      workspaces: [root('a'), worktree('a1', 'a'), worktree('a2', 'a')],
      foldedWorkspaceIDs: new Set(['a']),
    })
    const count = (items: ReturnType<typeof build>) =>
      items.find((i) => i.kind === 'workspace')?.worktreeCount
    expect(count(open)).toBe(2)
    expect(count(folded)).toBe(2)
  })

  it('carries no count for a root with no worktrees, so the row shows no chevron', () => {
    const items = build({ workspaces: [root('a')] })
    expect(items[0]?.kind === 'workspace' && items[0].worktreeCount).toBe(0)
  })

  it('marks the root when a folded-away worktree needs attention, and not when it is shown', () => {
    const workspaces = [root('a'), worktree('a1', 'a')]
    const attentionWorkspaceIDs = new Set(['a1'])
    const folded = build({ workspaces, attentionWorkspaceIDs, foldedWorkspaceIDs: new Set(['a']) })
    const open = build({ workspaces, attentionWorkspaceIDs })
    const mark = (items: ReturnType<typeof build>) =>
      items.find((i) => i.kind === 'workspace')?.hiddenAttention
    expect(mark(folded)).toBe(true)
    expect(mark(open)).toBe(false)
  })

  // The selected worktree is still rendered, so its bell needs no stand-in on the root.
  it('leaves the mark off when the attention-ringing worktree is the selected one', () => {
    const items = build({
      workspaces: [root('a'), worktree('a1', 'a')],
      selection: 'a1',
      attentionWorkspaceIDs: new Set(['a1']),
      foldedWorkspaceIDs: new Set(['a']),
    })
    expect(items.find((i) => i.kind === 'workspace')?.hiddenAttention).toBe(false)
  })

  it('drops a folded root\'s worktrees from the selectable ids', () => {
    const items = build({
      workspaces: [root('a'), worktree('a1', 'a')],
      foldedWorkspaceIDs: new Set(['a']),
    })
    expect(selectableRowIDs(items)).toEqual(['a'])
  })
})

describe('selectableRowIDs', () => {
  // section 4, rule 5: group headers are excluded from the selectable id list.
  it('excludes group headers', () => {
    const items = build({ workspaces: [root('a', 'Work'), root('b', 'Work')] })
    expect(selectableRowIDs(items)).toEqual(['a', 'b'])
  })
})
