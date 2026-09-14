/**
 * `Steward/Models/Workspace.swift:493-496`'s manual-status enum. Its on-disk raw values are
 * kebab-case config tokens (`"waiting-for-author-reply"`, …) — `configFile.ts` maps between
 * those and these camelCase identifiers at decode/encode time; nothing here writes the wire form.
 */
export type WorkStatus = 'waitingForAuthorReply' | 'waitingForCI' | 'workOnItLater'

/** Ported from `Steward/Models/Workspace.swift:417-431`. No id: identity is positional (survey-settings §6 item 8). */
export interface WorkspaceCommand {
  name: string
  command: string
  // Absent reads as null. A hand-editable token like "cmd+shift+b" (#90) — Steward parses it into
  // a key equivalent + modifiers separately (Task 8) and ignores one that doesn't parse rather
  // than erroring, so any string is accepted here verbatim, valid token or not.
  shortcut: string | null
}

/** Ported from `Steward/Models/Workspace.swift`. See the phase-1 survey, section 1. */
export interface Workspace {
  id: string
  name: string
  path: string
  parentID: string | null
  group: string | null
  // A Swift `Date?` encoded by the default `JSONEncoder` (`.deferredToDate`) is a bare number
  // of reference-date seconds, never an ISO string. P5-R9: refused at parse if it is anything
  // else, so this field is narrower than the on-disk JSON type it comes from.
  archivedAt: number | null
  // `Bool?`, absent reads as false (Steward/Models/Workspace.swift:123).
  plainWorktree: boolean
  // Absent reads as null (Steward/Models/Workspace.swift).
  claudeCommand: string | null
  // Absent reads as null; trimmed at decode time, with a whitespace-only value collapsing to
  // null, so a blank edit doesn't change behaviour (survey §7, Workspace.swift:291-294).
  remoteCommand: string | null
  // Absent reads as null; no resolver — set only by "Set Status", read directly (Workspace.swift:132).
  workStatus: WorkStatus | null
  // Absent reads as null, distinct from `[]` (a stored empty array survives as present-but-empty).
  // Read `commandList` rather than this field directly.
  commands: WorkspaceCommand[] | null
  // Not part of the on-disk shape or the Swift model: the main-process bridge stamps this with
  // the stored spelling of `path` (e.g. `~/code/steward`) before expanding `path` itself, so the
  // sidebar can show what Steward shows without doing path arithmetic in the renderer.
  displayPath?: string
}

export function isArchived(workspace: Workspace): boolean {
  return workspace.archivedAt !== null
}

/** `commands ?? []` (`Workspace.swift:204-206`) — every reader goes through this instead of re-spelling the collapse. */
export function commandList(workspace: Workspace): readonly WorkspaceCommand[] {
  return workspace.commands ?? []
}

/**
 * Survey §3: trimmed, interior newlines flattened to spaces, blank collapses to null. Splits on
 * everything Swift's `Character.isNewline` does (Unicode line/paragraph separators included),
 * not just `\r\n`/`\r`/`\n`. Port of `Workspace.normalizedGroup`.
 */
export function normalizedGroup(name: string | null): string | null {
  if (name === null) return null
  const flattened = name
    .split(/\r\n|[\n\v\f\r\u0085\u2028\u2029]/)
    .filter((line) => line.length > 0)
    .join(' ')
  const trimmed = flattened.trim()
  return trimmed === '' ? null : trimmed
}

export function resolvedGroup(workspace: Workspace): string | null {
  return normalizedGroup(workspace.group)
}

/** Only a literal leading `~` or `~/...` expands — everything else is left untouched. */
export function expandTilde(path: string, home: string): string {
  if (path === '~') return home
  if (path.startsWith('~/')) return home + path.slice(1)
  return path
}

/**
 * The inverse of `expandTilde`, and how a new workspace's `path` is stored (`Workspace.forFolder`).
 * Only `home` itself and what is genuinely under it abbreviate: the `/` in the prefix test is what
 * keeps `/Users/adiX/y` from becoming `~X/y`.
 */
export function abbreviateTilde(path: string, home: string): string {
  if (home === '') return path
  if (path === home) return '~'
  return path.startsWith(home + '/') ? '~' + path.slice(home.length) : path
}

/** The ids of the genuine top-level workspaces — those with no `parentID`. */
function topLevelIDs(list: readonly Workspace[]): Set<string> {
  const ids = new Set<string>()
  for (const workspace of list) {
    if (workspace.parentID === null) ids.add(workspace.id)
  }
  return ids
}

/**
 * The top-level workspaces, in file order. A workspace is a root when it has no `parentID`, and
 * *defensively* also when its `parentID` doesn't name a genuine top-level workspace — a
 * dangling reference, a self-reference, or a two-deep nesting — so a hand-edited orphan surfaces
 * at top level rather than vanishing from the sidebar entirely (`WorkspaceStore.rootWorkspaces`).
 */
export function rootWorkspaces(list: readonly Workspace[]): Workspace[] {
  const tops = topLevelIDs(list)
  return list.filter((workspace) => {
    const { parentID } = workspace
    return parentID === null || !tops.has(parentID)
  })
}

/**
 * The active (non-archived) worktrees of `rootID`, in file order. Empty unless `rootID` is a
 * genuine top-level workspace, mirroring `rootWorkspaces`'s defensive rule: a workspace that
 * only surfaced as a root because its own `parentID` didn't resolve has no worktrees of its own.
 */
export function worktreesOf(list: readonly Workspace[], rootID: string): Workspace[] {
  if (!topLevelIDs(list).has(rootID)) return []
  return list.filter((workspace) => workspace.parentID === rootID && !isArchived(workspace))
}

/**
 * Every worktree nested under `rootID`, archived ones included (`WorkspaceStore.allWorktrees(of:)`,
 * survey-store §2 line 174) — what a cascading top-level delete and the settings-sheet remote-command
 * cascade both need, since neither may skip an archived child. Same top-level guard as `worktreesOf`,
 * so a worktree's own id (never a genuine top-level root) yields nothing — cascades only ever go down.
 */
export function allWorktreesOf(list: readonly Workspace[], rootID: string): Workspace[] {
  if (!topLevelIDs(list).has(rootID)) return []
  return list.filter((workspace) => workspace.parentID === rootID)
}

/**
 * Whether any plain worktree of `workspace` shares its exact folder. That is the case Steward
 * adopts the non-git parent as a Claude space for, before the sharing starts
 * (`Steward/Git/WorktreeCoordinator.swift:419-423`, survey §8.22): once a child runs `claude` in
 * the same cwd, the parent's `--continue` would resume the child's conversation instead of its
 * own. A plain worktree rooted at a sub-folder has a cwd of its own and does not count — the
 * `subpath.isEmpty` half of Steward's condition.
 */
export function hasFolderSharingChild(list: readonly Workspace[], workspace: Workspace, home: string): boolean {
  const path = expandTilde(workspace.path, home)
  return list.some(
    (child) =>
      child.plainWorktree && child.parentID === workspace.id && expandTilde(child.path, home) === path,
  )
}
