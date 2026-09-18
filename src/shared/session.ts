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
  /** Workspace ids whose claude pane rang BEL while not in the foreground. */
  attention: string[]
}
