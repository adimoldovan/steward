/**
 * Outcomes of git commands that mutate a repo or ask a remote — split out to `src/shared/` (ruling
 * P4-R6) because the renderer imports them directly, through the preload bridge. `GitNetworkOutcome`
 * is `src/main/gitNetwork.ts`'s (fetch/pull/push); `GitWriteOutcome` is `src/main/gitWrite.ts`'s
 * (stage/unstage/discard).
 */
export type GitNetworkOutcome = { readonly ok: true } | { readonly ok: false; readonly message: string }

export type GitWriteOutcome = { readonly ok: true } | { readonly ok: false; readonly message: string }
