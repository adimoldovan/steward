export type PaneKind = 'claude' | 'shell'

/** Stable identity of one pty. Workspace ids are UUIDs, so NUL cannot collide. */
export type SessionKey = string

const SEPARATOR = '\u0000'

export function sessionKey(workspaceID: string, pane: PaneKind): SessionKey {
  return `${workspaceID}${SEPARATOR}${pane}`
}

export function parseSessionKey(key: SessionKey): { workspaceID: string; pane: PaneKind } | null {
  const parts = key.split(SEPARATOR)
  if (parts.length !== 2) return null
  const [workspaceID, pane] = parts
  if (workspaceID === undefined || (pane !== 'claude' && pane !== 'shell')) return null
  return { workspaceID, pane }
}

export interface TerminalState {
  /** Workspace ids with at least one live child process. */
  running: string[]
  /** Workspace ids whose Claude waits for an answer or a permission. */
  attention: string[]
  /** Workspace ids whose Claude is working. */
  working: string[]
  /** Workspace ids whose Claude finished while the workspace was not in the foreground. */
  done: string[]
  /** What Claude last said it asks or does, by workspace id. Only for a workspace in one of the three lists above. */
  messages: Record<string, string>
}
