import { describe, expect, it } from 'vitest'
import { buildSidebarItems, selectableRowIDs } from '../../../src/shared/sidebarItems.ts'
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
  showActiveOnly?: boolean
  runningWorkspaceIDs?: Set<string>
  attentionWorkspaceIDs?: Set<string>
  collapsedGroups?: Set<string>
}) {
  return buildSidebarItems({
    workspaces: overrides.workspaces,
    selection: overrides.selection ?? null,
    showActiveOnly: overrides.showActiveOnly ?? false,
    runningWorkspaceIDs: overrides.runningWorkspaceIDs ?? new Set(),
    attentionWorkspaceIDs: overrides.attentionWorkspaceIDs ?? new Set(),
    collapsedGroups: overrides.collapsedGroups ?? new Set(),
  })
}

describe('buildSidebarItems', () => {
  // section 4, rule 1: with the filter off, isActive is always true.
  it('shows every workspace and worktree when the active-only filter is off', () => {
    const items = build({ workspaces: [root('a'), worktree('a1', 'a'), root('b')] })
    expect(items.map((i) => i.id)).toEqual(['a', 'a1', 'b'])
  })

  // section 4, rule 1: on, isActive is running ∪ attention ∪ the current selection.
  it('hides an inactive root when the filter is on, but keeps the selected one', () => {
    const workspaces = [root('a'), root('b')]
    const withoutSelection = build({ workspaces, showActiveOnly: true })
    expect(withoutSelection.map((i) => i.id)).toEqual([])

    const withSelection = build({ workspaces, showActiveOnly: true, selection: 'b' })
    expect(withSelection.map((i) => i.id)).toEqual(['b'])
  })

  it('keeps a running or attention-needing root when the filter is on', () => {
    const workspaces = [root('a'), root('b')]
    const items = build({
      workspaces,
      showActiveOnly: true,
      runningWorkspaceIDs: new Set(['a']),
      attentionWorkspaceIDs: new Set(['b']),
    })
    expect(items.map((i) => i.id)).toEqual(['a', 'b'])
  })

  // section 4, rule 2: the filter runs before grouping — an inactive root's group never appears.
  it('runs the active filter before grouping, so a filtered-out root drops its group header too', () => {
    const workspaces = [root('a', 'Work'), root('b', 'Work')]
    const items = build({
      workspaces,
      showActiveOnly: true,
      runningWorkspaceIDs: new Set(['a']),
    })
    expect(items).toEqual([
      { kind: 'group', name: 'Work', count: 1, needsAttention: false, firstRootID: 'a', id: 'steward.group:Work' },
      { kind: 'workspace', workspace: workspaces[0], id: 'a' },
    ])
  })

  // section 4, rule 3: ungrouped roots emit no header.
  it('emits no header for an ungrouped root', () => {
    const items = build({ workspaces: [root('a')] })
    expect(items).toEqual([{ kind: 'workspace', workspace: expect.objectContaining({ id: 'a' }), id: 'a' }])
  })

  // section 4, rule 4: a named group emits one header, then each member's rows.
  it('emits one header for a named group, with count and needsAttention', () => {
    const workspaces = [root('a', 'Work'), worktree('a1', 'a'), root('b', 'Work')]
    const items = build({
      workspaces,
      attentionWorkspaceIDs: new Set(['a1']),
    })
    expect(items.map((i) => i.id)).toEqual(['steward.group:Work', 'a', 'a1', 'b'])
    const header = items[0]
    expect(header).toMatchObject({ kind: 'group', name: 'Work', count: 2, needsAttention: true })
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

  // Review finding 6: an archived worktree (the real on-disk numeric archivedAt shape) must
  // emit no row — worktreesOf, which buildSidebarItems routes through, drops it.
  it('excludes an archived worktree from the built rows', () => {
    const items = build({
      workspaces: [root('a'), worktree('a1', 'a', 810644285.038697)],
    })
    expect(items.map((i) => i.id)).toEqual(['a'])
  })
})

describe('selectableRowIDs', () => {
  // section 4, rule 5: group headers are excluded from the selectable id list.
  it('excludes group headers', () => {
    const items = build({ workspaces: [root('a', 'Work'), root('b', 'Work')] })
    expect(selectableRowIDs(items)).toEqual(['a', 'b'])
  })
})
