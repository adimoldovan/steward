/**
 * The Activity pane's entry shape, ported from `ActivityEntry` (`ActivityLog.swift:4-29`).
 * Crosses the IPC bridge as a plain structured-clone object — `main/activityLog.ts` builds it,
 * `renderer/activityPane.ts` only ever reads it.
 */
export type ActivityOutcome =
  | { readonly type: 'exited'; readonly code: number }
  | { readonly type: 'launchFailed' }
  | { readonly type: 'timedOut' }

export interface ActivityEntry {
  /** Row identity for the pane's per-row disclosure state — not the log's key (that's the directory). */
  readonly id: string
  readonly startedAt: number
  readonly durationMs: number
  /** The command as run, redacted (see `main/activityLog.ts`'s `redact`). */
  readonly command: string
  readonly outcome: ActivityOutcome
  /** Truncated and redacted; empty for a timeout, the launch error's message for a launch failure. */
  readonly output: string
  /** How many consecutive clean runs of this exact command this row stands for; 1 for a single run. */
  readonly repeats: number
}

/** Anything but a clean exit — what the pane colors red (`ActivityEntry.Outcome.isFailure`). */
export function isFailure(outcome: ActivityOutcome): boolean {
  return !(outcome.type === 'exited' && outcome.code === 0)
}
