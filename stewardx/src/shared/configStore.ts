/**
 * Renderer-facing shapes for `src/main/configStore.ts` — split out to `src/shared/` (ruling
 * P4-R6) because the renderer imports them directly, through the preload bridge.
 */
import type { Workspace } from './workspace.ts'

export type ReadResult = { ok: true; workspaces: Workspace[] } | { ok: false; error: string }

/**
 * The ratios of `split(tree, split(viewer, terminals))`, plus the changed-files pane's own
 * tree/changes split, each the first child's share. `changes` is optional so a record Phase 3 wrote
 * — tree and viewer only — still loads; a workspace with no repo pane never gets one.
 */
export interface ColumnRatios {
  readonly tree: number
  readonly viewer: number
  readonly changes?: number
}
