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

function decodeWorkspace(raw: unknown): Workspace | null {
  if (typeof raw !== 'object' || raw === null) return null
  const record = raw as Record<string, unknown>
  const { id, name, path } = record
  if (typeof id !== 'string' || typeof name !== 'string' || typeof path !== 'string') return null

  const parentID = typeof record.parentID === 'string' ? record.parentID : null
  const group = typeof record.group === 'string' ? record.group : null
  const archivedAt = typeof record.archivedAt === 'string' ? record.archivedAt : null

  return { id, name, path, parentID, group, archivedAt }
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
      return loadError(path, 'a workspace is missing a required "id", "name", or "path" string')
    }
    if (seenIDs.has(workspace.id)) {
      return { ok: false, error: `Duplicate workspace id "${workspace.id}" in ${path}; ids must be unique.` }
    }
    seenIDs.add(workspace.id)
    workspaces.push(workspace)
  }

  return { ok: true, workspaces }
}
