import type { Workspace } from './workspace.ts'

export type DecodeResult = { ok: true; workspaces: Workspace[] } | { ok: false; error: string }

/**
 * Strips `//` and block comments, string-aware so a marker inside a string literal (or an
 * escaped quote) survives. Ruling P6: this is deliberately not a full JSON5 parser — single-
 * quoted strings and unquoted keys are left alone, which makes them invalid JSON downstream.
 */
function stripComments(text: string): string {
  let out = ''
  let inString = false
  let i = 0
  while (i < text.length) {
    const ch = text.charAt(i)
    if (inString) {
      out += ch
      if (ch === '\\') {
        out += text.charAt(i + 1)
        i += 2
        continue
      }
      if (ch === '"') inString = false
      i += 1
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      i += 1
      continue
    }
    if (ch === '/' && text.charAt(i + 1) === '/') {
      i += 2
      while (i < text.length && text.charAt(i) !== '\n') i += 1
      continue
    }
    if (ch === '/' && text.charAt(i + 1) === '*') {
      i += 2
      while (i < text.length && !(text.charAt(i) === '*' && text.charAt(i + 1) === '/')) i += 1
      i += 2
      continue
    }
    out += ch
    i += 1
  }
  return out
}

/** String-aware removal of a comma followed only by whitespace before `]` or `}`. */
function stripTrailingCommas(text: string): string {
  let out = ''
  let inString = false
  let i = 0
  while (i < text.length) {
    const ch = text.charAt(i)
    if (inString) {
      out += ch
      if (ch === '\\') {
        out += text.charAt(i + 1)
        i += 2
        continue
      }
      if (ch === '"') inString = false
      i += 1
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      i += 1
      continue
    }
    if (ch === ',') {
      let j = i + 1
      while (j < text.length && /\s/.test(text.charAt(j))) j += 1
      if (text.charAt(j) === ']' || text.charAt(j) === '}') {
        i += 1
        continue
      }
    }
    out += ch
    i += 1
  }
  return out
}

export function jsonPrepass(text: string): string {
  return stripTrailingCommas(stripComments(text))
}

/**
 * A present, non-null value for a modeled optional field must be the accepted type — survey §2
 * rule 3: a wrong type for a modeled field fails the whole decode, same as Swift's `JSONDecoder`
 * throwing. Absent or explicit `null` still takes the default.
 */
function decodeWorkspace(raw: unknown): Workspace | null {
  if (typeof raw !== 'object' || raw === null) return null
  const record = raw as Record<string, unknown>
  const {
    id,
    name,
    path,
    parentID: rawParentID,
    group: rawGroup,
    archivedAt: rawArchivedAt,
    plainWorktree: rawPlainWorktree,
    claudeCommand: rawClaudeCommand,
    remoteCommand: rawRemoteCommand,
  } = record
  if (typeof id !== 'string' || typeof name !== 'string' || typeof path !== 'string') return null

  if (rawParentID !== undefined && rawParentID !== null && typeof rawParentID !== 'string') return null
  const parentID = typeof rawParentID === 'string' ? rawParentID : null

  if (rawGroup !== undefined && rawGroup !== null && typeof rawGroup !== 'string') return null
  const group = typeof rawGroup === 'string' ? rawGroup : null

  // `archivedAt` is a Swift `Date?` (`.deferredToDate` — a bare number, not an ISO string).
  // P5-R9: only a number is accepted; any other present type fails the whole decode, same as
  // every other wrong-typed field.
  if (rawArchivedAt !== undefined && rawArchivedAt !== null && typeof rawArchivedAt !== 'number') {
    return null
  }
  const archivedAt = typeof rawArchivedAt === 'number' ? rawArchivedAt : null

  if (rawPlainWorktree !== undefined && rawPlainWorktree !== null && typeof rawPlainWorktree !== 'boolean') {
    return null
  }
  const plainWorktree = rawPlainWorktree === true

  if (rawClaudeCommand !== undefined && rawClaudeCommand !== null && typeof rawClaudeCommand !== 'string') {
    return null
  }
  const claudeCommand = typeof rawClaudeCommand === 'string' ? rawClaudeCommand : null

  if (rawRemoteCommand !== undefined && rawRemoteCommand !== null && typeof rawRemoteCommand !== 'string') {
    return null
  }
  const trimmedRemoteCommand = typeof rawRemoteCommand === 'string' ? rawRemoteCommand.trim() : ''
  const remoteCommand = trimmedRemoteCommand === '' ? null : trimmedRemoteCommand

  // This phase-1 copy never modeled workStatus/commands (Task 13 retires it); a fixed null
  // keeps it satisfying the Workspace type without touching its decode logic.
  return {
    id,
    name,
    path,
    parentID,
    group,
    archivedAt,
    plainWorktree,
    claudeCommand,
    remoteCommand,
    workStatus: null,
    commands: null,
  }
}

function loadError(path: string, message: string): DecodeResult {
  return { ok: false, error: `Could not read ${path}: ${message}` }
}

/**
 * Ported from `WorkspaceStore.load()` (survey §2): all-or-nothing decoding of the hand-
 * editable `workspaces.json`. Empty/whitespace text is an empty list, not an error; any other
 * failure — bad JSON5, a missing required field, a duplicate id — fails the whole load.
 */
export function decodeWorkspaceFile(text: string, path: string): DecodeResult {
  if (text.trim() === '') return { ok: true, workspaces: [] }

  let parsed: unknown
  try {
    parsed = JSON.parse(jsonPrepass(text))
  } catch (error) {
    return loadError(path, error instanceof Error ? error.message : String(error))
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return loadError(path, 'expected a JSON object with a "workspaces" array')
  }
  const rawWorkspaces = (parsed as Record<string, unknown>).workspaces
  if (!Array.isArray(rawWorkspaces)) {
    return loadError(path, '"workspaces" must be an array')
  }

  const workspaces: Workspace[] = []
  const seenIDs = new Set<string>()
  for (const raw of rawWorkspaces) {
    const workspace = decodeWorkspace(raw)
    if (workspace === null) {
      return loadError(
        path,
        'a workspace is missing a required "id", "name", or "path" string, or has a wrong-typed field',
      )
    }
    if (seenIDs.has(workspace.id)) {
      return { ok: false, error: `Duplicate workspace id "${workspace.id}" in ${path}; ids must be unique.` }
    }
    seenIDs.add(workspace.id)
    workspaces.push(workspace)
  }

  return { ok: true, workspaces }
}
