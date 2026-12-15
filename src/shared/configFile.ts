import { jsonPrepass } from './decodeConfig.ts'
import { resolveCommand } from './workspaceMutations.ts'
import type { PullRequestFilter } from './githubPullRequest.ts'
import type { IssueSource, WorkspaceCommand, WorkStatus } from './workspace.ts'
import type { Workspace } from './workspace.ts'

/**
 * What to do about a `workspaces.json` that will not parse. Both surfaces that report it say this —
 * the sidebar's banner and the main process's refusal to act on a config it could not read — so it
 * is defined once: two copies of one sentence drift, and the user is meant to recognize the second
 * showing from the first.
 */
export const CONFIG_ERROR_HINT = 'Fix ~/.config/steward/workspaces.json — the app will pick it up.'

/**
 * `WorkStatus`'s Codable raw values (`Steward/Models/Workspace.swift:493-496`) — the Swift app's own
 * on-disk tokens, kept exactly as spelled there, plus `waiting-for-review` in that same style. The
 * TS union (`workspace.ts`) favors camelCase identifiers instead, so decode and encode translate
 * between the two; nothing else in this file should touch these strings directly.
 */
const WORK_STATUS_RAW: Record<WorkStatus, string> = {
  waitingForAuthorReply: 'waiting-for-author-reply',
  waitingForCI: 'waiting-for-ci',
  waitingForReview: 'waiting-for-review',
  workOnItLater: 'work-on-it-later',
}
/** `PullRequestFilter`'s raw values: only `noPullRequests` is spelled differently on disk. */
const PULL_REQUESTS_FILTER_RAW: Record<PullRequestFilter, string> = { all: 'all', mine: 'mine', noPullRequests: 'none' }
const PULL_REQUESTS_FILTER_FROM_RAW = new Map<string, PullRequestFilter>(
  Object.entries(PULL_REQUESTS_FILTER_RAW).map(([filter, raw]) => [raw, filter as PullRequestFilter]),
)
const WORK_STATUS_FROM_RAW = new Map<string, WorkStatus>(
  Object.entries(WORK_STATUS_RAW).map(([status, raw]) => [raw, status as WorkStatus]),
)

export interface ConfigDocument {
  /** The whole parsed file object, kept verbatim. */
  readonly raw: Record<string, unknown>
  /** The typed view, in file order. */
  readonly workspaces: readonly Workspace[]
}

export type ParseResult = { ok: true; document: ConfigDocument } | { ok: false; error: string }

/**
 * Swift's `.deferredToDate` reference date, 2001-01-01T00:00:00Z, in Unix seconds.
 */
export const UNIX_EPOCH_TO_REFERENCE_DATE = 978_307_200

export function toReferenceDate(unixMilliseconds: number): number {
  return unixMilliseconds / 1000 - UNIX_EPOCH_TO_REFERENCE_DATE
}

/**
 * Field-by-field decode. An entry this cannot decode is a load error (a string), not `null`: a
 * dropped row here would delete the workspace from the user's file on the next save.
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
    ghCommand: rawGhCommand,
    browserURL: rawBrowserURL,
    archiveCommand: rawArchiveCommand,
    workStatus: rawWorkStatus,
    parked: rawParked,
    onHold: rawOnHold,
    permanent: rawPermanent,
    commands: rawCommands,
    autoPullOnActivate: rawAutoPullOnActivate,
    issuesEnabled: rawIssuesEnabled,
    issueSource: rawIssueSource,
    fizzyBoardID: rawFizzyBoardID,
    pullRequestsEnabled: rawPullRequestsEnabled,
    pullRequestsFilter: rawPullRequestsFilter,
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

  // A Swift `Date?` (`.deferredToDate`) is a bare number, never a string — even a
  // well-formed ISO date fails the whole decode, same as every other wrong-typed field.
  if (rawArchivedAt !== undefined && rawArchivedAt !== null && typeof rawArchivedAt !== 'number') {
    return fail(`"${id}" has a non-number "archivedAt"`)
  }
  const archivedAt = typeof rawArchivedAt === 'number' ? rawArchivedAt : null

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
  const remoteCommand = resolveCommand(typeof rawRemoteCommand === 'string' ? rawRemoteCommand : null)

  // A plain worktree shares its parent's folder, so it depends on Claude session pinning, and a
  // prefixed command drops the pin: the env var would be set on the Mac side of `orb`, and the
  // session store it names lives in the VM. No creation path can make this pair —
  // `forPlainWorktree` forces `remoteCommand` to null — so it reaches here only by hand or by
  // import, and refusing it says so rather than resuming whichever pane in the folder ran last and
  // reporting nothing.
  if (plainWorktree && remoteCommand !== null) {
    return fail(`"${id}" is a plain worktree with a "remoteCommand"`)
  }

  if (rawGhCommand !== undefined && rawGhCommand !== null && typeof rawGhCommand !== 'string') {
    return fail(`"${id}" has a non-string "ghCommand"`)
  }
  const ghCommand = typeof rawGhCommand === 'string' ? rawGhCommand : null

  if (rawArchiveCommand !== undefined && rawArchiveCommand !== null && typeof rawArchiveCommand !== 'string') {
    return fail(`"${id}" has a non-string "archiveCommand"`)
  }
  const archiveCommand = typeof rawArchiveCommand === 'string' ? resolveCommand(rawArchiveCommand) : null

  if (rawBrowserURL !== undefined && rawBrowserURL !== null && typeof rawBrowserURL !== 'string') {
    return fail(`"${id}" has a non-string "browserURL"`)
  }
  const browserURL = typeof rawBrowserURL === 'string' ? rawBrowserURL : null

  if (rawWorkStatus !== undefined && rawWorkStatus !== null && typeof rawWorkStatus !== 'string') {
    return fail(`"${id}" has a non-string "workStatus"`)
  }
  let workStatus: WorkStatus | null = null
  if (typeof rawWorkStatus === 'string') {
    const mapped = WORK_STATUS_FROM_RAW.get(rawWorkStatus)
    if (mapped === undefined) return fail(`"${id}" has an unknown "workStatus"`)
    workStatus = mapped
  }

  if (rawParked !== undefined && rawParked !== null && typeof rawParked !== 'boolean') {
    return fail(`"${id}" has a non-boolean "parked"`)
  }
  if (rawPermanent !== undefined && rawPermanent !== null && typeof rawPermanent !== 'boolean') {
    return fail(`"${id}" has a non-boolean "permanent"`)
  }
  const permanent = rawPermanent === true
  const parked = rawParked === true && !permanent

  if (rawOnHold !== undefined && rawOnHold !== null && typeof rawOnHold !== 'boolean') {
    return fail(`"${id}" has a non-boolean "onHold"`)
  }
  const onHold = rawOnHold === true && parentID !== null && !parked

  if (rawCommands !== undefined && rawCommands !== null && !Array.isArray(rawCommands)) {
    return fail(`"${id}" has a non-array "commands"`)
  }
  let commands: WorkspaceCommand[] | null = null
  if (Array.isArray(rawCommands)) {
    const decodedCommands: WorkspaceCommand[] = []
    for (const entry of rawCommands) {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        return fail(`"${id}" has a malformed "commands" entry`)
      }
      const { name: commandName, command: commandString, shortcut: rawShortcut } = entry as Record<string, unknown>
      if (typeof commandName !== 'string' || typeof commandString !== 'string') {
        return fail(`"${id}" has a malformed "commands" entry`)
      }
      if (rawShortcut !== undefined && rawShortcut !== null && typeof rawShortcut !== 'string') {
        return fail(`"${id}" has a malformed "commands" entry`)
      }
      const shortcut = typeof rawShortcut === 'string' ? rawShortcut : null
      decodedCommands.push({ name: commandName, command: commandString, shortcut })
    }
    commands = decodedCommands
  }

  if (
    rawAutoPullOnActivate !== undefined &&
    rawAutoPullOnActivate !== null &&
    typeof rawAutoPullOnActivate !== 'boolean'
  ) {
    return fail(`"${id}" has a non-boolean "autoPullOnActivate"`)
  }
  const autoPullOnActivate = typeof rawAutoPullOnActivate === 'boolean' ? rawAutoPullOnActivate : null

  if (rawIssuesEnabled !== undefined && rawIssuesEnabled !== null && typeof rawIssuesEnabled !== 'boolean') {
    return fail(`"${id}" has a non-boolean "issuesEnabled"`)
  }
  const issuesEnabled = typeof rawIssuesEnabled === 'boolean' ? rawIssuesEnabled : null

  if (rawIssueSource !== undefined && rawIssueSource !== null && rawIssueSource !== 'github' && rawIssueSource !== 'fizzy') {
    return fail(`"${id}" has an unknown "issueSource"`)
  }
  const issueSource: IssueSource | null = rawIssueSource === 'github' || rawIssueSource === 'fizzy' ? rawIssueSource : null

  if (rawFizzyBoardID !== undefined && rawFizzyBoardID !== null && typeof rawFizzyBoardID !== 'string') {
    return fail(`"${id}" has a non-string "fizzyBoardID"`)
  }
  const fizzyBoardID = resolveCommand(typeof rawFizzyBoardID === 'string' ? rawFizzyBoardID : null)

  if (rawPullRequestsEnabled !== undefined && rawPullRequestsEnabled !== null && typeof rawPullRequestsEnabled !== 'boolean') {
    return fail(`"${id}" has a non-boolean "pullRequestsEnabled"`)
  }
  const pullRequestsEnabled = typeof rawPullRequestsEnabled === 'boolean' ? rawPullRequestsEnabled : null

  let pullRequestsFilter: PullRequestFilter | null = null
  if (rawPullRequestsFilter !== undefined && rawPullRequestsFilter !== null) {
    const mapped = typeof rawPullRequestsFilter === 'string' ? PULL_REQUESTS_FILTER_FROM_RAW.get(rawPullRequestsFilter) : undefined
    if (mapped === undefined) return fail(`"${id}" has an unknown "pullRequestsFilter"`)
    pullRequestsFilter = mapped
  }

  return {
    id,
    name,
    path: workspacePath,
    parentID,
    group,
    archivedAt,
    plainWorktree,
    claudeCommand,
    remoteCommand,
    ghCommand,
    browserURL,
    archiveCommand,
    workStatus,
    parked,
    onHold,
    permanent,
    commands,
    autoPullOnActivate,
    issuesEnabled,
    issueSource,
    fizzyBoardID,
    pullRequestsEnabled,
    pullRequestsFilter,
  }
}

function decodeWorkspaceOrNull(raw: unknown): Workspace | null {
  const decoded = decodeWorkspace(raw, 0, '')
  return typeof decoded === 'string' ? null : decoded
}

/**
 * Ported from `WorkspaceStore.load()`: an empty or whitespace-only file is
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

  // The same limit as `decodeWorkspace`'s refusal, at the width docs/implementation-notes.md states it: no plain
  // worktrees for a remote workspace. The child carries no `remoteCommand` of its own, so it cannot
  // be caught one entry at a time — and it is the more harmful half of the pair. The child shares
  // its parent's folder, which for a remote workspace is the OrbStack bridge, and an unprefixed
  // pane runs there under the *Mac's* Claude account, against the VM's project. Keeping those two
  // identities apart is the whole point of a remote workspace.
  const byID = new Map(workspaces.map((workspace) => [workspace.id, workspace]))
  for (const workspace of workspaces) {
    if (!workspace.plainWorktree || workspace.parentID === null) continue
    const parent = byID.get(workspace.parentID)
    if (parent === undefined || parent.remoteCommand === null) continue
    return {
      ok: false,
      error: `Could not parse ${path}: "${workspace.id}" is a plain worktree of remote workspace "${parent.id}"`,
    }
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

type OptionalField =
  | 'parentID'
  | 'group'
  | 'archivedAt'
  | 'plainWorktree'
  | 'claudeCommand'
  | 'remoteCommand'
  | 'ghCommand'
  | 'browserURL'
  | 'archiveCommand'
  | 'workStatus'
  | 'parked'
  | 'onHold'
  | 'permanent'
  | 'commands'
  | 'autoPullOnActivate'
  | 'issuesEnabled'
  | 'issueSource'
  | 'fizzyBoardID'
  | 'pullRequestsEnabled'
  | 'pullRequestsFilter'

/** Swift's synthesized `Encodable` uses `encodeIfPresent`: a nil/false optional is omitted. */
const OPTIONAL_FIELD_DEFAULTS: Record<OptionalField, string | number | boolean | null> = {
  parentID: null,
  group: null,
  archivedAt: null,
  plainWorktree: false,
  claudeCommand: null,
  remoteCommand: null,
  ghCommand: null,
  browserURL: null,
  archiveCommand: null,
  workStatus: null,
  parked: false,
  onHold: false,
  permanent: false,
  commands: null,
  autoPullOnActivate: null,
  issuesEnabled: null,
  issueSource: null,
  fizzyBoardID: null,
  pullRequestsEnabled: null,
  pullRequestsFilter: null,
}

const OPTIONAL_FIELDS = Object.keys(OPTIONAL_FIELD_DEFAULTS) as OptionalField[]

/**
 * Equality for one optional field's stored value. Every field but `commands` is a primitive
 * (or null), where `===` is exactly "unchanged". `commands` is an array: two structurally-equal
 * but distinct arrays from independent decodes (the workspace's own value vs. its raw baseline)
 * are `!==` by reference, so without this an untouched `commands` key would be rewritten on every
 * save.
 */
function optionalFieldUnchanged(key: OptionalField, a: unknown, b: unknown): boolean {
  if (key !== 'commands') return a === b
  if (a === null || b === null) return a === b
  const left = a as readonly WorkspaceCommand[]
  const right = b as readonly WorkspaceCommand[]
  return (
    left.length === right.length &&
    left.every(
      (c, i) =>
        c.name === right[i]?.name && c.command === right[i]?.command && c.shortcut === right[i]?.shortcut,
    )
  )
}

/** `encodeIfPresent`-style: a null shortcut omits the key rather than writing `null` (`Workspace.swift:427`'s `String?`). */
function encodeCommand(c: WorkspaceCommand): Record<string, unknown> {
  const out: Record<string, unknown> = { name: c.name, command: c.command }
  if (c.shortcut !== null) out.shortcut = c.shortcut
  return out
}

/** The wire spelling for an optional field's domain value — `workStatus`, `pullRequestsFilter` and `commands` are
 * the only fields whose wire shape differs from their TS representation (see `WORK_STATUS_RAW`,
 * `PULL_REQUESTS_FILTER_RAW`, `encodeCommand`). */
function encodeOptionalField(key: OptionalField, value: unknown): unknown {
  if (key === 'workStatus') return value === null ? null : WORK_STATUS_RAW[value as WorkStatus]
  if (key === 'pullRequestsFilter') return value === null ? null : PULL_REQUESTS_FILTER_RAW[value as PullRequestFilter]
  if (key === 'commands') return value === null ? null : (value as readonly WorkspaceCommand[]).map(encodeCommand)
  return value
}

/** A workspace with no raw entry: only the required fields plus whatever isn't at its default. */
function encodeWorkspaceFields(workspace: Workspace): Record<string, unknown> {
  const fields: Record<string, unknown> = { id: workspace.id, name: workspace.name, path: workspace.path }
  for (const key of OPTIONAL_FIELDS) {
    const value = workspace[key] ?? OPTIONAL_FIELD_DEFAULTS[key]
    if (!optionalFieldUnchanged(key, value, OPTIONAL_FIELD_DEFAULTS[key])) fields[key] = encodeOptionalField(key, value)
  }
  return fields
}

/**
 * Merge by difference, not by overwrite. The raw entry is decoded back to a `Workspace`
 * and compared field by field against the new one; a field that didn't change is left exactly
 * as the raw entry had it (present or absent, trimmed or not), and a field that changed to its
 * default has its key deleted rather than written as `null`/`false`. A workspace nobody touched
 * serializes byte-identical to its raw entry, less an `onHold` that the decode ignored.
 */
function mergeWorkspace(rawEntry: Record<string, unknown> | undefined, workspace: Workspace): Record<string, unknown> {
  if (rawEntry === undefined) return encodeWorkspaceFields(workspace)

  const baseline = decodeWorkspaceOrNull(rawEntry)
  const merged: Record<string, unknown> = { ...rawEntry }
  merged.id = workspace.id
  merged.name = workspace.name
  merged.path = workspace.path

  for (const key of OPTIONAL_FIELDS) {
    const newValue = workspace[key] ?? OPTIONAL_FIELD_DEFAULTS[key]
    if (baseline !== null && optionalFieldUnchanged(key, newValue, baseline[key])) continue
    if (optionalFieldUnchanged(key, newValue, OPTIONAL_FIELD_DEFAULTS[key])) delete merged[key]
    else merged[key] = encodeOptionalField(key, newValue)
  }

  // The decode ignores an `onHold` beside `parked`. Left in the file, it would come back on Unpark.
  if (!workspace.onHold) delete merged.onHold

  // Never part of the on-disk shape (`workspace.ts`) — stamped by the main-process bridge.
  delete merged.displayPath
  return merged
}

/**
 * Never delete a field Steward does not model. Each workspace is merged by id onto a
 * copy of its raw entry (index alignment breaks on reorder/delete/add), and every other
 * top-level key of `document.raw` — e.g. `idleEviction` — survives untouched. A raw entry whose
 * id is absent from the new list is simply never visited, which is what a delete is.
 *
 * Formatting: keys sorted alphabetically at every level, two-space indent, slashes unescaped.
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

  const serializedWorkspaces = workspaces.map((workspace) => mergeWorkspace(rawByID.get(workspace.id), workspace))

  const output: Record<string, unknown> = { ...document.raw, workspaces: serializedWorkspaces }
  return JSON.stringify(sortKeysDeep(output), null, 2)
}
