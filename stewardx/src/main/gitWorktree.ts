import { mkdir, readdir, realpath, rmdir, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { gitFailureMessage, runGit } from './git.ts'
import type { GitWriteOutcome } from '../shared/gitNetwork.ts'

/**
 * The git layer for worktrees (#55), ported from `Steward/Git/GitWorktreeService.swift` minus the
 * `gh pr checkout` path (Phase 7's, with the PR tab). Decides no policy: it runs the commands,
 * reports what happened, and parses `worktree list --porcelain`. The creation ladder, the gates and
 * the rollbacks belong to whatever wires this module up.
 */

/**
 * `addWorktree`/`removeWorktree`/`renameBranch` mutate the repo, so a caller running two of them (or
 * one of these against a `gitWrite.ts` call) at once needs `git.ts`'s `gitQueue` the same way
 * `ipc.ts` already serializes stage/unstage/discard/fetch/pull/push — this module just runs the
 * command it's asked for.
 */

/** Create the container directory (`<repo>-worktrees/`) if it's empty, else leave it alone. */
async function removeContainerIfEmpty(container: string): Promise<void> {
  try {
    const entries = await readdir(container)
    if (entries.length === 0) await rmdir(container)
  } catch {
    // Nothing to clean up: the container was never made, or isn't empty, or is already gone.
  }
}

/**
 * Create a worktree at `worktreePath` on `branch`, from the repo at `repo`. `newBranch` (default
 * true) runs `git worktree add -b <branch> <path>` — `branch` must not already exist. `false` runs
 * `git worktree add <path> <branch>`, attaching to a branch that already exists (the #80 case: a
 * branch that outlived the worktree it was created for). The sibling container directory is made
 * first, with its intermediate directories, since git makes the leaf but not necessarily a missing
 * parent.
 *
 * On failure the container is removed again, but only if it's still empty — so a repeatedly failing
 * "+" (an unborn HEAD in a fresh `git init`) leaves nothing behind, while a container already holding
 * other worktrees is never touched.
 */
export async function addWorktree(
  branch: string,
  worktreePath: string,
  repo: string,
  newBranch = true,
): Promise<GitWriteOutcome> {
  const container = dirname(worktreePath)
  await mkdir(container, { recursive: true }).catch(() => undefined)
  const args = newBranch
    ? ['worktree', 'add', '-b', branch, worktreePath]
    : ['worktree', 'add', worktreePath, branch]
  const result = await runGit(args, repo)
  const message = gitFailureMessage(result, 'Could not create worktree')
  if (message !== null) {
    await removeContainerIfEmpty(container)
    return { ok: false, message }
  }
  return { ok: true }
}

/**
 * Remove the worktree at `worktreePath` (`git worktree remove [--force] <path>`, run in `repo`).
 * Without `force` (the default) git refuses a worktree with uncommitted or untracked changes, and
 * that refusal comes back as `{ ok: false, message }` — the answer to show the user, not an error to
 * swallow. `force: true` is for a deliberate purge (the archive auto-purge), discarding whatever is
 * there.
 */
export async function removeWorktree(worktreePath: string, repo: string, force = false): Promise<GitWriteOutcome> {
  const args = force ? ['worktree', 'remove', '--force', worktreePath] : ['worktree', 'remove', worktreePath]
  const result = await runGit(args, repo)
  const message = gitFailureMessage(result, 'Could not remove worktree')
  return message === null ? { ok: true } : { ok: false, message }
}

/**
 * Whether the worktree at `worktreePath` has any staged, unstaged, or untracked change
 * (`git --no-optional-locks status --porcelain` prints at least one line). `--no-optional-locks` so
 * the check can't rewrite `.git/index` and wake the workspace's own FSEvents watcher. A launch
 * failure or non-zero exit reads as clean (`false`) — the caller only uses this to decide whether to
 * warn, never to decide whether to lose data.
 */
export async function hasUncommittedChanges(worktreePath: string): Promise<boolean> {
  const result = await runGit(['--no-optional-locks', 'status', '--porcelain'], worktreePath)
  if (result.status !== 0) return false
  return result.stdout.toString('utf8').trim().length > 0
}

/** The short names of every local branch in `repo` (`refs/heads`). A launch failure or non-zero exit yields an empty set. */
export async function existingBranchNames(repo: string): Promise<ReadonlySet<string>> {
  const result = await runGit(['for-each-ref', '--format=%(refname:short)', 'refs/heads'], repo)
  if (result.status !== 0) return new Set()
  const names = result.stdout
    .toString('utf8')
    .split('\n')
    .filter((line) => line.length > 0)
  return new Set(names)
}

/**
 * Rename the branch `oldName` to `newName` in `repo` (`git branch -m`). Guarded before shelling out:
 * an empty (once trimmed) name, an unchanged name, or a name that collides with an existing local
 * branch is refused with a friendly message rather than relying on git's own wording. Anything git
 * itself rejects (an invalid ref name) still comes back as `{ ok: false }` carrying git's message.
 */
export async function renameBranch(oldName: string, newName: string, repo: string): Promise<GitWriteOutcome> {
  const trimmed = newName.trim()
  if (trimmed === '') return { ok: false, message: "The branch name can't be empty." }
  if (trimmed === oldName) return { ok: true }
  const existing = await existingBranchNames(repo)
  if (existing.has(trimmed)) return { ok: false, message: `A branch named "${trimmed}" already exists.` }
  const result = await runGit(['branch', '-m', oldName, trimmed], repo)
  const message = gitFailureMessage(result, 'Could not rename branch')
  return message === null ? { ok: true } : { ok: false, message }
}

/**
 * The outcome of reading a worktree's checked-out branch. A caller that *caches* the answer (a
 * branch label cache) needs "there is no branch" and "I couldn't find out" kept apart: a definitive
 * answer clears a stale entry, an unreadable one keeps it.
 */
export type BranchRead =
  | { readonly type: 'found'; readonly branch: string }
  /** git answered and had no branch to name (detached HEAD), or the worktree's directory is gone. */
  | { readonly type: 'absent' }
  /** git couldn't be launched while the directory is still there — unknown this tick, not gone. */
  | { readonly type: 'failed' }

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

/**
 * The branch checked out in the worktree at `worktreePath` (`git symbolic-ref --short HEAD`), as the
 * three-way `BranchRead`. A non-zero exit is git *answering* — a definitive "no branch" (detached
 * HEAD, mid-rebase, a checked-out tag). Only a launch failure is transient, and only while the
 * worktree directory still exists: a launch failure against a directory that's gone (a
 * `git worktree remove` run in a terminal, an unmounted volume) is `absent`, not `failed` — otherwise
 * a removed worktree would pin its last-known branch for the life of the process.
 */
export async function readBranch(worktreePath: string): Promise<BranchRead> {
  const result = await runGit(['symbolic-ref', '--short', 'HEAD'], worktreePath)
  if (result.status === null) {
    return (await isDirectory(worktreePath)) ? { type: 'failed' } : { type: 'absent' }
  }
  if (result.status !== 0) return { type: 'absent' }
  const name = result.stdout.toString('utf8').trim()
  return name === '' ? { type: 'absent' } : { type: 'found', branch: name }
}

/**
 * The short name of the branch checked out at `worktreePath`, or `null` when there's none — a
 * detached HEAD, or a launch/parse failure. For a one-shot caller (a rename guard) that acts on the
 * branch once rather than caching it; `readBranch` keeps the two `null` cases apart for one that does.
 */
export async function currentBranch(worktreePath: string): Promise<string | null> {
  const read = await readBranch(worktreePath)
  return read.type === 'found' ? read.branch : null
}

/** A linked git worktree read from `git worktree list --porcelain`. */
export interface ExistingWorktree {
  /** The worktree's directory, absolute, as git reports it (already symlink-resolved). */
  readonly path: string
  /** The short name of the checked-out branch, or `null` on a detached HEAD. */
  readonly branch: string | null
}

/** The outcome of listing a repo's existing worktrees — the worktrees, or why there are none to show. */
export type ExistingWorktreesResult =
  | { readonly type: 'worktrees'; readonly worktrees: readonly ExistingWorktree[] }
  | { readonly type: 'unavailable'; readonly message: string }

function valueAfter(line: string, prefix: string): string | null {
  return line.startsWith(prefix) ? line.slice(prefix.length) : null
}

/**
 * Parse `git worktree list --porcelain` output into the worktrees that aren't `resolvedRepoPath`
 * itself. Pure — no filesystem, no git — so it's tested with fixture text alone. `resolvedRepoPath`
 * is taken pre-resolved rather than resolved in here: git already reports each worktree's path
 * symlink-resolved, so the only path that needs resolving before comparison is the repo path the
 * caller hands in (which, unlike git's, may only be tilde-expanded). Doing that one `realpath` in
 * the caller keeps this function free of I/O and keeps the fixture tests independent of what exists
 * on disk.
 *
 * Records are blank-line separated. In order:
 *
 * 1. A record with no `worktree ` line is discarded before anything else — a stray blank line
 *    (however it got there) must not shift the records and cost the main worktree its slot, which
 *    would leave the repo itself in the list.
 * 2. The first record is dropped — the main worktree is always first.
 * 3. `bare` and `prunable` records are skipped (no directory to open). `locked` records are kept: a
 *    lock stops git removing a worktree, not the user working in it.
 * 4. Every remaining record whose path matches `resolvedRepoPath` is dropped, not only the first —
 *    the command may have run *in* a linked worktree added to the sidebar as a top-level workspace,
 *    where git still lists the main repo first and the caller's own directory somewhere after it.
 */
export function parseWorktreeList(output: string, resolvedRepoPath: string): readonly ExistingWorktree[] {
  const records = output
    .split('\n\n')
    .map((record) => record.split('\n').filter((line) => line.length > 0))
    .filter((record) => record.some((line) => line.startsWith('worktree ')))

  return records.slice(1).flatMap((record): ExistingWorktree[] => {
    let path: string | null = null
    let branch: string | null = null
    for (const line of record) {
      if (line === 'bare' || line.startsWith('prunable')) return []
      const worktreeValue = valueAfter(line, 'worktree ')
      if (worktreeValue !== null) path = worktreeValue
      const branchValue = valueAfter(line, 'branch ')
      if (branchValue !== null) branch = valueAfter(branchValue, 'refs/heads/') ?? branchValue
    }
    if (path === null || path === resolvedRepoPath) return []
    return [{ path, branch }]
  })
}

/**
 * The worktrees of `repo` other than `repo` itself, for an Existing tab: a worktree made in a
 * terminal, or left behind when its sidebar row was deleted, can be adopted instead of re-created.
 *
 * A failure is `{ type: 'unavailable' }`, never an empty list — "there's nothing left to open" and
 * "git couldn't answer" mean opposite things to the reader.
 */
export async function existingWorktrees(repo: string): Promise<ExistingWorktreesResult> {
  const result = await runGit(['worktree', 'list', '--porcelain'], repo)
  const message = gitFailureMessage(result, 'Could not list worktrees')
  if (message !== null) return { type: 'unavailable', message }
  const resolvedRepo = await realpath(repo).catch(() => repo)
  const worktrees = parseWorktreeList(result.stdout.toString('utf8'), resolvedRepo)
  return { type: 'worktrees', worktrees }
}
