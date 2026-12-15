/**
 * Ported from `Steward/Views/SidebarDrop.swift`, and kept pure for the same reason the
 * original is: it resolves against the *rendered* rows — `buildSidebarItems`'s own array — so the
 * anchor it returns is a row the user can actually see, or the first member of a group whose header is.
 */
import type { SidebarItem } from './sidebarItems.ts'
import { resolvedGroup } from './workspace.ts'

export interface SidebarMove {
  /** The dragged rows, in ascending index order. */
  readonly ids: readonly string[]
  /** The row to land in front of, or `null` to append — for a worktree, after its last sibling. */
  readonly before: string | null
  /** Always `null` for a worktree, which names no group of its own. */
  readonly group: string | null
  /** Where the drop line goes. A workspace's line follows the pointer, so this is `to` itself; a
   * group snaps to a section boundary, and the line has to follow it there. */
  readonly at: number
}

/** A workspace row's anchor is its own id; a group header's is its first member that stays put, on
 * screen or not. `null` for a row that cannot be one: a worktree, or a row being dragged. */
function anchorID(item: SidebarItem, dragged: ReadonlySet<string>): string | null {
  if (item.kind === 'workspace') return dragged.has(item.id) ? null : item.id
  if (item.kind === 'group') return item.rootIDs.find((id) => !dragged.has(id)) ?? null
  return null
}

/** Where a section begins: a group's header, or an ungrouped root, which is a section of one. A
 * grouped root, every worktree and every On Hold header sit inside one. */
function startsSection(item: SidebarItem): boolean {
  return item.kind === 'group' || (item.kind === 'workspace' && resolvedGroup(item.workspace) === null)
}

function sectionStartFrom(items: readonly SidebarItem[], index: number): number {
  for (let i = index; i < items.length; i += 1) if (startsSection(items[i]!)) return i
  return items.length
}

/**
 * The boundary `to` is nearest: the start of the section it falls inside, or the start of the next
 * one — the rule `insertionIndex` applies to a single row, applied to a whole section, so the top
 * half of one means "before it" and the bottom half "after it".
 *
 * A gap is a whole row wide, so the tie at the middle of a section an even number of rows tall
 * covers real pointer positions rather than `insertionIndex`'s measure-zero one, and is broken away
 * from `from`: two adjacent groups would otherwise resolve that whole band back onto the dragged
 * group's own edge, leaving most of a short neighbour inert.
 */
function nearestSectionStart(items: readonly SidebarItem[], to: number, from: number): number {
  const after = sectionStartFrom(items, to)
  // Only ever read at `to === 0`, where `after` is 0 as well and the two agree.
  let before = 0
  for (let i = to - 1; i >= 0; i -= 1) {
    if (startsSection(items[i]!)) {
      before = i
      break
    }
  }
  if (to - before !== after - to) return to - before < after - to ? before : after
  return to > from ? after : before
}

/**
 * A group moves whole and keeps its name — it can neither join another group nor land inside one —
 * so the pointer's insertion index snaps to the nearest section boundary.
 */
function resolveGroupDrop(items: readonly SidebarItem[], from: number, to: number): SidebarMove | null {
  const item = items[from]
  if (item?.kind !== 'group') return null
  const at = nearestSectionStart(items, to, from)
  // Its own header and the boundary that ends its span are both zero-distance.
  if (at === from || at === sectionStartFrom(items, from + 1)) return null
  const target = items[at]
  const before = target === undefined ? null : anchorID(target, new Set(item.rootIDs))
  return { ids: item.rootIDs, before, group: item.name, at }
}

/**
 * A worktree moves only among its siblings. The gap under the last one is also the gap above the
 * next section, and it means "last".
 */
function resolveWorktreeDrop(items: readonly SidebarItem[], from: number, to: number): SidebarMove | null {
  let start = from
  while (items[start - 1]?.kind === 'worktree') start -= 1
  let end = from + 1
  while (items[end]?.kind === 'worktree') end += 1
  if (to < start || to > end || to === from || to === from + 1) return null
  return { ids: [items[from]!.id], before: to === end ? null : items[to]!.id, group: null, at: to }
}

/**
 * `from` are indexes into `items`, ascending; `to` is an insertion index, so `0` is above the
 * first row and `items.length` below the last. `null` refuses the drop outright. The DOM layer
 * only ever passes one index.
 */
export function resolveDrop(
  items: readonly SidebarItem[],
  from: readonly number[],
  to: number,
): SidebarMove | null {
  if (from.length === 0) return null
  if (from.some((index) => index < 0 || index >= items.length)) return null
  if (from.length === 1 && items[from[0]!]!.kind === 'group') return resolveGroupDrop(items, from[0]!, to)
  if (from.length === 1 && items[from[0]!]!.kind === 'worktree') return resolveWorktreeDrop(items, from[0]!, to)
  if (from.some((index) => items[index]!.kind !== 'workspace')) return null

  // A contiguous block dropped anywhere inside itself — its last row's worktrees, their On Hold
  // header and the gap right after them included — is a zero-distance drag, and must not be mistaken
  // for a request to join the group above, or to pass the hidden rows below.
  const first = from[0]!
  const last = from[from.length - 1]!
  let end = last + 1
  while (items[end]?.kind === 'worktree' || items[end]?.kind === 'onHold') end += 1
  if (last - first + 1 === from.length && to >= first && to <= end) return null

  let group: string | null = null
  for (let index = to - 1; index >= 0; index -= 1) {
    const item = items[index]!
    // A worktree or an On Hold header names no group and is read straight through; an ungrouped workspace is
    // a boundary, and settles the answer at `null`.
    if (item.kind === 'worktree' || item.kind === 'onHold') continue
    group = item.kind === 'group' ? item.name : resolvedGroup(item.workspace)
    break
  }

  const ids = from.map((index) => items[index]!.id)
  const dragged = new Set(ids)
  let before: string | null = null
  for (let index = to; index < items.length; index += 1) {
    const anchor = anchorID(items[index]!, dragged)
    if (anchor === null) continue
    before = anchor
    break
  }

  return { ids, before, group, at: to }
}

/** Which gap the pointer is in: the top half of row `index` inserts above it, the bottom half below. */
export function insertionIndex(index: number, rect: { top: number; height: number }, clientY: number): number {
  return clientY < rect.top + rect.height / 2 ? index : index + 1
}
