/** Ported from `Steward/Models/Workspace.swift`. See the phase-1 survey, section 1. */
export interface Workspace {
  id: string
  name: string
  path: string
  parentID: string | null
  group: string | null
  archivedAt: string | null
  // Phase 1 reads no other field. Add fields as the phase that needs them arrives.
}

export function isArchived(workspace: Workspace): boolean {
  return workspace.archivedAt !== null
}

/** Survey §3: trimmed, interior newlines flattened to spaces, blank collapses to null. */
export function resolvedGroup(workspace: Workspace): string | null {
  if (workspace.group === null) return null
  const flattened = workspace.group
    .split(/\r\n|\r|\n/)
    .filter((line) => line.length > 0)
    .join(' ')
  const trimmed = flattened.trim()
  return trimmed === '' ? null : trimmed
}

/** Only a literal leading `~` or `~/...` expands — everything else is left untouched. */
export function expandTilde(path: string, home: string): string {
  if (path === '~') return home
  if (path.startsWith('~/')) return home + path.slice(1)
  return path
}

/** The top-level workspaces, in file order. */
export function rootWorkspaces(list: readonly Workspace[]): Workspace[] {
  return list.filter((workspace) => workspace.parentID === null)
}

/** The active (non-archived) worktrees of `rootID`, in file order. */
export function worktreesOf(list: readonly Workspace[], rootID: string): Workspace[] {
  return list.filter((workspace) => workspace.parentID === rootID && !isArchived(workspace))
}
