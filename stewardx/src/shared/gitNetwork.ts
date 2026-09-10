/**
 * Outcome of a network git command (fetch/pull/push). `src/main/gitNetwork.ts`'s write-side
 * counterpart to `src/main/gitWrite.ts`'s `GitWriteOutcome` — split out to `src/shared/` (ruling
 * P4-R6) because the renderer imports it directly, through the preload bridge.
 */
export type GitNetworkOutcome = { readonly ok: true } | { readonly ok: false; readonly message: string }
