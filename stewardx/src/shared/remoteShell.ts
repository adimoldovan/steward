import { singleQuoted } from './shellQuoting.ts'

/**
 * `path`'s components when it looks like an OrbStack bridge path —
 * `["", "Users", "<user>", "OrbStack", "<machine>", ...vmPath]` — else null.
 */
function bridgeComponents(path: string): string[] | null {
  const components = path.split('/')
  if (components.length >= 5 && components[0] === '' && components[1] === 'Users' && components[3] === 'OrbStack') {
    return components
  }
  return null
}

/**
 * Translate an OrbStack bridge path — `/Users/<user>/OrbStack/<machine>/<vmPath>` — to the path
 * the same directory has inside the VM (`/<vmPath>`), or null when `path` isn't a bridge path.
 * Ported from `Steward/Services/RemoteShell.swift:55-58`.
 */
export function vmWorkspaceRoot(bridgePath: string): string | null {
  const components = bridgeComponents(bridgePath)
  if (components === null) return null
  return '/' + components.slice(5).join('/')
}

/**
 * The bridge prefix itself — `/Users/<user>/OrbStack/<machine>` — or null when `path` isn't a
 * bridge path. That prefix is what has to resolve *inside* the VM, as a symlink to `/`, for a git
 * worktree of a remote workspace to work: `git worktree add` runs Mac-side and records absolute
 * paths in the worktree's `.git` and the repo's `.git/worktrees/<name>/gitdir`, so the VM's git
 * reads Mac paths. Ported from `RemoteShell.swift:65-68`.
 */
export function bridgeRoot(bridgePath: string): string | null {
  const components = bridgeComponents(bridgePath)
  if (components === null) return null
  return '/' + components.slice(1, 5).join('/')
}

/** `<remote> sh -c '<script>'`. Ported from `Steward/Services/RemoteShell.swift:47-49`. */
export function script(body: string, remote: string): string {
  return `${remote} sh -c ${singleQuoted(body)}`
}

/**
 * `<remote> sh -c 'cd '\''<vmRoot>'\'' && exec <command>'`. Ported from
 * `Steward/Services/RemoteShell.swift:39-41`.
 */
export function rooted(command: string, remote: string, vmRoot: string): string {
  return script(`cd ${singleQuoted(vmRoot)} && exec ${command}`, remote)
}

/**
 * The line that runs `body` for the workspace at `workspaceRoot` — a Mac-side, already expanded
 * path — on the far side of `remote`. Swift's `RemoteShell.command`, "the one place that rule
 * lives" (`RemoteShell.swift:26-31`).
 *
 * The `cd` has to happen inside the VM, because `orb` ignores the caller's working directory: it
 * lands in the VM user's home whatever the Mac-side cwd is, even when that cwd is the bridge path
 * into the same VM.
 *
 * A path that is not a bridge path has no VM-side counterpart to `cd` to, so the prefix goes on
 * bare and the command lands in the VM user's home. A pane fails visibly that way — the prompt is
 * plainly in the wrong place — and `gh` finds no repo, so its pane reads as unavailable. Both are
 * better than the alternative, which is running on the Mac under the identity a remote workspace
 * exists to keep apart.
 */
export function vmCommand(body: string, remote: string, workspaceRoot: string): string {
  const vmRoot = vmWorkspaceRoot(workspaceRoot)
  return vmRoot === null ? `${remote} ${body}` : rooted(body, remote, vmRoot)
}
