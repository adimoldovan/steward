import { NATURAL_SORT } from './naturalSort.ts'
import type { WorkspaceCommand } from './workspace.ts'

/**
 * One palette file row. `name` is `relativePath`'s last `/` segment; `path` is the absolute path
 * the row opens.
 */
export interface PaletteFileMatch {
  path: string
  relativePath: string
}

export interface PaletteResults {
  commands: WorkspaceCommand[]
  files: PaletteFileMatch[]
}

// Larger than any realistic match offset, so a body/path-tier match never outranks a name-tier
// one (`CommandPaletteMatcher.swift:111-114`).
const BODY_PENALTY = 1_000_000

/** The last `/`-segment of a file match's path — what ranks and what shows have to agree. */
export function fileName(file: PaletteFileMatch): string {
  const index = file.relativePath.lastIndexOf('/')
  return index === -1 ? file.relativePath : file.relativePath.slice(index + 1)
}

function matchOffset(query: string, text: string): number | null {
  const offset = text.toLowerCase().indexOf(query.toLowerCase())
  return offset === -1 ? null : offset
}

function commandScore(command: WorkspaceCommand, query: string): number | null {
  const nameOffset = matchOffset(query, command.name)
  if (nameOffset !== null) return nameOffset
  const bodyOffset = matchOffset(query, command.command)
  return bodyOffset === null ? null : BODY_PENALTY + bodyOffset
}

function fileScore(file: PaletteFileMatch, query: string): number | null {
  const nameOffset = matchOffset(query, fileName(file))
  if (nameOffset !== null) return nameOffset
  const pathOffset = matchOffset(query, file.relativePath)
  return pathOffset === null ? null : BODY_PENALTY + pathOffset
}

/**
 * Port of `CommandPaletteMatcher.results` (`CommandPaletteMatcher.swift:42-71`). Case-insensitive
 * substring matching, not fuzzy subsequence matching: a name-tier match always outranks a
 * body/path-tier one, and within a tier a lower offset (earlier match) ranks first, with
 * `NATURAL_SORT` as the tie-break. An empty/whitespace-only query returns every command in input
 * order, unsorted and unfiltered, and no files. Files are truncated to `fileLimit` after sorting.
 */
export function results(
  query: string,
  commands: readonly WorkspaceCommand[],
  files: readonly PaletteFileMatch[],
  fileLimit = 50,
): PaletteResults {
  const trimmed = query.trim()
  if (trimmed === '') return { commands: [...commands], files: [] }

  const matchedCommands = commands
    .map((command) => ({ command, score: commandScore(command, trimmed) }))
    .filter((entry): entry is { command: WorkspaceCommand; score: number } => entry.score !== null)
    .sort((a, b) => a.score - b.score || NATURAL_SORT.compare(a.command.name, b.command.name))
    .map((entry) => entry.command)

  const matchedFiles = files
    .map((file) => ({ file, score: fileScore(file, trimmed) }))
    .filter((entry): entry is { file: PaletteFileMatch; score: number } => entry.score !== null)
    .sort((a, b) => a.score - b.score || NATURAL_SORT.compare(a.file.relativePath, b.file.relativePath))
    .slice(0, fileLimit)
    .map((entry) => entry.file)

  return { commands: matchedCommands, files: matchedFiles }
}

export function isEmpty(results: PaletteResults): boolean {
  return results.commands.length === 0 && results.files.length === 0
}

/** One ⌘O row: the workspace, and the text under its name — a worktree's parent, a root's path. */
export interface WorkspaceMatch {
  id: string
  name: string
  detail: string
}

/**
 * ⌘O's ranking, on `results()`'s rules: the name tier before the detail tier, an earlier match
 * first, `NATURAL_SORT` to break a tie. An empty query keeps every row in input order.
 */
export function workspaceResults<T extends WorkspaceMatch>(query: string, workspaces: readonly T[]): T[] {
  const trimmed = query.trim()
  if (trimmed === '') return [...workspaces]
  return workspaces
    .map((workspace) => {
      const nameOffset = matchOffset(trimmed, workspace.name)
      const detailOffset = nameOffset === null ? matchOffset(trimmed, workspace.detail) : null
      const score = nameOffset ?? (detailOffset === null ? null : BODY_PENALTY + detailOffset)
      return { workspace, score }
    })
    .filter((entry): entry is { workspace: T; score: number } => entry.score !== null)
    .sort((a, b) => a.score - b.score || NATURAL_SORT.compare(a.workspace.name, b.workspace.name))
    .map((entry) => entry.workspace)
}
