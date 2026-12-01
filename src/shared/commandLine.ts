import { vmWorkspaceRoot } from './remoteShell.ts'
import { singleQuoted } from './shellQuoting.ts'

/**
 * The root a workspace command `cd`s to before it runs: the VM-side path for a remote workspace's
 * translated bridge `cwd`, else `cwd` itself. A remote workspace whose `cwd` isn't a bridge path
 * (`vmWorkspaceRoot` returns null) falls back to `cwd` too, so it fails visibly in the VM shell
 * rather than silently in the wrong place. Ported from `TerminalController.workspaceRootForCommands`
 * (`TerminalController.swift:27-34`).
 */
export function commandRoot(remoteCommand: string | null, cwd: string): string {
  if (remoteCommand === null) return cwd
  return vmWorkspaceRoot(cwd) ?? cwd
}

/**
 * `( cd '<root>' && <command> )` — the line a workspace command's own pty runs (`commandPaneLine`).
 * Ported from `TerminalController.rootedCommand` (`TerminalController.swift:273-278`).
 */
export function rootedCommand(command: string, root: string): string {
  return `( cd ${singleQuoted(root)} && ${command} )`
}
