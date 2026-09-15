/**
 * A worktree git already knows about, as `git worktree list --porcelain` reports it. The pure
 * shape lives here, named for the git concept rather than its UI consumer — `gitStatus.ts`'s
 * precedent — not in `src/main/gitWorktree.ts`, which produces it, or `newWorktreeSheet.ts`,
 * which only reads it.
 */
export interface ExistingWorktreeEntry {
  readonly path: string
  readonly branch: string | null
}

/** The outcome of listing a repo's existing worktrees — the worktrees, or why there are none to show. */
export type ExistingWorktreesResult =
  | { readonly type: 'worktrees'; readonly worktrees: readonly ExistingWorktreeEntry[] }
  | { readonly type: 'unavailable'; readonly message: string }
