import type { PullRequestFilter } from './githubPullRequest.ts'

/**
 * `Steward/Models/Workspace.swift:493-496`'s manual-status enum. Its on-disk raw values are
 * kebab-case config tokens (`"waiting-for-author-reply"`, …) — `configFile.ts` maps between
 * those and these camelCase identifiers at decode/encode time; nothing here writes the wire form.
 */
export type WorkStatus = 'waitingForAuthorReply' | 'waitingForCI' | 'workOnItLater'

/** `IssueSource` (`Workspace.swift:441-453`). The on-disk tokens are these same strings. */
export type IssueSource = 'github' | 'fizzy'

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
  // Absent reads as null. The CLI run in place of `gh` (e.g. `ghe`), stored as typed — read
  // `resolvedGhCommand`, which trims and falls back to `gh`.
  ghCommand: string | null
  // Absent reads as null. The Browser view's opening address, stored as typed — read
  // `resolvedBrowserURL`, which trims and falls back to `about:blank` (`Workspace.swift:115`).
  browserURL: string | null
  // Absent reads as null; no resolver — set only by "Set Status", read directly (Workspace.swift:132).
  workStatus: WorkStatus | null
  // Absent reads as null, distinct from `[]` (a stored empty array survives as present-but-empty).
  // Read `commandList` rather than this field directly.
  commands: WorkspaceCommand[] | null
  // Absent reads as null, which means on (`Workspace.swift:228`) — read `autoPullsOnActivate`
  // rather than this field directly. The tri-state (absent/false/true) has to survive a
  // round-trip through `configFile.ts` unchanged: Steward and StewardX read each other's
  // `workspaces.json`, so a write that turned an absent key into `true` would be invisible.
  autoPullOnActivate: boolean | null
  // Absent reads as null, which means on — read `showsIssues`.
  issuesEnabled: boolean | null
  // Absent reads as null, which means GitHub — read `resolvedIssueSource`.
  issueSource: IssueSource | null
  // Absent reads as null; trimmed at decode time, a whitespace-only value collapsing to null.
  fizzyBoardID: string | null
  // Legacy, superseded by `pullRequestsFilter`; consulted only when that is absent. A settings save clears it.
  pullRequestsEnabled: boolean | null
  // Absent reads as null — read `resolvedPullRequestsFilter`. On disk `noPullRequests` is `"none"`.
  pullRequestsFilter: PullRequestFilter | null
  // Not part of the on-disk shape or the Swift model: the main-process bridge stamps this with
  // the stored spelling of `path` (e.g. `~/code/steward`) before expanding `path` itself, so the
  // sidebar can show what Steward shows without doing path arithmetic in the renderer.
  displayPath?: string
}

export function isArchived(workspace: Workspace): boolean {
  return workspace.archivedAt !== null
}

/**
 * Retention window before an archived worktree is permanently deleted: one week. Port of
 * `WorkspaceStore.archiveRetention` (`WorkspaceStore.swift:243`).
 *
 * **Seconds, not milliseconds** — the unit `archivedAt` is stored in. A Swift `Date?` encoded by
 * `.deferredToDate` is a bare count of *reference-date seconds* (`configFile.ts`'s
 * `toReferenceDate`), so everything on this clock is seconds and a millisecond value read as one
 * puts every archive roughly 31 years past its deadline.
 */
export const ARCHIVE_RETENTION = 7 * 24 * 60 * 60

/**
 * Whether the archive auto-purge may ever take this row: an archived **worktree**, never an archived
 * root. P6-R41 — Steward's own `archivedWorktrees` (`WorkspaceStore.swift:205`) filters on
 * `isArchived` alone, and this deliberately diverges from it. Archive is offered only on a
 * worktree's row menu (`sidebarMenus.ts`: "a worktree's only way out is Archive"), so a root can be
 * archived only by hand-editing the config — and the purge's licence to force comes from P6-R3,
 * which grants it because the archived modal states the deadline per row. Nobody was ever shown that
 * deadline for a root, so the purge has no licence over one.
 *
 * Read by the purge and by the archived modal's caption both, so a row that promises a deletion date
 * and a row the purge will actually take are decided by one rule.
 */
export function isPurgeableArchive(workspace: Workspace): boolean {
  return isArchived(workspace) && workspace.parentID !== null
}

/**
 * Ids of archived worktrees whose retention window has elapsed by `now` — the set the auto-purge
 * force-deletes. Port of `WorkspaceStore.expiredArchivedIDs` (`WorkspaceStore.swift:245-261`), with
 * P6-R41's narrowing: an archived worktree expires once `now` is **at least** `retention` past its
 * `archivedAt`.
 *
 * `now` is in the same reference-date seconds as `archivedAt`, and is a parameter rather than a
 * defaulted `Date.now()` reading for two reasons: the cutoff is then testable with no clock, and —
 * because the conversion lives in `configFile.ts`, which `workspace.ts` cannot import without a
 * cycle — the one production caller is forced to spell `toReferenceDate` out where a reviewer sees
 * it next to the units it has to match.
 */
export function expiredArchivedIDs(
  list: readonly Workspace[],
  now: number,
  retention: number = ARCHIVE_RETENTION,
): string[] {
  const expired: string[] = []
  for (const workspace of list) {
    const { archivedAt } = workspace
    if (archivedAt === null || !isPurgeableArchive(workspace)) continue
    if (now - archivedAt >= retention) expired.push(workspace.id)
  }
  return expired
}

/** `commands ?? []` (`Workspace.swift:204-206`) — every reader goes through this instead of re-spelling the collapse. */
export function commandList(workspace: Workspace): readonly WorkspaceCommand[] {
  return workspace.commands ?? []
}

/**
 * `autoPullOnActivate ?? true` (`Workspace.autoPullsOnActivate`, `Workspace.swift:228`) — absent
 * means on. Every reader goes through this instead of re-spelling the collapse.
 */
export function autoPullsOnActivate(workspace: Workspace): boolean {
  return workspace.autoPullOnActivate ?? true
}

/**
 * `Workspace.resolvedGhCommand` (`Workspace.swift:211-215`): trimmed, blank or absent → `gh`, so an
 * emptied field can't produce a command line with no leading word. A trusted command word, never
 * quoted where it is interpolated, so a shell alias resolves.
 */
export function resolvedGhCommand(workspace: Workspace): string {
  const trimmed = workspace.ghCommand?.trim() ?? ''
  return trimmed === '' ? 'gh' : trimmed
}

/** `Workspace.resolvedBrowserURL` (`Workspace.swift:234-239`): trimmed, blank or absent → `about:blank`. */
export function resolvedBrowserURL(workspace: Workspace): string {
  const trimmed = workspace.browserURL?.trim() ?? ''
  return trimmed === '' ? 'about:blank' : trimmed
}

/** `issuesEnabled ?? true` (`Workspace.showsIssues`, `Workspace.swift:222`). */
export function showsIssues(workspace: Workspace): boolean {
  return workspace.issuesEnabled ?? true
}

/** `issueSource ?? .github` (`Workspace.resolvedIssueSource`, `Workspace.swift:258`). */
export function resolvedIssueSource(workspace: Workspace): IssueSource {
  return workspace.issueSource ?? 'github'
}

/**
 * `Workspace.resolvedPullRequestsFilter` (`Workspace.swift:250-253`): the filter when set, else Mine —
 * unless the legacy toggle was turned off, which a config from before the filter existed still says.
 */
export function resolvedPullRequestsFilter(workspace: Workspace): PullRequestFilter {
  if (workspace.pullRequestsFilter !== null) return workspace.pullRequestsFilter
  return workspace.pullRequestsEnabled === false ? 'noPullRequests' : 'mine'
}

/**
 * Whether this workspace is a worktree backed by a real `git worktree` on disk — a child of a
 * repo, as opposed to a plain worktree that only shares its parent's folder. False for a
 * top-level workspace and for a plain worktree. Port of `Workspace.isGitBackedWorktree`
 * (`Workspace.swift:192`): the gate the archive and permanent-delete paths use, so a plain
 * worktree's shared parent folder is never touched by `git worktree remove`.
 */
export function isGitBackedWorktree(workspace: Workspace): boolean {
  return workspace.parentID !== null && !workspace.plainWorktree
}

/**
 * `isGitBackedWorktree && !isArchived` (`Workspace.isLiveGitWorktree`, `Workspace.swift:199`) —
 * the form the background detectors scope themselves on, distinct from `isGitBackedWorktree`
 * deliberately: an archived worktree stays in the store for its retention week, and detection
 * must not keep polling it, while the archive/delete paths need the non-live form because that
 * is exactly when they run.
 */
export function isLiveGitWorktree(workspace: Workspace): boolean {
  return isGitBackedWorktree(workspace) && !isArchived(workspace)
}

/**
 * Build the `Workspace` for a git worktree created under a parent repo. Port of
 * `Workspace.forWorktree` (`Workspace.swift:366`): the name doubles as the branch and the leaf
 * folder, `parentID` links it to the repo so the sidebar nests it, and `path` is stored
 * tilde-abbreviated like every other stored path. `id` is generated by the caller — this module
 * stays pure, no I/O.
 *
 * `commands` is copied from the parent verbatim: `null` (never had commands) stays `null`, and a
 * present-but-empty `[]` stays `[]` — both decode back to no buttons, but they are different on
 * disk. `remoteCommand` is copied too, since a worktree runs where its repo runs.
 *
 * `ghCommand` is snapshotted verbatim for the same reason: a worktree points at the same repo as its
 * parent, so an enterprise repo's worktree needs the same `gh` alias or its panes can't reach the
 * instance at all.
 *
 * `browserURL` is snapshotted verbatim too: a worktree of a project usually serves the same dev
 * server address. The child then owns and edits it like any other setting.
 */
export function forWorktree(
  id: string,
  name: string,
  path: string,
  home: string,
  parentID: string,
  commands: WorkspaceCommand[] | null = null,
  remoteCommand: string | null = null,
  ghCommand: string | null = null,
  browserURL: string | null = null,
): Workspace {
  return {
    id,
    name,
    path: abbreviateTilde(path, home),
    parentID,
    group: null,
    archivedAt: null,
    plainWorktree: false,
    claudeCommand: null,
    remoteCommand,
    ghCommand,
    browserURL,
    workStatus: null,
    commands,
    autoPullOnActivate: null,
    issuesEnabled: null,
    issueSource: null,
    fizzyBoardID: null,
    pullRequestsEnabled: null,
    pullRequestsFilter: null,
  }
}

/**
 * Build the `Workspace` for a "plain" (non-git) worktree of a non-git workspace. Port of
 * `Workspace.forPlainWorktree` (`Workspace.swift:399`): the child shares its parent's folder —
 * `parentPath` is the parent's already-stored (tilde-abbreviated) `path`, copied verbatim, unless
 * `subpath` roots the child at a folder inside it (`projects/dashboard`). `plainWorktree: true`
 * marks the child so every git code path skips it. `id` is generated by the caller, same as
 * `forWorktree`.
 *
 * `commands` is copied, same verbatim rule as `forWorktree`. There is deliberately no
 * `remoteCommand`: a remote workspace cannot have plain worktrees at all, since a prefixed
 * command drops the Claude session pinning they depend on. No `ghCommand` either: a non-git folder
 * has no repo for GitHub operations (`Workspace.swift:387`).
 *
 * `browserURL` is snapshotted verbatim (`Workspace.swift:406`): it is the same project, so the new
 * space starts at the same dev-server address.
 */
export function forPlainWorktree(
  id: string,
  name: string,
  parentPath: string,
  parentID: string,
  subpath: string = '',
  commands: WorkspaceCommand[] | null = null,
  browserURL: string | null = null,
): Workspace {
  return {
    id,
    name,
    path: subpath === '' ? parentPath : `${parentPath}/${subpath}`,
    parentID,
    group: null,
    archivedAt: null,
    plainWorktree: true,
    claudeCommand: null,
    remoteCommand: null,
    ghCommand: null,
    browserURL,
    workStatus: null,
    commands,
    autoPullOnActivate: null,
    issuesEnabled: null,
    issueSource: null,
    fizzyBoardID: null,
    pullRequestsEnabled: null,
    pullRequestsFilter: null,
  }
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
