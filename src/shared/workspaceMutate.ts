/**
 * The one `workspaces:mutate` payload shape — one channel, not eight — and its dispatch onto the
 * pure mutations in `workspaceMutations.ts`. Shared because both the
 * preload bridge and the main handler need the `Mutation` type, and both `validateMutation` and
 * `applyMutation` are pure — no disk, no Electron, no IPC — same as the functions they dispatch to.
 */
import {
  add,
  archive,
  idsToRemove,
  moveRoots,
  moveWorktree,
  remove,
  rename,
  setCommands,
  setGroup,
  setOnHold,
  setParked,
  setPermanent,
  setWorkspaceSettings,
  setWorkStatus,
  unarchive,
  type WorkspaceSettingsPatch,
} from './workspaceMutations.ts'
import { isValidDefaultURLSetting } from './browserAddress.ts'
import { WORK_STATUSES } from './status.ts'
import type { Workspace, WorkspaceCommand, WorkStatus } from './workspace.ts'

export type Mutation =
  | { op: 'add'; workspace: Workspace }
  | { op: 'remove'; ids: string[] }
  | { op: 'moveRoots'; ids: string[]; beforeID: string | null; group: string | null }
  | { op: 'moveWorktree'; id: string; beforeID: string | null }
  | { op: 'setGroup'; id: string; group: string | null }
  | { op: 'archive'; id: string }
  | { op: 'unarchive'; id: string }
  | { op: 'rename'; id: string; name: string }
  | { op: 'setWorkStatus'; id: string; status: WorkStatus | null }
  | { op: 'setParked'; id: string; parked: boolean }
  | { op: 'setOnHold'; id: string; onHold: boolean }
  | { op: 'setPermanent'; id: string; permanent: boolean }
  | { op: 'setCommands'; id: string; commands: WorkspaceCommand[] }
  | { op: 'setWorkspaceSettings'; id: string; settings: WorkspaceSettingsPatch }

export type MutateOutcome = { outcome: 'written' } | { outcome: 'refused' } | { outcome: 'failed'; error: string }

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
}

function isWorkStatus(value: unknown): value is WorkStatus {
  return typeof value === 'string' && (WORK_STATUSES as readonly string[]).includes(value)
}

function isNullableWorkStatus(value: unknown): value is WorkStatus | null {
  return value === null || isWorkStatus(value)
}

function isWorkspaceCommand(value: unknown): value is WorkspaceCommand {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate.name === 'string' && typeof candidate.command === 'string' && isNullableString(candidate.shortcut)
  )
}

function isWorkspaceCommandArray(value: unknown): value is WorkspaceCommand[] {
  return Array.isArray(value) && value.every(isWorkspaceCommand)
}

function isNullableWorkspaceCommandArray(value: unknown): value is WorkspaceCommand[] | null {
  return value === null || isWorkspaceCommandArray(value)
}

function isWorkspaceSettingsPatch(value: unknown): value is WorkspaceSettingsPatch {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Record<string, unknown>
  return (
    isNullableString(candidate.claudeCommand) &&
    isNullableString(candidate.remoteCommand) &&
    isNullableString(candidate.ghCommand) &&
    isNullableString(candidate.browserURL) &&
    (candidate.browserURL === null || isValidDefaultURLSetting(candidate.browserURL)) &&
    isNullableString(candidate.archiveCommand) &&
    typeof candidate.autoPullOnActivate === 'boolean' &&
    typeof candidate.issuesEnabled === 'boolean' &&
    (candidate.issueSource === 'github' || candidate.issueSource === 'fizzy') &&
    isNullableString(candidate.fizzyBoardID) &&
    (candidate.pullRequestsFilter === 'all' ||
      candidate.pullRequestsFilter === 'mine' ||
      candidate.pullRequestsFilter === 'noPullRequests')
  )
}

/** As loose as the on-disk decode (`configFile.ts`'s `decodeWorkspace`) is strict: this only has to
 * keep a malformed payload from reaching a mutation, not re-validate what the write's own re-parse
 * (`configStore.ts`'s `writeWorkspacesUnqueued`) will refuse anyway. */
function isWorkspace(value: unknown): value is Workspace {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate.id === 'string' &&
    typeof candidate.name === 'string' &&
    typeof candidate.path === 'string' &&
    isNullableString(candidate.parentID) &&
    isNullableString(candidate.group) &&
    (candidate.archivedAt === null || typeof candidate.archivedAt === 'number') &&
    typeof candidate.plainWorktree === 'boolean' &&
    typeof candidate.parked === 'boolean' &&
    typeof candidate.onHold === 'boolean' &&
    typeof candidate.permanent === 'boolean' &&
    isNullableString(candidate.claudeCommand) &&
    isNullableString(candidate.remoteCommand) &&
    isNullableWorkStatus(candidate.workStatus) &&
    isNullableWorkspaceCommandArray(candidate.commands)
  )
}

/** The payload arrives over IPC as `unknown` (`writeOpenFiles` in `configStore.ts` is the existing
 * precedent) — an unrecognized `op` or a missing/mistyped field returns `null` rather than throwing. */
export function validateMutation(payload: unknown): Mutation | null {
  if (typeof payload !== 'object' || payload === null) return null
  const candidate = payload as Record<string, unknown>

  switch (candidate.op) {
    case 'add':
      return isWorkspace(candidate.workspace) ? { op: 'add', workspace: candidate.workspace } : null
    // Removal has one channel, `workspaces:remove`, which holds the gate, checks the whole
    // cascade's unsaved buffers and asks. Accepting it here would be a second way in with none of
    // the three. The op stays in `Mutation` because that handler calls `applyMutationDetailed`
    // directly, which the renderer cannot reach.
    case 'remove':
      return null
    case 'moveRoots':
      return isStringArray(candidate.ids) && isNullableString(candidate.beforeID) && isNullableString(candidate.group)
        ? { op: 'moveRoots', ids: candidate.ids, beforeID: candidate.beforeID, group: candidate.group }
        : null
    case 'moveWorktree':
      return typeof candidate.id === 'string' && isNullableString(candidate.beforeID)
        ? { op: 'moveWorktree', id: candidate.id, beforeID: candidate.beforeID }
        : null
    case 'setGroup':
      return typeof candidate.id === 'string' && isNullableString(candidate.group)
        ? { op: 'setGroup', id: candidate.id, group: candidate.group }
        : null
    case 'archive':
      return typeof candidate.id === 'string' ? { op: 'archive', id: candidate.id } : null
    case 'unarchive':
      return typeof candidate.id === 'string' ? { op: 'unarchive', id: candidate.id } : null
    case 'rename':
      return typeof candidate.id === 'string' && typeof candidate.name === 'string'
        ? { op: 'rename', id: candidate.id, name: candidate.name }
        : null
    case 'setWorkStatus':
      return typeof candidate.id === 'string' && isNullableWorkStatus(candidate.status)
        ? { op: 'setWorkStatus', id: candidate.id, status: candidate.status }
        : null
    case 'setParked':
      return typeof candidate.id === 'string' && typeof candidate.parked === 'boolean'
        ? { op: 'setParked', id: candidate.id, parked: candidate.parked }
        : null
    case 'setOnHold':
      return typeof candidate.id === 'string' && typeof candidate.onHold === 'boolean'
        ? { op: 'setOnHold', id: candidate.id, onHold: candidate.onHold }
        : null
    case 'setPermanent':
      return typeof candidate.id === 'string' && typeof candidate.permanent === 'boolean'
        ? { op: 'setPermanent', id: candidate.id, permanent: candidate.permanent }
        : null
    case 'setCommands':
      return typeof candidate.id === 'string' && isWorkspaceCommandArray(candidate.commands)
        ? { op: 'setCommands', id: candidate.id, commands: candidate.commands }
        : null
    case 'setWorkspaceSettings':
      return typeof candidate.id === 'string' && isWorkspaceSettingsPatch(candidate.settings)
        ? { op: 'setWorkspaceSettings', id: candidate.id, settings: candidate.settings }
        : null
    default:
      return null
  }
}

export interface MutationResult {
  list: Workspace[]
  /** Only set by `setWorkspaceSettings` — the ids whose resolved remote command changed (self
   * plus any cascaded children). The main-process caller reads this to evict sessions;
   * the other eight ops leave it `undefined`. */
  changedIDs?: string[]
  /** Only set by `setWorkspaceSettings`: the ids whose pull request answers are stale (`SettingsOutcome.pullRequestIDs`). */
  pullRequestIDs?: string[]
  /** Only set by `remove`: every id the removal took, cascaded worktree children included. */
  removedIDs?: string[]
}

/**
 * The full dispatch, ops routed through one function so `setWorkspaceSettings`'s cascade info
 * isn't thrown away (ruling: widen the dispatch rather than add a second entry point that only
 * covers one op). `applyMutation` below is a thin wrapper so the other eight ops' call sites —
 * `configStore.ts`'s `mutateWorkspaces`, keyed to `Workspace[] | null` — need no change.
 */
export function applyMutationDetailed(
  list: readonly Workspace[],
  mutation: Mutation,
  at: number,
): MutationResult | null {
  switch (mutation.op) {
    case 'add': {
      const next = add(list, mutation.workspace)
      return next === null ? null : { list: next }
    }
    case 'remove': {
      const ids = new Set<string>()
      for (const id of mutation.ids) {
        for (const cascaded of idsToRemove(list, id)) ids.add(cascaded)
      }
      const next = remove(list, ids)
      return next === null ? null : { list: next, removedIDs: [...ids] }
    }
    case 'moveRoots': {
      const next = moveRoots(list, mutation.ids, mutation.beforeID, mutation.group)
      return next === null ? null : { list: next }
    }
    case 'moveWorktree': {
      const next = moveWorktree(list, mutation.id, mutation.beforeID)
      return next === null ? null : { list: next }
    }
    case 'setGroup': {
      const next = setGroup(list, mutation.id, mutation.group)
      return next === null ? null : { list: next }
    }
    case 'archive': {
      const next = archive(list, mutation.id, at)
      return next === null ? null : { list: next }
    }
    case 'unarchive': {
      const next = unarchive(list, mutation.id)
      return next === null ? null : { list: next }
    }
    case 'rename': {
      const next = rename(list, mutation.id, mutation.name)
      return next === null ? null : { list: next }
    }
    case 'setWorkStatus': {
      const next = setWorkStatus(list, mutation.id, mutation.status)
      return next === null ? null : { list: next }
    }
    case 'setParked': {
      const next = setParked(list, mutation.id, mutation.parked)
      return next === null ? null : { list: next }
    }
    case 'setOnHold': {
      const next = setOnHold(list, mutation.id, mutation.onHold)
      return next === null ? null : { list: next }
    }
    case 'setPermanent': {
      const next = setPermanent(list, mutation.id, mutation.permanent)
      return next === null ? null : { list: next }
    }
    case 'setCommands': {
      const next = setCommands(list, mutation.id, mutation.commands)
      return next === null ? null : { list: next }
    }
    case 'setWorkspaceSettings': {
      const outcome = setWorkspaceSettings(list, mutation.id, mutation.settings)
      return outcome === null ? null : { list: outcome.list, changedIDs: outcome.changedIDs, pullRequestIDs: outcome.pullRequestIDs }
    }
  }
}

/** `at` is reference-date seconds (`toReferenceDate` in `configFile.ts`), used only by `archive`. */
export function applyMutation(list: readonly Workspace[], mutation: Mutation, at: number): Workspace[] | null {
  const result = applyMutationDetailed(list, mutation, at)
  return result === null ? null : result.list
}
