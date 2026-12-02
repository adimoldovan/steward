import { PushedMapStore } from './pullRequestMaps.ts'
import { EMPTY_BRANCH_MAP, type BranchMap } from '../shared/worktreeBranches.ts'

/**
 * The worktree branch cache's renderer-side mirror: one `workspaces:branches` read at
 * construction, then `branches:changed` pushes for every later change — unlike `GitRepoIDStore`, this
 * never re-pulls on `focus`/`config:changed` itself, because the main-process cache already refreshes
 * on those same points (and on its own `.git` watcher) and pushes the result; a second pull here would
 * only race it.
 */
export function branchStore(): PushedMapStore<BranchMap> {
  const api = window.steward.workspaces
  return new PushedMapStore(() => api.branches(), (cb) => api.onBranchesChanged(cb), EMPTY_BRANCH_MAP)
}
