import type { WorkStatus } from './workspace.ts'

export type NameStyle = 'attention' | 'running' | 'idle'

/**
 * Ported from `WorkspaceStatus` (survey §8). Attention overrides running; Phase 1 passes empty
 * id sets everywhere, so every row reads idle until Phase 2 fills them in.
 */
export function nameStyle(
  id: string,
  runningWorkspaceIDs: ReadonlySet<string>,
  attentionWorkspaceIDs: ReadonlySet<string>,
): NameStyle {
  if (attentionWorkspaceIDs.has(id)) return 'attention'
  if (runningWorkspaceIDs.has(id)) return 'running'
  return 'idle'
}

/** Ported from `WorkStatus.displayName` (`Workspace.swift:498-505`) — the menu item and row badge text. */
export const WORK_STATUS_LABEL: Record<WorkStatus, string> = {
  waitingForAuthorReply: 'Waiting for Author Reply',
  waitingForCI: 'Waiting for CI',
  workOnItLater: 'Work on It Later',
}

/**
 * `WorkStatus.allCases` (`Workspace.swift:493-496`), in menu order. Derived from
 * `WORK_STATUS_LABEL`'s keys — a `Record<WorkStatus, string>`, so TS already refuses to compile it
 * short a case — rather than a second bare array literal that a new `WorkStatus` could leave stale.
 */
export const WORK_STATUSES: readonly WorkStatus[] = Object.keys(WORK_STATUS_LABEL) as WorkStatus[]

/**
 * Ported from `WorkStatus.systemImage` (`Workspace.swift:507-515`), as codicon names: a reply
 * bubble for the author wait, a gear for the CI wait, a clock for the parked-for-later status.
 */
export const WORK_STATUS_ICON: Record<WorkStatus, string> = {
  waitingForAuthorReply: 'comment-discussion',
  waitingForCI: 'gear',
  workOnItLater: 'clock',
}
