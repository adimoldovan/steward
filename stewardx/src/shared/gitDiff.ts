/**
 * The result of building the two full texts Monaco's diff editor gets handed (Task 7 consumes this
 * — never a parsed unified-diff patch, per Ruling P4-R1). Lives here rather than in `src/main/`
 * (Ruling P4-R6): the renderer imports this type directly and cannot import from `src/main/`, which
 * pulls in `node:child_process` through `git.ts`.
 */
export interface GitDiffText {
  /** `HEAD` / `index` / `worktree`, or the original path for a rename's original side. */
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
