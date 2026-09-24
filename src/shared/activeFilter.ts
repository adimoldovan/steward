import type { Workspace } from './workspace.ts'

export interface ActiveEntry {
  root: Workspace
  worktrees: Workspace[]
}

/**
 * Ported from `ActiveWorkspaceFilter`. A root is kept when it or any of its
 * worktrees is shown; a kept root shows only its shown worktrees. Order-preserving.
 */
export function visible(
  roots: readonly Workspace[],
  worktreesOf: (rootID: string) => Workspace[],
  isShown: (id: string) => boolean,
): ActiveEntry[] {
  const result: ActiveEntry[] = []
  for (const root of roots) {
    const shownWorktrees = worktreesOf(root.id).filter((w) => isShown(w.id))
    if (isShown(root.id) || shownWorktrees.length > 0) {
      result.push({ root, worktrees: shownWorktrees })
    }
  }
  return result
}
