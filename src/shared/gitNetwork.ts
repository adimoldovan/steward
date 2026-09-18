/**
 * Outcomes of git commands that mutate a repo or ask a remote — split out to `src/shared/` (ruling
 * P4-R6) because the renderer imports them directly, through the preload bridge. `GitNetworkOutcome`
 * is `src/main/gitNetwork.ts`'s (fetch/pull/push); `GitWriteOutcome` is `src/main/gitWrite.ts`'s
 * (stage/unstage/discard).
 */
export type GitNetworkOutcome =
  | { readonly ok: true }
  /**
   * `skipped` marks `pullBranch`'s preflight refusal — a branch with no upstream, `GitPullService`'s
   * `.skipped`, which is not an error (P6-R47). Only that refusal sets it; every failure from `pull`
   * itself stays an ordinary failure. The manual Pull reads `message` and shows it either way; the
   * auto-pull treats a skip as nothing to show, rather than lighting a warning on every activation
   * of a workspace on an untracked branch.
   */
  | { readonly ok: false; readonly message: string; readonly skipped?: true }

export type GitWriteOutcome = { readonly ok: true } | { readonly ok: false; readonly message: string }
