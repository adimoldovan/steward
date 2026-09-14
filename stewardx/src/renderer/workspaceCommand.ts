import { commandRoot, rootedCommand } from '../shared/commandLine.ts'
import { sessionKey } from '../shared/session.ts'
import type { Workspace, WorkspaceCommand } from '../shared/workspace.ts'

/**
 * "Run a workspace command" (survey-commands §3, fact 11): typed into the shell pane's already-
 * running pty, never spawned as its own process. One function for all three callers — the ⌘K
 * palette, the command bar's click, and its keyboard shortcut (P5-R57) — so this decision lives in
 * one place.
 */
export function runWorkspaceCommand(workspace: Workspace, command: WorkspaceCommand): void {
  const root = commandRoot(workspace.remoteCommand, workspace.path)
  const line = rootedCommand(command.command, root)
  window.stewardx.terminals.write(sessionKey(workspace.id, 'shell'), `${line}\n`)
}
