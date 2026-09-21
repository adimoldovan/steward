import { visible } from './activeFilter.ts'
import { sections } from './grouping.ts'
import { rootWorkspaces, worktreesOf, type Workspace } from './workspace.ts'

export type SidebarItem =
  | {
      kind: 'group'
      name: string
      /** Every member root, in display order — not just the rendered ones: a collapsed group shows
       * only its header, and a drag of that header moves all of them. */
      rootIDs: readonly string[]
      needsAttention: boolean
      id: string
    }
  | {
      kind: 'workspace'
      workspace: Workspace
      id: string
      /** Worktree rows this root has after the active filter — 0 means no fold chevron. */
      worktreeCount: number
      /** A worktree the fold has hidden is ringing the bell; the twin of a group's `needsAttention`. */
      hiddenAttention: boolean
    }
  | { kind: 'worktree'; workspace: Workspace; id: string }

export interface BuildSidebarItemsInput {
  workspaces: readonly Workspace[]
  selection: string | null
  showActiveOnly: boolean
  runningWorkspaceIDs: ReadonlySet<string>
  attentionWorkspaceIDs: ReadonlySet<string>
  collapsedGroups: ReadonlySet<string>
  /** Roots whose worktree rows are folded away. */
  foldedWorkspaceIDs: ReadonlySet<string>
}

/**
 * Ported from `WorkspaceListView.sidebarItems`: the active filter runs first,
 * grouping runs on the filtered roots, and a collapsed group still shows the row holding the
 * selection.
 */
export function buildSidebarItems(input: BuildSidebarItemsInput): SidebarItem[] {
  const {
    workspaces,
    selection,
    showActiveOnly,
    runningWorkspaceIDs,
    attentionWorkspaceIDs,
    collapsedGroups,
    foldedWorkspaceIDs,
  } = input

  const isActive: (id: string) => boolean = showActiveOnly
    ? (id) => runningWorkspaceIDs.has(id) || attentionWorkspaceIDs.has(id) || id === selection
    : () => true

  const entries = visible(rootWorkspaces(workspaces), (rootID) => worktreesOf(workspaces, rootID), isActive)

  const worktreesByRoot = new Map<string, Workspace[]>()
  for (const entry of entries) worktreesByRoot.set(entry.root.id, entry.worktrees)

  function rowsUnder(root: Workspace): SidebarItem[] {
    const kids = worktreesByRoot.get(root.id) ?? []
    // A folded root keeps the worktree holding the selection, exactly as a collapsed group keeps
    // the root holding it: folding must never hide what is open in the panes.
    const folded = foldedWorkspaceIDs.has(root.id)
    const shown = folded ? kids.filter((w) => w.id === selection) : kids
    const hidden = folded ? kids.filter((w) => w.id !== selection) : []
    return [
      {
        kind: 'workspace',
        workspace: root,
        id: root.id,
        worktreeCount: kids.length,
        hiddenAttention: hidden.some((w) => attentionWorkspaceIDs.has(w.id)),
      },
      ...shown.map((w): SidebarItem => ({ kind: 'worktree', workspace: w, id: w.id })),
    ]
  }

  function holdsSelection(root: Workspace): boolean {
    if (root.id === selection) return true
    return (worktreesByRoot.get(root.id) ?? []).some((w) => w.id === selection)
  }

  const items: SidebarItem[] = []
  for (const section of sections(entries.map((entry) => entry.root))) {
    if (section.name === null) {
      for (const root of section.roots) items.push(...rowsUnder(root))
      continue
    }
    if (section.roots.length === 0) continue

    const memberIDs = section.roots.flatMap((root) => [
      root.id,
      ...(worktreesByRoot.get(root.id) ?? []).map((w) => w.id),
    ])
    items.push({
      kind: 'group',
      name: section.name,
      rootIDs: section.roots.map((root) => root.id),
      needsAttention: memberIDs.some((id) => attentionWorkspaceIDs.has(id)),
      id: `steward.group:${section.name}`,
    })

    const members = collapsedGroups.has(section.name) ? section.roots.filter(holdsSelection) : section.roots
    for (const root of members) items.push(...rowsUnder(root))
  }

  return items
}

export function selectableRowIDs(items: readonly SidebarItem[]): string[] {
  return items.filter((item) => item.kind !== 'group').map((item) => item.id)
}
