import type { Workspace } from './workspace.ts'

export interface ActiveEntry {
  root: Workspace
  worktrees: Workspace[]
}

/**
 * Ported from `ActiveWorkspaceFilter` (survey §7). A root is kept when it or any of its
 * worktrees is active; a kept root shows only its active worktrees. Order-preserving.
 */
export function visible(
  roots: readonly Workspace[],
  worktreesOf: (rootID: string) => Workspace[],
  isActive: (id: string) => boolean,
): ActiveEntry[] {
  const result: ActiveEntry[] = []
  for (const root of roots) {
    const activeWorktrees = worktreesOf(root.id).filter((w) => isActive(w.id))
    if (isActive(root.id) || activeWorktrees.length > 0) {
      result.push({ root, worktrees: activeWorktrees })
    }
  }
  return result
}
