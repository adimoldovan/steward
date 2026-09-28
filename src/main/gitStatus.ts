import { repositoryRoot, runGit, type RunGitOptions } from './git.ts'
import { notARepositoryStatus, parseGitStatus, parseNameStatus } from '../shared/gitStatus.ts'
import type { GitBranchStatus, GitFileStatus, WorkspaceGitStatus } from '../shared/gitStatus.ts'

/**
 * Reads git status for `workspaceRoot` (`GitStatusReader.read`). Pass `knownRepositoryRoot` to skip
 * the `rev-parse` spawn when the caller already cached it — but a `status` failure under
 * a cached root re-discovers the root before believing it, so a repository deleted or de-initialized
 * since the cache was set reports `notARepositoryStatus` rather than pinning forever
 * (`GitStatusReader.swift:123-134`).
 *
 * Both the root discovery and the status read run **in `workspaceRoot`**, never the discovered repo
 * root — git resolves `--show-toplevel` and reports status paths relative to the true top level
 * regardless of cwd, so this is correct even when the workspace is a subdirectory of a larger
 * repo. Callers that *write* (stage/discard/diff) need the repository root instead — that
 * asymmetry is deliberate, not an oversight.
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
  // loop. This flag keeps the poll from taking that lock at all.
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
      committed: [],
      baseRef: null,
    }
  }

  const parsed = parseGitStatus(status.stdout)
  const committed = await readCommitted(workspaceRoot, parsed.branch)
  return { ...parsed, repositoryRoot: repoRoot, statusUnreadable: false, ...committed }
}

/** Tried in this order when the clone recorded no `origin/HEAD`. */
const DEFAULT_BRANCH_CANDIDATES = ['refs/remotes/origin/main', 'refs/remotes/origin/master', 'refs/heads/main', 'refs/heads/master']

/** A branch a pull request would target: `name` for people, the full `ref` for git's argv, and its tip. */
interface BaseBranch {
  readonly name: string
  readonly ref: string
  readonly commit: string
}

/**
 * `for-each-ref` rather than `rev-parse`, because it exits 0 when nothing matches: this runs on
 * every status read, and every failed git run is its own red row in the Activity pane. `extra`
 * names further refs to read in the same spawn, returned by full name to their commit.
 */
async function listRefs(
  cwd: string,
  extra: readonly string[] = [],
  options?: Pick<RunGitOptions, 'attributedTo'>,
): Promise<{ base: BaseBranch | null; commits: ReadonlyMap<string, string> } | null> {
  const listed = await runGit(
    ['for-each-ref', '--format=%(refname)%00%(symref)%00%(objectname)', 'refs/remotes/origin/HEAD', ...DEFAULT_BRANCH_CANDIDATES, ...extra],
    cwd,
    options,
  )
  if (listed.status !== 0) return null
  const symrefs = new Map<string, string>()
  const commits = new Map<string, string>()
  for (const line of listed.stdout.toString('utf8').split('\n')) {
    const [ref, symref, commit] = line.split('\0')
    if (ref === undefined || ref === '' || commit === undefined) continue
    commits.set(ref, commit)
    if (symref !== undefined && symref !== '') symrefs.set(ref, symref)
  }

  // The recorded target is taken whole even when it is none of the usual names. Only a target
  // under `refs/` is, so nothing written into `.git` by hand can put an option into later argv.
  const recorded = symrefs.get('refs/remotes/origin/HEAD')
  const recordedCommit = commits.get('refs/remotes/origin/HEAD')
  if (recorded !== undefined && recorded.startsWith('refs/') && recordedCommit !== undefined) {
    return { base: { name: shortName(recorded), ref: recorded, commit: recordedCommit }, commits }
  }
  const ref = DEFAULT_BRANCH_CANDIDATES.find((candidate) => commits.has(candidate))
  const commit = ref === undefined ? undefined : commits.get(ref)
  return { base: ref === undefined || commit === undefined ? null : { name: shortName(ref), ref, commit }, commits }
}

function shortName(ref: string): string {
  return ref.replace(/^refs\/(remotes|heads)\//, '')
}

/**
 * The branch a pull request from here would target: `origin/HEAD` when the clone recorded it,
 * otherwise the first of the usual names that exists. Local refs only — nothing here fetches.
 */
export async function defaultBranch(cwd: string, options?: Pick<RunGitOptions, 'attributedTo'>): Promise<BaseBranch | null> {
  return (await listRefs(cwd, [], options))?.base ?? null
}

/** Where this branch left `defaultBranch`: the commit a pull request's diff starts from. */
export async function branchBase(
  cwd: string,
  options?: Pick<RunGitOptions, 'attributedTo'>,
): Promise<{ readonly name: string; readonly commit: string } | null> {
  const base = await defaultBranch(cwd, options)
  if (base === null) return null
  const mergeBase = await runGit(['merge-base', base.ref, 'HEAD'], cwd, options)
  const commit = mergeBase.stdout.toString('utf8').trim()
  return mergeBase.status === 0 && commit !== '' ? { name: base.name, commit } : null
}

interface Committed {
  readonly committed: readonly GitFileStatus[]
  readonly baseRef: string | null
}

const NO_BASE: Committed = { committed: [], baseRef: null }

/**
 * The answer per workspace root, keyed by the two commits it was computed from. A status read runs
 * on every debounced file change, and the merge-base walk and rename detection below cost far more
 * than the one `for-each-ref` that tells whether either commit has moved. The promise is kept, not
 * the value, so two reads started by one change share one computation. "No merge base" is kept too,
 * so an unrelated-history branch logs its failure once; any other failure is dropped, so a
 * transient one does not hide the section until the next commit.
 */
const committedCache = new Map<string, { readonly key: string; readonly value: Promise<Committed> }>()

/**
 * What `git diff baseRef...HEAD` would show: from the merge base, so commits the default branch gained
 * since are not shown as reverted here. HEAD's commit comes from its branch's own ref in the same
 * `for-each-ref`, so an unborn branch spawns nothing that fails; only a detached HEAD asks
 * `rev-parse`, and a detached HEAD always has a commit.
 */
async function readCommitted(cwd: string, branch: GitBranchStatus): Promise<Committed> {
  const headRef = branch.type === 'named' ? `refs/heads/${branch.name}` : null
  const refs = await listRefs(cwd, headRef === null ? [] : [headRef])
  const base = refs?.base ?? null
  if (refs === null || base === null) return NO_BASE

  let head = headRef === null ? undefined : refs.commits.get(headRef)
  if (branch.type === 'detached') {
    const parsed = await runGit(['rev-parse', '--verify', 'HEAD'], cwd)
    if (parsed.status === 0) head = parsed.stdout.toString('utf8').trim()
  }
  if (head === undefined || head === '') return NO_BASE

  const key = `${base.ref} ${base.commit} ${head}`
  const cached = committedCache.get(cwd)
  if (cached?.key === key) return cached.value

  const value = diffFromMergeBase(cwd, base, head).then(({ result, keep }) => {
    if (!keep && committedCache.get(cwd)?.value === value) committedCache.delete(cwd)
    return result
  })
  committedCache.set(cwd, { key, value })
  return value
}

/**
 * `--no-relative` because a `diff.relative` config would otherwise report paths from `cwd`, which
 * for a nested workspace is not the repository root every other path here is relative to.
 */
async function diffFromMergeBase(cwd: string, base: BaseBranch, head: string): Promise<{ result: Committed; keep: boolean }> {
  const mergeBase = await runGit(['merge-base', base.ref, head], cwd)
  const from = mergeBase.stdout.toString('utf8').trim()
  // `merge-base` exits 1, and only 1, for two commits that share no history.
  if (mergeBase.status !== 0 || from === '') return { result: NO_BASE, keep: mergeBase.status === 1 }
  const diff = await runGit(['--no-optional-locks', 'diff', '--no-relative', '--name-status', '-z', '-M', from, head, '--'], cwd)
  if (diff.status !== 0) return { result: NO_BASE, keep: false }
  return { result: { committed: parseNameStatus(diff.stdout), baseRef: base.name }, keep: true }
}

/**
 * The per-workspace repository-root cache `readGitStatus`'s `knownRepositoryRoot` parameter
 * expects. Lives outside `readGitStatus` itself so the read stays a plain function of its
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
