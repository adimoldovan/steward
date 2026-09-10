import { repositoryRoot, runGit } from './git.ts'
import { parseGitStatus } from '../shared/gitStatus.ts'
import type { GitStatusResult } from '../shared/gitStatus.ts'

/**
 * `GitStatusReader.read`'s return value, ported (survey-status.md §1/§2/§6, `GitStatusReader.swift`).
 * `GitStatusResult` (the shared parser's output) plus the two fields only a live git read can add:
 * which repository this is, and whether the read itself failed.
 */
export interface WorkspaceGitStatus extends GitStatusResult {
  /** The repository's top-level directory, or `null` when the workspace isn't inside a git repo. */
  readonly repositoryRoot: string | null
  /**
   * Set when the workspace *is* a repository but `git status` itself failed, so the change set is
   * genuinely unknown rather than empty (`GitStatusReader.swift:42-48`). A consumer must check this
   * before treating empty `staged`/`unstaged` as a clean tree — both are empty in this state too.
   */
  readonly statusUnreadable: boolean
}

/** The result for a workspace that isn't inside any git repository (`GitStatusResult.notARepository`). */
export const notARepositoryStatus: WorkspaceGitStatus = {
  repositoryRoot: null,
  branch: { type: 'unknown' },
  aheadCount: 0,
  behindCount: 0,
  staged: [],
  unstaged: [],
  statusUnreadable: false,
}

/**
 * Reads git status for `workspaceRoot` (`GitStatusReader.read`). Pass `knownRepositoryRoot` to skip
 * the `rev-parse` spawn when the caller already cached it (survey §2B) — but a `status` failure under
 * a cached root re-discovers the root before believing it, so a repository deleted or de-initialized
 * since the cache was set reports `notARepositoryStatus` rather than pinning forever
 * (`GitStatusReader.swift:123-134`).
 *
 * Both the root discovery and the status read run **in `workspaceRoot`**, never the discovered repo
 * root — git resolves `--show-toplevel` and reports status paths relative to the true top level
 * regardless of cwd, so this is correct even when the workspace is a subdirectory of a larger repo
 * (survey §1 "Working directory"). Callers that *write* (stage/discard/diff) need the repository root
 * instead — that asymmetry is deliberate, not an oversight.
 */
export async function readGitStatus(
  workspaceRoot: string,
  knownRepositoryRoot: string | null = null,
): Promise<WorkspaceGitStatus> {
  let repoRoot: string
  if (knownRepositoryRoot !== null) {
    repoRoot = knownRepositoryRoot
  } else {
    const discovered = await repositoryRoot(workspaceRoot)
    if (discovered === null || discovered.length === 0) return notARepositoryStatus
    repoRoot = discovered
  }

  // `--no-optional-locks`: a plain `git status` opportunistically rewrites `.git/index`, which the
  // FSEvents-driven watcher would see and use to re-trigger this exact read — an infinite low-grade
  // loop. This flag keeps the poll from taking that lock at all (survey §1).
  const status = await runGit(
    ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--branch', '--untracked-files=all'],
    workspaceRoot,
  )
  if (status.status !== 0) {
    if (knownRepositoryRoot !== null) {
      return readGitStatus(workspaceRoot, null)
    }
    return {
      repositoryRoot: repoRoot,
      branch: { type: 'unknown' },
      aheadCount: 0,
      behindCount: 0,
      staged: [],
      unstaged: [],
      statusUnreadable: true,
    }
  }

  const parsed = parseGitStatus(status.stdout)
  return { ...parsed, repositoryRoot: repoRoot, statusUnreadable: false }
}

/** The four states the changed-files pane renders (survey §7 "Structure"). */
export type GitStatusPaneState = 'notARepository' | 'statusUnreadable' | 'empty' | 'populated'

/**
 * Which of the four states `result` is in. `statusUnreadable` is checked **before** an empty-groups
 * check so a failed read can never render as a clean tree (survey §7 point 3) — `readGitStatus`
 * returns empty `staged`/`unstaged` alongside `statusUnreadable: true` on a status failure, so the
 * two are indistinguishable by the groups alone; only this ordering tells them apart.
 */
export function paneState(result: WorkspaceGitStatus): GitStatusPaneState {
  if (result.repositoryRoot === null) return 'notARepository'
  if (result.statusUnreadable) return 'statusUnreadable'
  if (result.staged.length === 0 && result.unstaged.length === 0) return 'empty'
  return 'populated'
}

/**
 * The per-workspace repository-root cache `readGitStatus`'s `knownRepositoryRoot` parameter expects
 * (survey §2B). Lives outside `readGitStatus` itself so the read stays a plain function of its
 * arguments — the cache is IPC-session state, owned by whichever caller resolves a workspace id to a
 * root repeatedly (`ipc.ts`'s `git:status` handler; later, staging and diff channels reading the same
 * workspace can share this instance rather than re-deriving the root themselves).
 */
export class RepositoryRootCache {
  private readonly roots = new Map<string, string>()

  get(workspaceID: string): string | null {
    return this.roots.get(workspaceID) ?? null
  }

  /** `null` clears the entry — used when a read reports the workspace is no longer a repository. */
  set(workspaceID: string, root: string | null): void {
    if (root === null) this.roots.delete(workspaceID)
    else this.roots.set(workspaceID, root)
  }
}
