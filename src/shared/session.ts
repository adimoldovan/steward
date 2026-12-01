export type PaneKind = 'claude' | 'shell'

/** Stable identity of one pty. Workspace ids are UUIDs, so NUL cannot collide. */
export type SessionKey = string

const SEPARATOR = '\u0000'
const COMMAND_PREFIX = 'cmd:'

export function sessionKey(workspaceID: string, pane: PaneKind): SessionKey {
  return `${workspaceID}${SEPARATOR}${pane}`
}

/** The pane a workspace command runs in, one per command name. */
export function commandKey(workspaceID: string, name: string): SessionKey {
  return `${workspaceID}${SEPARATOR}${COMMAND_PREFIX}${name}`
}

export type ParsedSessionKey = { workspaceID: string; pane: PaneKind } | { workspaceID: string; command: string }

export function parseSessionKey(key: SessionKey): ParsedSessionKey | null {
  const parts = key.split(SEPARATOR)
  if (parts.length !== 2) return null
  const [workspaceID, pane] = parts
  if (workspaceID === undefined || pane === undefined) return null
  if (pane === 'claude' || pane === 'shell') return { workspaceID, pane }
  if (pane.startsWith(COMMAND_PREFIX) && pane.length > COMMAND_PREFIX.length) {
    return { workspaceID, command: pane.slice(COMMAND_PREFIX.length) }
  }
  return null
}

/** A workspace command's run: `running`, or how its last run ended, or `idle` when it never ran. */
export type CommandStatus = 'idle' | 'running' | { exitCode: number }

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
