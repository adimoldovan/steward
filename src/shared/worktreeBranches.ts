import { isLiveGitWorktree, type Workspace } from './workspace.ts'

/**
 * The worktree branch cache (survey-detectors-autopull.md §1-4): the pure fold and the two filters
 * that decide what feeds the sidebar's branch label. The `.git` watcher and the `git symbolic-ref`
 * spawns that produce the reads below live in `src/main/worktreeBranchWatcher.ts` — this module owns
 * no I/O, so it runs in `npm test` with no real git and no filesystem.
 */

/**
 * Structurally the same three-valued read `src/main/gitWorktree.ts`'s `BranchRead` already is —
 * defined again here rather than imported, because that module reaches into `node:child_process`
 * and this one has to stay importable with no Electron and no `node:` module. TypeScript's
 * structural typing accepts a real `BranchRead` value here with no cast.
 */
export type BranchRead =
  | { readonly type: 'found'; readonly branch: string }
  | { readonly type: 'absent' }
  | { readonly type: 'failed' }

/** `id -> branch`. A plain object, not a `Map`: it crosses IPC and survives structured clone and JSON alike. */
export type BranchMap = Readonly<Record<string, string>>

export const EMPTY_BRANCH_MAP: BranchMap = {}

/**
 * Which workspaces the branch cache scans: live git worktrees only (survey §2). A plain worktree
 * shares a non-git folder and has no branch of its own — a `symbolic-ref` there would only fork a
 * process to fail. An archived worktree draws no row; scanning it anyway would keep alive exactly the
 * `gh` chain (Phase 7 — PR discovery, then the CI poll) that excluding it is meant to stop.
 */
export function scanTargets(workspaces: readonly Workspace[]): readonly Workspace[] {
  return workspaces.filter(isLiveGitWorktree)
}

/**
 * Which repos one refresh reads, as **parent** workspace ids. A `.git` change names the one repo it
 * came from; every other trigger asks for `'all'`.
 */
export type RefreshScope = 'all' | ReadonlySet<string>

/** Two pending requests merged into one run: the scopes union, and `'all'` absorbs any scope. */
export function unionScopes(a: RefreshScope, b: RefreshScope): RefreshScope {
  if (a === 'all' || b === 'all') return 'all'
  return new Set([...a, ...b])
}

export function inScope(target: Workspace, scope: RefreshScope): boolean {
  return scope === 'all' || (target.parentID !== null && scope.has(target.parentID))
}

/**
 * The three-way fold (survey §3). `found` updates the entry; `absent` clears it (git answered "no
 * branch": a detached HEAD, or a directory that's gone); `failed` **keeps the last-known branch**. A
 * `symbolic-ref` that couldn't even be launched this tick is not the same as git saying there is no
 * branch, and this map is the root of the sidebar's whole label chain — blanking an entry for one bad
 * tick would cascade into every field that reads off it (Phase 7's PR match, its CI scope). Stale
 * beats gone.
 *
 * `live` is every id `scanTargets` returns this tick, `reads` only the ones this run was scoped to.
 * A live id with no read was out of scope and keeps its entry as it stands; an id not in `live` —
 * removed, archived — is dropped whether it was in scope or not, so a scoped run still prunes.
 */
export function mergeBranchReads(
  current: BranchMap,
  reads: ReadonlyMap<string, BranchRead>,
  live: ReadonlySet<string>,
): BranchMap {
  const next: Record<string, string> = {}
  for (const id of live) {
    const read = reads.get(id)
    if (read === undefined || read.type === 'failed') {
      if (Object.hasOwn(current, id)) next[id] = current[id]!
    } else if (read.type === 'found') {
      next[id] = read.branch
    }
  }
  return next
}

/**
 * Whether two branch maps carry the same entries. The refresh loop skips publishing when this is
 * true, so a tick that changes nothing does not churn the sidebar.
 */
export function branchMapsEqual(a: BranchMap, b: BranchMap): boolean {
  const aKeys = Object.keys(a)
  if (aKeys.length !== Object.keys(b).length) return false
  return aKeys.every((id) => a[id] === b[id])
}

/**
 * Whether a path reported under a repo's `.git` directory can affect a checked-out branch (survey
 * §4): its basename is `HEAD` (the repo's own, or a linked worktree's `worktrees/<name>/HEAD`) or
 * `packed-refs`, or it names anything under `refs/heads/`. Everything else under `.git` — the index,
 * `FETCH_HEAD`, `objects/` — is ordinary git churn far more frequent than a branch change, and would
 * otherwise fire the watcher on every command.
 *
 * A single `git commit` touches four paths this filter lets through, not one: `logs/HEAD` (its
 * basename is `HEAD`), and `logs/refs/heads/<branch>`, `refs/heads/<branch>.lock` and
 * `logs/refs/heads/<branch>.lock` (all three contain `refs/heads/`). None of that is a gap — it is
 * deliberate, not parsed apart further, because the 200 ms debounce and the no-op-publish skip in
 * `mergeBranchReads`'s caller collapse all four into one suppressed refresh, which is what lets this
 * filter stay a two-rule basename/substring check instead of a `logs/` parser.
 */
export function isBranchRelevantGitPath(relativePath: string): boolean {
  const base = relativePath.split('/').pop() ?? relativePath
  if (base === 'HEAD' || base === 'packed-refs') return true
  return relativePath.includes('refs/heads/')
}
