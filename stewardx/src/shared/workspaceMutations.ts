/**
 * Every mutation of the workspace array, ported from `Steward/Stores/WorkspaceStore.swift`'s
 * mutators (survey-store §2). Pure: no disk, no Electron, no IPC. The caller (`writeWorkspaces`,
 * `src/main/configStore.ts`) writes the returned array through; it is not imported here.
 *
 * Refusal convention: a mutation Steward would no-op on returns `null`, never the input array
 * unchanged — a caller writing `null` writes nothing at all, which is the only way to reproduce
 * Steward's "no-op means no save" for e.g. `remove` of unknown ids.
 */
import { displayOrder } from './grouping.ts'
import { isArchived, normalizedGroup, rootWorkspaces, worktreesOf, type Workspace } from './workspace.ts'

/**
 * P5-R17: refuses an id already in the list, which Steward's own `add` does not. Steward rejects
 * duplicates at load instead, so an accidental double-add there writes a file the next launch
 * refuses and no in-app action can repair — the same trade P5-R14 made for `moveRoots`.
 */
export function add(list: readonly Workspace[], workspace: Workspace): Workspace[] | null {
  if (list.some((w) => w.id === workspace.id)) return null
  return [...list, workspace]
}

/** Index just past the parent and any worktrees already grouped under it. */
function insertionIndexForChild(list: readonly Workspace[], parentIndex: number, parentID: string): number {
  let index = parentIndex + 1
  while (index < list.length && list[index]?.parentID === parentID) index += 1
  return index
}

export function addWorktree(list: readonly Workspace[], workspace: Workspace): Workspace[] | null {
  const parentID = workspace.parentID
  if (parentID === null) return null
  if (list.some((w) => w.id === workspace.id)) return null
  const parentIndex = list.findIndex((w) => w.id === parentID)
  if (parentIndex === -1) return null
  const index = insertionIndexForChild(list, parentIndex, parentID)
  return [...list.slice(0, index), workspace, ...list.slice(index)]
}

/**
 * The ids a cascading delete of `id` must remove: `id` itself, plus every worktree under it —
 * archived ones included — when `id` names a genuine top-level workspace. Mirrors
 * `allWorktrees(of:)`; the caller composes this before calling `remove` so the cascade lives in
 * one place instead of being reinvented at each call site.
 */
export function idsToRemove(list: readonly Workspace[], id: string): ReadonlySet<string> {
  const ids = new Set<string>([id])
  const isTopLevel = list.some((w) => w.id === id && w.parentID === null)
  if (isTopLevel) {
    for (const w of list) if (w.parentID === id) ids.add(w.id)
  }
  return ids
}

export function remove(list: readonly Workspace[], ids: ReadonlySet<string>): Workspace[] | null {
  if (ids.size === 0) return null
  const filtered = list.filter((w) => !ids.has(w.id))
  if (filtered.length === list.length) return null
  return filtered
}

export function moveRoots(
  list: readonly Workspace[],
  ids: readonly string[],
  beforeID: string | null,
  group: string | null,
): Workspace[] | null {
  const rootIDs = new Set(rootWorkspaces(list).map((w) => w.id))
  // P5-R14: dedupe, unlike Steward's `ids.filter(rootIDs.contains)` — a repeated id would
  // otherwise be spliced and emitted twice, producing the duplicate-id config the next `load()`
  // rejects. Deliberate divergence; no caller passes a duplicate today.
  const movedIDs = [...new Set(ids.filter((id) => rootIDs.has(id)))]
  if (movedIDs.length === 0) return null
  const moved = new Set(movedIDs)

  const order = displayOrder(rootWorkspaces(list))
    .map((w) => w.id)
    .filter((id) => !moved.has(id))
  const insertion = beforeID !== null ? order.indexOf(beforeID) : -1
  order.splice(insertion === -1 ? order.length : insertion, 0, ...movedIDs)

  const normalized = normalizedGroup(group)
  const updated = new Map<string, Workspace>()
  for (const w of list) updated.set(w.id, moved.has(w.id) ? { ...w, group: normalized } : w)

  // `worktreesOf` excludes archived children, so an archived worktree isn't emitted here — it
  // falls through to the leftover pass below and lands at the end of the array. Real behaviour,
  // not a bug: do not "fix" it to keep archived worktrees pinned under their parent.
  const regrouped = order.flatMap((id) => {
    const root = updated.get(id)
    if (!root) return []
    return [root, ...worktreesOf(list, id)]
  })
  const placed = new Set(regrouped.map((w) => w.id))
  regrouped.push(...list.filter((w) => !placed.has(w.id)))
  return regrouped
}

export function setGroup(list: readonly Workspace[], id: string, group: string | null): Workspace[] | null {
  const index = list.findIndex((w) => w.id === id)
  if (index === -1) return null
  const normalized = normalizedGroup(group)
  return list.map((w, i) => (i === index ? { ...w, group: normalized } : w))
}

/** `at` is reference-date seconds (P5-R2), from `toReferenceDate` in `configFile.ts` — not Unix milliseconds. */
export function archive(list: readonly Workspace[], id: string, at: number): Workspace[] | null {
  const target = list.find((w) => w.id === id)
  if (!target || isArchived(target)) return null
  return list.map((w) => (w.id === id ? { ...w, archivedAt: at } : w))
}

export function unarchive(list: readonly Workspace[], id: string): Workspace[] | null {
  const target = list.find((w) => w.id === id)
  if (!target || !isArchived(target)) return null
  return list.map((w) => (w.id === id ? { ...w, archivedAt: null } : w))
}

/** No Steward counterpart (survey-store §2: "No dedicated rename method") — invented for Task 5's row context menu. */
export function rename(list: readonly Workspace[], id: string, name: string): Workspace[] | null {
  const trimmed = name.trim()
  const index = list.findIndex((w) => w.id === id)
  if (index === -1 || trimmed === '') return null
  return list.map((w, i) => (i === index ? { ...w, name: trimmed } : w))
}
