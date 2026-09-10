import { repositoryRoot, runGit } from './git.ts'
import { notARepositoryStatus, parseGitStatus } from '../shared/gitStatus.ts'
import type { WorkspaceGitStatus } from '../shared/gitStatus.ts'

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
