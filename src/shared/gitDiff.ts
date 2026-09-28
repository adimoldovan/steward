/**
 * Which diff of a file: the index against `HEAD`, the worktree against the index, or what the
 * branch has committed since it left the default branch.
 */
export type DiffSide = 'staged' | 'unstaged' | 'committed'

/**
 * The result of building the two full texts Monaco's diff editor gets handed — never a parsed
 * unified-diff patch. Lives here rather than in `src/main/` because the renderer imports this type
 * directly and cannot import from `src/main/`, which
 * pulls in `node:child_process` through `git.ts`.
 */
export interface GitDiffText {
  /** `HEAD` / `index` / `worktree` / `merge base with <default branch>`, or the original path for a rename's original side. */
  readonly title: string
  readonly text: string
}

export type GitDiffResult =
  | { readonly kind: 'diff'; readonly original: GitDiffText; readonly modified: GitDiffText }
  /** `git diff --numstat` reported `-\t-` for the pair: neither side was read. */
  | { readonly kind: 'binary' }
  /** Either side's content is over `MAX_EDITABLE_BYTES`. */
  | { readonly kind: 'tooLarge' }
  /** Both sides read identical — Steward's "No Changes on this side" state (`DiffPane.swift:119-124`). */
  | { readonly kind: 'empty' }
  | { readonly kind: 'error'; readonly message: string }
