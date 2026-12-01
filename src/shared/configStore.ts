/**
 * Renderer-facing shapes for `src/main/configStore.ts` — split out to `src/shared/` because the
 * renderer imports them directly, through the preload bridge.
 */
import type { Workspace } from './workspace.ts'

export type ReadResult = { ok: true; workspaces: Workspace[] } | { ok: false; error: string }

/**
 * The ratios of `split(tree, split(viewer, terminals))`, plus the changed-files pane's own
 * tree/changes split and the viewer/remote-lists split, each the first child's share. `changes` and
 * `remoteLists` are optional so an older record — tree and viewer only — still loads.
 */
export interface ColumnRatios {
  readonly tree: number
  readonly viewer: number
  readonly changes?: number
  readonly remoteLists?: number
}
