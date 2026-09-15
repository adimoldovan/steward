/**
 * Pure statics for the New Worktree sheet (`src/renderer/newWorktreeSheet.ts`), ported from
 * `Steward/Views/NewWorktreeSheet.swift` and `RenameBranchSheet.swift`. No DOM, no Electron, no
 * `node:` module — every I/O source (git, the filesystem, a folder panel) is the caller's, so this
 * file is testable with fixtures alone. Task 9's rename sheet reuses `worktreeNameLabel` and
 * `canUseWorktreeName` verbatim (`RenameBranchSheet.canRename`'s reason for being a pure static).
 */
import { generate, isValid, suggestedNameForFileName, suggestedNameForPromptText, NAMES } from './worktreeName.ts'
import { expandTilde, type Workspace } from './workspace.ts'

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
 * `WorktreeNameValidationLabel`). `currentName` is the rename sheet's own name being edited *from*
 * (Task 9); the New Worktree sheet always creates a fresh name and leaves it `null`.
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

/** A worktree git already knows about, as `git worktree list --porcelain` reports it. */
export interface ExistingWorktreeEntry {
  readonly path: string
  readonly branch: string | null
}

/**
 * The outcome of listing a repo's existing worktrees. Structurally mirrors
 * `src/main/gitWorktree.ts`'s `ExistingWorktreesResult`/`ExistingWorktree` — duplicated rather than
 * imported because `shared/` cannot depend on `main/` (every other shared/main pair, e.g.
 * `gitStatus.ts`, keeps the pure shape in `shared/` for the same reason). A caller wiring the
 * Existing tab hands back the real `gitWorktree.ts` value; TypeScript accepts it here with no
 * conversion since the shapes are identical field-for-field.
 */
export type ExistingWorktreesResult =
  | { readonly type: 'worktrees'; readonly worktrees: readonly ExistingWorktreeEntry[] }
  | { readonly type: 'unavailable'; readonly message: string }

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
