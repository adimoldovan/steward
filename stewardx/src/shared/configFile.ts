import { jsonPrepass } from './decodeConfig.ts'
import type { Workspace } from './workspace.ts'

export interface ConfigDocument {
  /** The whole parsed file object, kept verbatim. */
  readonly raw: Record<string, unknown>
  /** The typed view, in file order. */
  readonly workspaces: readonly Workspace[]
}

export type ParseResult = { ok: true; document: ConfigDocument } | { ok: false; error: string }

/**
 * Swift's `.deferredToDate` reference date, 2001-01-01T00:00:00Z, in Unix seconds
 * (survey-store §1, §7.1).
 */
export const UNIX_EPOCH_TO_REFERENCE_DATE = 978_307_200

export function toReferenceDate(unixMilliseconds: number): number {
  return unixMilliseconds / 1000 - UNIX_EPOCH_TO_REFERENCE_DATE
}

export function fromReferenceDate(referenceSeconds: number): number {
  return (referenceSeconds + UNIX_EPOCH_TO_REFERENCE_DATE) * 1000
}

/**
 * Unlike `decodeConfig.ts`'s `decodeWorkspace`, an entry this cannot decode is a load error
 * (a string), not `null` — P5-R7: a dropped row here would delete the workspace from the user's
 * file on the next save, which was safe for Phase 1's read-only use and is not safe once
 * `configFile.ts` writes.
 */
function decodeWorkspace(raw: unknown, index: number, path: string): Workspace | string {
  const fail = (detail: string): string => `Could not parse ${path}: workspace at index ${index} ${detail}`

  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return fail('is not an object')
  }
  const record = raw as Record<string, unknown>
  const {
    id,
    name,
    path: workspacePath,
    parentID: rawParentID,
    group: rawGroup,
    archivedAt: rawArchivedAt,
    plainWorktree: rawPlainWorktree,
    claudeCommand: rawClaudeCommand,
    remoteCommand: rawRemoteCommand,
  } = record

  if (typeof id !== 'string' || typeof name !== 'string' || typeof workspacePath !== 'string') {
    return fail('is missing a required "id", "name", or "path" string')
  }

  if (rawParentID !== undefined && rawParentID !== null && typeof rawParentID !== 'string') {
    return fail(`"${id}" has a non-string "parentID"`)
  }
  const parentID = typeof rawParentID === 'string' ? rawParentID : null

  if (rawGroup !== undefined && rawGroup !== null && typeof rawGroup !== 'string') {
    return fail(`"${id}" has a non-string "group"`)
  }
  const group = typeof rawGroup === 'string' ? rawGroup : null

  const archivedAtType = typeof rawArchivedAt
  if (rawArchivedAt !== undefined && rawArchivedAt !== null && archivedAtType !== 'string' && archivedAtType !== 'number') {
    return fail(`"${id}" has an "archivedAt" that is neither a string nor a number`)
  }
  const archivedAt = typeof rawArchivedAt === 'string' || typeof rawArchivedAt === 'number' ? rawArchivedAt : null

  if (rawPlainWorktree !== undefined && rawPlainWorktree !== null && typeof rawPlainWorktree !== 'boolean') {
    return fail(`"${id}" has a non-boolean "plainWorktree"`)
  }
  const plainWorktree = rawPlainWorktree === true

  if (rawClaudeCommand !== undefined && rawClaudeCommand !== null && typeof rawClaudeCommand !== 'string') {
    return fail(`"${id}" has a non-string "claudeCommand"`)
  }
  const claudeCommand = typeof rawClaudeCommand === 'string' ? rawClaudeCommand : null

  if (rawRemoteCommand !== undefined && rawRemoteCommand !== null && typeof rawRemoteCommand !== 'string') {
    return fail(`"${id}" has a non-string "remoteCommand"`)
  }
  const trimmedRemoteCommand = typeof rawRemoteCommand === 'string' ? rawRemoteCommand.trim() : ''
  const remoteCommand = trimmedRemoteCommand === '' ? null : trimmedRemoteCommand

  return { id, name, path: workspacePath, parentID, group, archivedAt, plainWorktree, claudeCommand, remoteCommand }
}

/**
 * Ported from `WorkspaceStore.load()` (survey-store §4): an empty or whitespace-only file is
 * "freshly created, not yet written", not a parse failure.
 */
export function parseConfig(text: string, path: string): ParseResult {
  if (text.trim() === '') {
    return { ok: true, document: { raw: {}, workspaces: [] } }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(jsonPrepass(text))
  } catch (error) {
    return { ok: false, error: `Could not parse ${path}: ${error instanceof Error ? error.message : String(error)}` }
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: `Could not parse ${path}: expected a JSON object with a "workspaces" array` }
  }
  const raw = parsed as Record<string, unknown>
  const rawWorkspaces = raw.workspaces
  if (!Array.isArray(rawWorkspaces)) {
    return { ok: false, error: `Could not parse ${path}: "workspaces" must be an array` }
  }

  const workspaces: Workspace[] = []
  const seenIDs = new Set<string>()
  for (let index = 0; index < rawWorkspaces.length; index += 1) {
    const decoded = decodeWorkspace(rawWorkspaces[index], index, path)
    if (typeof decoded === 'string') {
      return { ok: false, error: decoded }
    }
    if (seenIDs.has(decoded.id)) {
      return { ok: false, error: `Duplicate workspace id "${decoded.id}" in ${path}; ids must be unique.` }
    }
    seenIDs.add(decoded.id)
    workspaces.push(decoded)
  }

  return { ok: true, document: { raw, workspaces } }
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep)
  if (typeof value === 'object' && value !== null) {
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = sortKeysDeep((value as Record<string, unknown>)[key])
    }
    return sorted
  }
  return value
}

/**
 * P5-R1: never delete a field StewardX does not model. Each workspace is merged by id onto a
 * copy of its raw entry (index alignment breaks on reorder/delete/add), and every other
 * top-level key of `document.raw` — e.g. `idleEviction` — survives untouched.
 *
 * Formatting matches Steward's `[.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]`
 * (survey-store §1): keys sorted alphabetically at every level, two-space indent.
 * `JSON.stringify` never escapes slashes, so that part needs no extra work.
 */
export function serializeConfig(document: ConfigDocument, workspaces: readonly Workspace[]): string {
  const rawByID = new Map<string, Record<string, unknown>>()
  if (Array.isArray(document.raw.workspaces)) {
    for (const entry of document.raw.workspaces) {
      if (typeof entry === 'object' && entry !== null && !Array.isArray(entry)) {
        const id = (entry as Record<string, unknown>).id
        if (typeof id === 'string') rawByID.set(id, entry as Record<string, unknown>)
      }
    }
  }

  const serializedWorkspaces = workspaces.map((workspace) => {
    const merged: Record<string, unknown> = { ...rawByID.get(workspace.id) }
    merged.id = workspace.id
    merged.name = workspace.name
    merged.path = workspace.path
    merged.parentID = workspace.parentID
    merged.group = workspace.group
    merged.plainWorktree = workspace.plainWorktree
    merged.claudeCommand = workspace.claudeCommand
    merged.remoteCommand = workspace.remoteCommand
    // P5-R2: on-disk `archivedAt` is a number of reference-date seconds. `Workspace.archivedAt`
    // tolerates a string on read (Phase 1); write only the number.
    merged.archivedAt = workspace.archivedAt === null ? null : Number(workspace.archivedAt)
    // Never part of the on-disk shape (`workspace.ts`) — stamped by the main-process bridge.
    delete merged.displayPath
    return merged
  })

  const output: Record<string, unknown> = { ...document.raw, workspaces: serializedWorkspaces }
  return JSON.stringify(sortKeysDeep(output), null, 2)
}
