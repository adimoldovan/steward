/** ⌃⌘[ / ⌃⌘] — "Previous Workspace" / "Next Workspace" (survey §5). */
export type Direction = 'previous' | 'next'

/**
 * Ported from `WorkspaceSidebarNavigation.neighbor`. Wraps at both ends; an unresolved or nil
 * selection enters the list from the near end; a single already-selected row returns null.
 */
export function neighbor(
  selection: string | null,
  ids: readonly string[],
  direction: Direction,
): string | null {
  if (ids.length === 0) return null
  const index = selection === null ? -1 : ids.indexOf(selection)
  if (index === -1) return direction === 'next' ? (ids[0] ?? null) : (ids[ids.length - 1] ?? null)
  if (ids.length === 1) return null
  const step = direction === 'next' ? 1 : ids.length - 1
  return ids[(index + step) % ids.length] ?? null
}
