/**
 * Pure statics for the New Worktree sheet (`src/renderer/newWorktreeSheet.ts`), ported from
 * `Steward/Views/NewWorktreeSheet.swift` and `RenameBranchSheet.swift`. No DOM, no Electron, no
 * `node:` module — every I/O source (git, the filesystem, a folder panel) is the caller's, so this
 * file is testable with fixtures alone. The rename sheet reuses `worktreeNameLabel` and
 * `canUseWorktreeName` verbatim (`RenameBranchSheet.canRename`'s reason for being a pure static).
 */
import { generate, isValid, suggestedNameForFileName, suggestedNameForPromptText, NAMES } from './worktreeName.ts'
import { expandTilde, type IssueSource, type Workspace } from './workspace.ts'
import { containerFor } from './worktreeFlows.ts'
import type { ExistingWorktreesResult } from './gitWorktree.ts'
import type { RemoteListRead } from './remoteList.ts'

/**
 * The names already taken, or `null` while that set is still loading. `null` is deliberately not
 * the same as an empty set: an empty set asserts "nothing is taken", which the taken-name check
 * would wrongly enforce against a `for-each-ref` still in flight. `null` skips that check instead —
 * format validity is enough until the real set arrives, and git catches any race at creation.
 */
export type UsedNames = ReadonlySet<string> | null

type NameStatus = 'empty' | 'invalid' | 'unchanged' | 'taken' | 'available'

/** One classification both `worktreeNameLabel` and `canUseWorktreeName` read off, so the button can
 *  never be enabled for a name whose label doesn't say `Available.` — the two literally can't drift. */
function classifyWorktreeName(name: string, usedNames: UsedNames, currentName: string | null): NameStatus {
  const trimmed = name.trim()
  if (trimmed === '') return 'empty'
  if (!isValid(trimmed)) return 'invalid'
  if (currentName !== null && trimmed === currentName) return 'unchanged'
  if (usedNames !== null && usedNames.has(trimmed)) return 'taken'
  return 'available'
}

const NAME_STATUS_LABEL: Record<NameStatus, string> = {
  empty: 'Enter a name.',
  invalid: 'Not a valid branch/folder name.',
  unchanged: 'Enter a new name.',
  taken: 'That name is already taken.',
  available: 'Available.',
}

/**
 * The validation label under a worktree-name field — five states (ported from
 * `WorktreeNameValidationLabel`). `currentName` is the rename sheet's own name being edited
 * *from*; the New Worktree sheet always creates a fresh name and leaves it `null`.
 */
export function worktreeNameLabel(name: string, usedNames: UsedNames, currentName: string | null = null): string {
  return NAME_STATUS_LABEL[classifyWorktreeName(name, usedNames, currentName)]
}

/** Whether Create/Rename may fire for `name` — the same rules the label explains, never looser. */
export function canUseWorktreeName(name: string, usedNames: UsedNames, currentName: string | null = null): boolean {
  return classifyWorktreeName(name, usedNames, currentName) === 'available'
}

/**
 * A fresh, known-unused name for the Blank tab's suggest button (`nextSuggestedName`). `current` is
 * trimmed and folded into the exclusion set (even while `usedNames` hasn't loaded) so a click always
 * lands on a different name than what's already in the field.
 */
export function nextSuggestedWorktreeName(
  usedNames: UsedNames,
  current: string,
  pool: readonly string[] = NAMES,
  random: () => number = Math.random,
): string {
  const excluded = new Set(usedNames ?? [])
  const trimmed = current.trim()
  if (trimmed !== '') excluded.add(trimmed)
  return generate(excluded, pool, random)
}

export interface PromptNameState {
  readonly name: string
  readonly auto: string
}

/**
 * The Prompt tab's "auto until the user takes over" rule (`nextPromptName`): while the field still
 * equals the last auto value — including the initial empty/empty — both become the name derived
 * from the new `contents`; once they differ, the user has edited the name and it's left untouched.
 */
export function nextPromptName(contents: string, current: string, auto: string): PromptNameState {
  if (current !== auto) return { name: current, auto }
  const derived = suggestedNameForPromptText(contents)
  return { name: derived, auto: derived }
}

/**
 * The Prompt tab's `(name, auto)` pair after a file replaces the whole prompt (`promptNameAfterFileLoad`):
 * always renames, after the file's own name when that carries signal, otherwise after the loaded text —
 * the same derivation `nextPromptName` would apply to fresh contents, which is what the fallback reuses.
 * A file-derived name is stored as a take-over (`auto` left `""`, differing from the non-empty `name`),
 * which is what carries the name past the re-derivation the new text would otherwise trigger the moment
 * the change handler next runs. The name is resolved here, at load time, rather than left to that
 * handler — which never fires when the loaded text happens to match what's already in the box.
 */
export function promptNameAfterFileLoad(fileName: string, contents: string): PromptNameState {
  const fromFileName = suggestedNameForFileName(fileName)
  if (fromFileName !== '') return { name: fromFileName, auto: '' }
  return nextPromptName(contents, '', '')
}

/** Gates the Prompt tab's Create on non-whitespace text — a file load with no readable text has nothing to run. */
export function promptHasContents(contents: string): boolean {
  return contents.trim() !== ''
}

/**
 * The Existing tab's list: `result` minus every workspace's path — archived rows included, since
 * those come back through the archive modal, not here (so `workspaces` is never pre-filtered by
 * `isArchived` before being handed in). An `unavailable` listing passes straight through unfiltered:
 * there's nothing to filter, and the failure is what the tab has to show.
 *
 * Matched on `resolvePath`'s result, not the raw string: git already reports each worktree's path
 * symlink-resolved, but a workspace's stored path is only tilde-expanded, so a repo reached through
 * a symlink needs its stored path resolved too before the two can be compared. `resolvePath` is
 * injected (real callers pass a `realpath`-with-fallback) so this stays pure and fixture-testable.
 */
export function unaddedWorktrees(
  result: ExistingWorktreesResult,
  workspaces: readonly Workspace[],
  home: string,
  resolvePath: (path: string) => string,
): ExistingWorktreesResult {
  if (result.type === 'unavailable') return result
  const added = new Set(workspaces.map((workspace) => resolvePath(expandTilde(workspace.path, home))))
  return {
    type: 'worktrees',
    worktrees: result.worktrees.filter((worktree) => !added.has(resolvePath(worktree.path))),
  }
}

/**
 * The names already taken in a **repository** parent — the union the Blank tab, and the ⇧-click
 * quick create, validate a generated or typed name against: this parent's live worktree children,
 * every local branch (`existingBranchNames`), and every directory entry left behind in the
 * worktree container — a folder a removed worktree left behind still blocks the name,
 * even with no branch or row left pointing at it.
 *
 * `existingBranchNames` and `readdir` are injected so the union is fixture-tested without a repo;
 * real callers pass git's `for-each-ref` and `node:fs`'s `readdir` (the latter already resolved to
 * `[]` on a missing container).
 */
export async function usedWorktreeNamesForRepo(
  parent: Workspace,
  children: readonly Workspace[],
  repoPath: string,
  worktreesFolder: string | null,
  existingBranchNames: (repo: string) => Promise<ReadonlySet<string>>,
  readContainer: (path: string) => Promise<readonly string[]>,
): Promise<Set<string>> {
  const used = new Set(children.map((child) => child.name))
  for (const name of await existingBranchNames(repoPath)) used.add(name)
  for (const entry of await readContainer(containerFor(parent, repoPath, worktreesFolder))) used.add(entry)
  return used
}

/**
 * The names already taken among a **non-git** parent's plain worktrees, archived ones included — a
 * plain worktree makes nothing on disk, so a duplicate sidebar label is the only collision, and an
 * archived name would collide the moment it came back. `children` is `allWorktreesOf`'s result, not
 * `worktreesOf`'s.
 */
export function usedWorktreeNamesForPlainParent(children: readonly Workspace[]): Set<string> {
  return new Set(children.map((child) => child.name))
}

/** The sheet's six sources, in the Swift picker's order. */
export type NewWorktreeTab = 'blank' | 'existing' | 'issue' | 'pullRequest' | 'prompt' | 'linear'

/**
 * `showsPullRequestTab`: pull requests on *and* a repo to check one out of. Combined here rather than
 * at the call site so the two cannot be passed out of step.
 */
export function showsPullRequestTab(showsPullRequests: boolean, isPlainWorktree: boolean): boolean {
  return showsPullRequests && !isPlainWorktree
}

/**
 * The Issue tab needs the Issues pane on. A plain worktree has no remote to discover GitHub issues
 * from, so only a Fizzy board — configured per workspace, needing no repo — keeps the tab there.
 */
export function showsIssueTab(issuesEnabled: boolean, isPlainWorktree: boolean, source: IssueSource): boolean {
  return issuesEnabled && (!isPlainWorktree || source === 'fizzy')
}

/** Linear is a global personal source, like Prompt, so no workspace setting gates it. */
export function newWorktreeTabs(isPlainWorktree: boolean, showsIssues: boolean, showsPullRequests: boolean): NewWorktreeTab[] {
  const tabs: NewWorktreeTab[] = ['blank']
  if (!isPlainWorktree) tabs.push('existing')
  if (showsIssues) tabs.push('issue')
  if (showsPullRequestTab(showsPullRequests, isPlainWorktree)) tabs.push('pullRequest')
  tabs.push('prompt', 'linear')
  return tabs
}

/** `filterIssues`: case-insensitive substring over `#<number>` and the title. A blank search keeps all. */
export function filterIssues<T extends { readonly number: number; readonly title: string }>(issues: readonly T[], search: string): readonly T[] {
  const query = search.trim().toLowerCase()
  if (query === '') return issues
  return issues.filter((issue) => `#${issue.number}`.includes(query) || issue.title.toLowerCase().includes(query))
}

/**
 * `resolvePullRequest`: the selection resolved against the list *on screen* — the default list while
 * the search box is blank, the search results otherwise — so Create never fires for a row not shown.
 */
export function resolvePullRequest<T extends { readonly url: string }>(
  url: string | null,
  search: string,
  mine: RemoteListRead<T> | null,
  found: RemoteListRead<T> | null,
): T | null {
  if (url === null) return null
  const displayed = search.trim() === '' ? mine : found
  if (displayed === null || displayed.status !== 'ok') return null
  return displayed.items.find((item) => item.url === url) ?? null
}

export type LinearKeySaveOutcome = 'blank' | 'saved' | 'failed'

/** `linearKeySaveOutcome`: a blank entry never reaches the store, so it cannot clear a stored key by accident. */
export async function linearKeySaveOutcome(input: string, save: (key: string) => Promise<boolean>): Promise<LinearKeySaveOutcome> {
  const key = input.trim()
  if (key === '') return 'blank'
  return (await save(key)) ? 'saved' : 'failed'
}
