import type { WorkStatus } from './workspace.ts'

export type NameStyle = 'attention' | 'done' | 'running' | 'idle'

/**
 * Ported from `WorkspaceStatus`. Attention overrides done, and done overrides running.
 */
export function nameStyle(
  id: string,
  runningWorkspaceIDs: ReadonlySet<string>,
  attentionWorkspaceIDs: ReadonlySet<string>,
  doneWorkspaceIDs: ReadonlySet<string>,
): NameStyle {
  if (attentionWorkspaceIDs.has(id)) return 'attention'
  if (doneWorkspaceIDs.has(id)) return 'done'
  if (runningWorkspaceIDs.has(id)) return 'running'
  return 'idle'
}

/** `WorkStatus.displayName` (`Workspace.swift:498-505`) — the menu item and row badge text. */
export const WORK_STATUS_LABEL: Record<WorkStatus, string> = {
  waitingForAuthorReply: 'Waiting for Author Reply',
  waitingForCI: 'Waiting for CI',
  waitingForReview: 'Waiting for Review',
  workOnItLater: 'Work on It Later',
}

/**
 * `WorkStatus.allCases` (`Workspace.swift:493-496`), in menu order. Derived from
 * `WORK_STATUS_LABEL`'s keys — a `Record<WorkStatus, string>`, so TS already refuses to compile it
 * short a case — rather than a second bare array literal that a new `WorkStatus` could leave stale.
 */
export const WORK_STATUSES: readonly WorkStatus[] = Object.keys(WORK_STATUS_LABEL) as WorkStatus[]

/**
 * `WorkStatus.systemImage` (`Workspace.swift:507-515`), as codicon names: a reply bubble for the
 * author wait, a gear for the CI wait, an eye for the review wait, a clock for the parked-for-later
 * status.
 */
export const WORK_STATUS_ICON: Record<WorkStatus, string> = {
  waitingForAuthorReply: 'comment-discussion',
  waitingForCI: 'gear',
  waitingForReview: 'eye',
  workOnItLater: 'clock',
}
