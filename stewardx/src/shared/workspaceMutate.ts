/**
 * The one `workspaces:mutate` payload shape (ruling P5-R13: one channel, not eight) and its
 * dispatch onto Task 3's pure mutations (`workspaceMutations.ts`). Shared because both the
 * preload bridge and the main handler need the `Mutation` type, and both `validateMutation` and
 * `applyMutation` are pure — no disk, no Electron, no IPC — same as the functions they dispatch to.
 */
import {
  add,
  addWorktree,
  archive,
  idsToRemove,
  moveRoots,
  remove,
  rename,
  setGroup,
  unarchive,
} from './workspaceMutations.ts'
import type { Workspace } from './workspace.ts'

export type Mutation =
  | { op: 'add'; workspace: Workspace }
  | { op: 'addWorktree'; workspace: Workspace }
  | { op: 'remove'; ids: string[] }
  | { op: 'moveRoots'; ids: string[]; beforeID: string | null; group: string | null }
  | { op: 'setGroup'; id: string; group: string | null }
  | { op: 'archive'; id: string }
  | { op: 'unarchive'; id: string }
  | { op: 'rename'; id: string; name: string }

export type MutateOutcome = { outcome: 'written' } | { outcome: 'refused' } | { outcome: 'failed'; error: string }

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
}

/** As loose as the on-disk decode (`configFile.ts`'s `decodeWorkspace`) is strict: this only has to
 * keep a malformed payload from reaching a mutation, not re-validate what `writeWorkspaces`'s own
 * re-parse will refuse anyway. */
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
    isNullableString(candidate.claudeCommand) &&
    isNullableString(candidate.remoteCommand)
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
    case 'addWorktree':
      return isWorkspace(candidate.workspace) ? { op: 'addWorktree', workspace: candidate.workspace } : null
    case 'remove':
      return isStringArray(candidate.ids) ? { op: 'remove', ids: candidate.ids } : null
    case 'moveRoots':
      return isStringArray(candidate.ids) && isNullableString(candidate.beforeID) && isNullableString(candidate.group)
        ? { op: 'moveRoots', ids: candidate.ids, beforeID: candidate.beforeID, group: candidate.group }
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
    default:
      return null
  }
}

/** `at` is reference-date seconds (`toReferenceDate` in `configFile.ts`), used only by `archive`. */
export function applyMutation(list: readonly Workspace[], mutation: Mutation, at: number): Workspace[] | null {
  switch (mutation.op) {
    case 'add':
      return add(list, mutation.workspace)
    case 'addWorktree':
      return addWorktree(list, mutation.workspace)
    case 'remove': {
      const ids = new Set<string>()
      for (const id of mutation.ids) {
        for (const cascaded of idsToRemove(list, id)) ids.add(cascaded)
      }
      return remove(list, ids)
    }
    case 'moveRoots':
      return moveRoots(list, mutation.ids, mutation.beforeID, mutation.group)
    case 'setGroup':
      return setGroup(list, mutation.id, mutation.group)
    case 'archive':
      return archive(list, mutation.id, at)
    case 'unarchive':
      return unarchive(list, mutation.id)
    case 'rename':
      return rename(list, mutation.id, mutation.name)
  }
}
