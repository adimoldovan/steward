/**
 * Every mutation of the workspace array. Pure: no disk, no Electron, no IPC. The caller
 * (`mutateWorkspacesDetailed`, `src/main/configStore.ts`) writes the returned array through.
 *
 * Refusal convention: a no-op returns `null`, never the input array unchanged. A caller writing
 * `null` writes nothing at all, so a no-op means no save.
 */
import type { PullRequestFilter } from './githubPullRequest.ts'
import { displayOrder } from './grouping.ts'
import {
  allWorktreesOf,
  isArchived,
  normalizedGroup,
  resolvedGhCommand,
  rootWorkspaces,
  worktreesOf,
  type IssueSource,
  type Workspace,
  type WorkspaceCommand,
  type WorkStatus,
} from './workspace.ts'

/**
 * Refuses an id already in the list. Rejecting duplicates only at load would let a double-add
 * write a file the next launch refuses and no in-app action can repair.
 */
export function add(list: readonly Workspace[], workspace: Workspace): Workspace[] | null {
  if (list.some((w) => w.id === workspace.id)) return null
  return [...list, workspace]
}

/**
 * Index just past the parent and any worktrees already grouped under it — where a new child is
 * inserted to keep the parent's block contiguous. Archived children still count: they are still in the list, and
 * skipping them would insert the new worktree into the middle of the parent's block.
 */
function insertionIndexForChild(list: readonly Workspace[], parentIndex: number, parentID: string): number {
  let index = parentIndex + 1
  while (index < list.length && list[index]?.parentID === parentID) index += 1
  return index
}

/**
 * Insert a worktree just past its parent's existing block, so the flat stored array stays
 * grouped and the JSON reads
 * top-down — unlike plain `add`, which is right for a top-level workspace but would leave a
 * worktree tacked onto the end of the file, away from its parent. Refuses (returns `null`) when
 * `parentID` is missing or names no workspace in the list, or when `workspace.id` is already
 * present (same convention as `add`).
 */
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
  // Deduped: a repeated id would otherwise be spliced and emitted twice, producing the
  // duplicate-id config the next `load()` rejects.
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

/** Moves a worktree in front of the sibling `beforeID`, or after its last sibling when that is `null`.
 * Refuses an anchor that is not a sibling: a worktree never changes parent. */
export function moveWorktree(list: readonly Workspace[], id: string, beforeID: string | null): Workspace[] | null {
  const moved = list.find((w) => w.id === id)
  if (!moved || moved.parentID === null) return null
  const siblings = worktreesOf(list, moved.parentID).filter((w) => w.id !== id)
  const anchor = beforeID === null ? siblings.at(-1) : siblings.find((w) => w.id === beforeID)
  if (!anchor) return null
  return list.flatMap((w) => {
    if (w.id === id) return []
    if (w.id !== anchor.id) return [w]
    return beforeID === null ? [w, moved] : [moved, w]
  })
}

export function setGroup(list: readonly Workspace[], id: string, group: string | null): Workspace[] | null {
  const index = list.findIndex((w) => w.id === id)
  if (index === -1) return null
  const normalized = normalizedGroup(group)
  return list.map((w, i) => (i === index ? { ...w, group: normalized } : w))
}

/** `at` is reference-date seconds, from `toReferenceDate` in `configFile.ts` — not Unix milliseconds. */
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

/** No Swift app counterpart — invented for the row context menu. */
export function rename(list: readonly Workspace[], id: string, name: string): Workspace[] | null {
  const trimmed = name.trim()
  const index = list.findIndex((w) => w.id === id)
  if (index === -1 || trimmed === '') return null
  return list.map((w, i) => (i === index ? { ...w, name: trimmed } : w))
}

/**
 * `WorkspaceStore.swift:236-240`: precondition is only that `id`
 * exists — unlike most setters here, re-saving the same status is harmless, so a no-op write is
 * not refused.
 */
export function setWorkStatus(list: readonly Workspace[], id: string, status: WorkStatus | null): Workspace[] | null {
  const index = list.findIndex((w) => w.id === id)
  if (index === -1) return null
  return list.map((w, i) => (i === index ? { ...w, workStatus: status } : w))
}

/** Like `setWorkStatus`, only that `id` exists: re-saving the same value is harmless. A permanent
 * workspace stays unparked. Parking takes a worktree off hold. */
export function setParked(list: readonly Workspace[], id: string, parked: boolean): Workspace[] | null {
  const target = list.find((w) => w.id === id)
  if (target === undefined) return null
  const next = parked && !target.permanent
  return list.map((w) => (w === target ? { ...w, parked: next, onHold: w.onHold && !next } : w))
}

/** Worktrees only. A worktree is on hold or parked, not both, so putting it on hold unparks it. */
export function setOnHold(list: readonly Workspace[], id: string, onHold: boolean): Workspace[] | null {
  const target = list.find((w) => w.id === id)
  if (target === undefined || target.parentID === null) return null
  return list.map((w) => (w === target ? { ...w, onHold, parked: w.parked && !onHold } : w))
}

/** Like `setParked`. A permanent workspace cannot be parked, so making one permanent unparks it. */
export function setPermanent(list: readonly Workspace[], id: string, permanent: boolean): Workspace[] | null {
  const index = list.findIndex((w) => w.id === id)
  if (index === -1) return null
  return list.map((w, i) => (i === index ? { ...w, permanent, parked: w.parked && !permanent } : w))
}

/**
 * `WorkspaceStore.swift:382-386`: storing `[]` keeps the key
 * present-but-empty rather than clearing it to `null` — the two are distinct on disk.
 */
export function setCommands(
  list: readonly Workspace[],
  id: string,
  commands: readonly WorkspaceCommand[],
): Workspace[] | null {
  const index = list.findIndex((w) => w.id === id)
  if (index === -1) return null
  return list.map((w, i) => (i === index ? { ...w, commands: [...commands] } : w))
}

export interface WorkspaceSettingsPatch {
  claudeCommand: string | null
  remoteCommand: string | null
  /** Resolved (trimmed, blank→null) before it is written, so an emptied field drops the key. */
  ghCommand: string | null
  /** Resolved (trimmed, blank→null) before it is written; a non-blank value must pass `isValidDefaultURLSetting`. */
  browserURL: string | null
  /** Resolved (trimmed, blank→null) before it is written. */
  archiveCommand: string | null
  /** Always an explicit boolean: the settings sheet never leaves the tri-state (absent means on)
   * after a save (`WorkspaceSettingsView.swift:77,148,212`). */
  autoPullOnActivate: boolean
  /** Explicit after a save, like `autoPullOnActivate`. */
  issuesEnabled: boolean
  issueSource: IssueSource
  /** Resolved (trimmed, blank→null) before it is written. */
  fizzyBoardID: string | null
  /** Explicit after a save, which also clears the legacy `pullRequestsEnabled` (`WorkspaceStore.swift:419`). */
  pullRequestsFilter: PullRequestFilter
}

export interface SettingsOutcome {
  list: Workspace[]
  /**
   * The target's own id when either resolved setting changed, plus any cascaded worktree children
   * whose resolved remote command changed; main evicts these. The cascade stays remote-only — a
   * `claudeCommand`-only edit never touches a child — because it exists for the remote prefix
   * specifically, not for `claudeCommand` in general.
   */
  changedIDs: string[]
  /**
   * `changedIDs`, plus the target when only its resolved `gh` command changed: that edit leaves the
   * running sessions alone, but every pull request answer read with the old tool word is stale.
   */
  pullRequestIDs: string[]
}

/** `resolvedRemoteCommand` (`Workspace.swift:291-294`): trim, blank→null. Shared with `configFile.ts`'s
 * decode, which resolves the same field at read time — the two have to agree, since
 * `setWorkspaceSettings`'s cascade below compares resolved values to decide what to evict. */
export function resolveCommand(value: string | null): string | null {
  const trimmed = value?.trim() ?? ''
  return trimmed === '' ? null : trimmed
}

/**
 * `WorkspaceStore.swift:412-459`, narrowed from the Swift app's
 * seven-field settings sheet to the two fields Steward honours; `claudeCommand` and
 * `remoteCommand` are each resolved (trimmed, blank→null) before being written, matching how
 * `remoteCommand` is already resolved at decode time.
 *
 * The remote-command cascade ships as one unit, not field-by-field: it cascades to
 * worktree children only when the *resolved* remote value actually changed, skips plain
 * worktrees on a *set* (non-null) but still reaches them on a *clear* (null), and compares
 * resolved values throughout so a stray-whitespace edit can't spuriously evict a session.
 * Dropping any one of those three conditions produces either a spurious full-tree resave or a
 * plain worktree stuck on a stale remote prefix forever.
 */
export function setWorkspaceSettings(
  list: readonly Workspace[],
  id: string,
  settings: WorkspaceSettingsPatch,
): SettingsOutcome | null {
  const index = list.findIndex((w) => w.id === id)
  if (index === -1) return null

  const target = list[index] as Workspace
  const previousClaude = resolveCommand(target.claudeCommand)
  const previousRemote = resolveCommand(target.remoteCommand)
  const claudeCommand = resolveCommand(settings.claudeCommand)
  const remoteCommand = resolveCommand(settings.remoteCommand)

  const next = list.map((w, i) =>
    i === index
      ? {
          ...w,
          claudeCommand,
          remoteCommand,
          ghCommand: resolveCommand(settings.ghCommand),
          browserURL: resolveCommand(settings.browserURL),
          archiveCommand: resolveCommand(settings.archiveCommand),
          autoPullOnActivate: settings.autoPullOnActivate,
          issuesEnabled: settings.issuesEnabled,
          issueSource: settings.issueSource,
          fizzyBoardID: resolveCommand(settings.fizzyBoardID),
          pullRequestsFilter: settings.pullRequestsFilter,
          pullRequestsEnabled: null,
        }
      : w,
  )
  const ghChanged = resolvedGhCommand(target) !== resolvedGhCommand(next[index] as Workspace)
  const withPullRequestIDs = (changedIDs: string[]): string[] =>
    ghChanged && !changedIDs.includes(id) ? [...changedIDs, id] : changedIDs
  if (remoteCommand === previousRemote) {
    // No remote-command cascade to run, but the target itself still needs evicting when only
    // `claudeCommand` moved — an empty `changedIDs` here would leave that edit unapplied to the
    // running session.
    const changedIDs = claudeCommand === previousClaude ? [] : [id]
    return { list: next, changedIDs, pullRequestIDs: withPullRequestIDs(changedIDs) }
  }

  const changedIDs = [id]
  const cascaded = new Map<string, Workspace>()
  for (const child of allWorktreesOf(list, id)) {
    if (!(remoteCommand === null || !child.plainWorktree)) continue
    if (resolveCommand(child.remoteCommand) === remoteCommand) continue
    cascaded.set(child.id, { ...child, remoteCommand })
    changedIDs.push(child.id)
  }

  const withCascade = cascaded.size === 0 ? next : next.map((w) => cascaded.get(w.id) ?? w)
  return { list: withCascade, changedIDs, pullRequestIDs: withPullRequestIDs(changedIDs) }
}
