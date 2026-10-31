/** What the Activity pane reads: a workspace's log file, as `main/activityLog.ts` writes it. */
export interface ActivityLogFile {
  readonly path: string
  readonly text: string
}
