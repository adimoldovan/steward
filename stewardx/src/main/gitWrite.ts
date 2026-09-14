import { attributedToOptions, gitFailureMessage, runGit } from './git.ts'
import type { GitFileStatus } from '../shared/gitStatus.ts'
import type { GitWriteOutcome } from '../shared/gitNetwork.ts'

/**
 * The write side of the changed-files pane: stage, unstage, discard. Ported from
 * `GitStageService.swift`/`GitActionError.swift` (survey-status.md §1, §5). Every command ends with
 * a `--` guard so a path beginning with `-` can't be read as an option, and paths reach git as
 * separate argv elements — never a shell string.
 */
/**
 * `workspaceRoot` defaults to `repo` for every existing caller that never sits below it; the
 * three ipc.ts writes pass the real workspace root explicitly so a nested workspace's activity
 * entries file under the root the pane is keyed by, not the repository root they actually ran in
 * (`RunGitOptions.attributedTo`).
 */
async function run(args: readonly string[], context: string, repo: string, workspaceRoot: string): Promise<GitWriteOutcome> {
  const result = await runGit(args, repo, attributedToOptions(repo, workspaceRoot))
  const message = gitFailureMessage(result, context)
  return message === null ? { ok: true } : { ok: false, message }
}

/** `git add -- <path>`. Handles a modification, an addition, a deletion, or an untracked file. */
export function stage(path: string, repo: string, workspaceRoot: string = repo): Promise<GitWriteOutcome> {
  return run(['add', '--', path], 'Could not stage file', repo, workspaceRoot)
}

/** `git restore --staged -- <path>`. Leaves the working tree untouched. */
export function unstage(path: string, repo: string, workspaceRoot: string = repo): Promise<GitWriteOutcome> {
  return run(['restore', '--staged', '--', path], 'Could not unstage file', repo, workspaceRoot)
}

/**
 * Discard `status`'s changes — destructive and, for some cases, irreversible. The caller confirms
 * first. Behaviour by case (`GitStageService.swift:41-91`, survey §5):
 *
 * - Staged, `added`: `git rm -f` — nothing in HEAD to restore to.
 * - Staged, anything else: `git restore --source=HEAD --staged --worktree`, plus `originalPath` for
 *   a rename/copy so the source is restored too.
 * - Unstaged, `untracked`: `git clean -f -d` — permanent delete.
 * - Unstaged, `conflicted`: `git restore --source=HEAD --staged --worktree`.
 * - Unstaged, anything else: `git restore -- <path>` — keeps any staged half of the same file.
 */
export function discard(
  status: GitFileStatus,
  staged: boolean,
  repo: string,
  workspaceRoot: string = repo,
): Promise<GitWriteOutcome> {
  const context = 'Could not discard changes'
  const path = status.path

  if (staged) {
    if (status.kind === 'added') {
      return run(['rm', '-f', '--', path], context, repo, workspaceRoot)
    }
    const args = ['restore', '--source=HEAD', '--staged', '--worktree', '--', path]
    if (status.originalPath !== null) args.push(status.originalPath)
    return run(args, context, repo, workspaceRoot)
  }

  switch (status.kind) {
    case 'untracked':
      return run(['clean', '-f', '-d', '--', path], context, repo, workspaceRoot)
    case 'conflicted':
      return run(['restore', '--source=HEAD', '--staged', '--worktree', '--', path], context, repo, workspaceRoot)
    default:
      // `originalPath` is intentionally unused here: git detects renames only in the index, so an
      // unstaged entry never has a source path to also restore.
      return run(['restore', '--', path], context, repo, workspaceRoot)
  }
}
