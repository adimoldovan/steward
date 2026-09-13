/**
 * Ported from `Steward/Views/SidebarDrop.swift` (P5-R23), and kept pure for the same reason the
 * original is: it resolves against the *rendered* rows — `buildSidebarItems`'s own array — so the
 * anchor it returns is a row the user can actually see.
 */
import type { SidebarItem } from './sidebarItems.ts'
import { resolvedGroup } from './workspace.ts'

export interface SidebarMove {
  /** The dragged rows, in ascending index order. */
  readonly ids: readonly string[]
  /** The row to land in front of, or `null` to append. */
  readonly before: string | null
  readonly group: string | null
}

/** A workspace row's anchor is its own id; a collapsed group's is the member it is standing in for. */
function anchorID(item: SidebarItem): string | null {
  if (item.kind === 'workspace') return item.id
  if (item.kind === 'group') return item.firstRootID
  return null
}

/**
 * `from` are indexes into `items`, ascending; `to` is SwiftUI's `onMove` insertion index, so `0` is
 * above the first row and `items.length` below the last. `null` refuses the drop outright.
 *
 * The array signature survives StewardX's single-selection sidebar on purpose: this is the ported
 * unit, and the DOM layer only ever passes one index.
 */
export function resolveDrop(
  items: readonly SidebarItem[],
  from: readonly number[],
  to: number,
): SidebarMove | null {
  if (from.length === 0) return null
  if (from.some((index) => index < 0 || index >= items.length)) return null
  if (from.some((index) => items[index]!.kind !== 'workspace')) return null

  // A contiguous block dropped anywhere inside itself — the gap right after it included — is a
  // zero-distance drag, and must not be mistaken for a request to join the group above.
  const first = from[0]!
  const last = from[from.length - 1]!
  if (last - first + 1 === from.length && to >= first && to <= last + 1) return null

  let group: string | null = null
  for (let index = to - 1; index >= 0; index -= 1) {
    const item = items[index]!
    // A worktree names no group of its own and is read straight through; an ungrouped workspace is
    // a boundary, and settles the answer at `null`.
    if (item.kind === 'worktree') continue
    group = item.kind === 'group' ? item.name : resolvedGroup(item.workspace)
    break
  }

  const ids = from.map((index) => items[index]!.id)
  const dragged = new Set(ids)
  let before: string | null = null
  for (let index = to; index < items.length; index += 1) {
    const anchor = anchorID(items[index]!)
    if (anchor === null || dragged.has(anchor)) continue
    before = anchor
    break
  }

  return { ids, before, group }
}

/** Which gap the pointer is in: the top half of row `index` inserts above it, the bottom half below. */
export function insertionIndex(index: number, rect: { top: number; height: number }, clientY: number): number {
  return clientY < rect.top + rect.height / 2 ? index : index + 1
}
