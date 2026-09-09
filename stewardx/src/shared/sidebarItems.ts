import { visible } from './activeFilter.ts'
import { sections } from './grouping.ts'
import { rootWorkspaces, worktreesOf, type Workspace } from './workspace.ts'

export type SidebarItem =
  | { kind: 'group'; name: string; count: number; needsAttention: boolean; firstRootID: string; id: string }
  | { kind: 'workspace'; workspace: Workspace; id: string }
  | { kind: 'worktree'; workspace: Workspace; id: string }

export interface BuildSidebarItemsInput {
  workspaces: readonly Workspace[]
  selection: string | null
  showActiveOnly: boolean
  runningWorkspaceIDs: ReadonlySet<string>
  attentionWorkspaceIDs: ReadonlySet<string>
  collapsedGroups: ReadonlySet<string>
}

/**
 * Ported from `WorkspaceListView.sidebarItems` (survey §4): the active filter runs first,
 * grouping runs on the filtered roots, and a collapsed group still shows the row holding the
 * selection.
 */
export function buildSidebarItems(input: BuildSidebarItemsInput): SidebarItem[] {
  const { workspaces, selection, showActiveOnly, runningWorkspaceIDs, attentionWorkspaceIDs, collapsedGroups } =
    input

  const isActive: (id: string) => boolean = showActiveOnly
    ? (id) => runningWorkspaceIDs.has(id) || attentionWorkspaceIDs.has(id) || id === selection
    : () => true

  const entries = visible(rootWorkspaces(workspaces), (rootID) => worktreesOf(workspaces, rootID), isActive)

  const worktreesByRoot = new Map<string, Workspace[]>()
  for (const entry of entries) worktreesByRoot.set(entry.root.id, entry.worktrees)

  function rowsUnder(root: Workspace): SidebarItem[] {
    const kids = worktreesByRoot.get(root.id) ?? []
    return [
      { kind: 'workspace', workspace: root, id: root.id },
      ...kids.map((w): SidebarItem => ({ kind: 'worktree', workspace: w, id: w.id })),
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
    const firstRoot = section.roots[0]
    if (!firstRoot) continue

    const memberIDs = section.roots.flatMap((root) => [
      root.id,
      ...(worktreesByRoot.get(root.id) ?? []).map((w) => w.id),
    ])
    items.push({
      kind: 'group',
      name: section.name,
      count: section.roots.length,
      needsAttention: memberIDs.some((id) => attentionWorkspaceIDs.has(id)),
      firstRootID: firstRoot.id,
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
