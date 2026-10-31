import { decodeListLenient, parseJsonArrayLenient } from './githubCliResult.ts'
import type { DecodedList, GhCliOutcome } from './githubCliResult.ts'
import { isLiveGitWorktree, type Workspace } from './workspace.ts'
import { vmCommand } from './remoteShell.ts'
import { singleQuoted } from './shellQuoting.ts'

/**
 * Pull-request discovery for worktrees: which PR, if any,
 * each live git worktree's branch has. The pure half — command, decode, `best`, the tri-state
 * classify, the freshness test and the fold. The detector that runs it is
 * `src/main/worktreePullRequestDetector.ts`.
 *
 * A different model from `githubPullRequest.ts`'s list-pane PR: different fields, different query.
 */

export type WorktreePullRequestState = 'OPEN' | 'MERGED' | 'CLOSED'

export interface WorktreePullRequest {
  readonly number: number
  readonly title: string
  readonly url: string
  readonly headRefName: string
  readonly state: WorktreePullRequestState
  /** GitHub reports draftness beside `state`, never inside it: a draft PR is `OPEN` and `isDraft`. */
  readonly isDraft: boolean
  /** `null` for a ghost (deleted) GitHub user, which `gh` emits as `author: null`. */
  readonly author: { readonly login: string } | null
}

/** `id -> PR`. An absent key means no PR line. A plain object so it crosses IPC unchanged. */
export type PullRequestMap = Readonly<Record<string, WorktreePullRequest>>

/**
 * `found` and `absent` are answers; `failed` is "could not find out". Collapsing the last
 * two would blank every PR line on a transient `gh` hiccup and stamp those worktrees fresh.
 */
export type PullRequestRead =
  | { readonly type: 'found'; readonly pullRequest: WorktreePullRequest }
  | { readonly type: 'absent' }
  | { readonly type: 'failed' }

/**
 * Adding a field here is not free, the same way it is not for `CI_VIEW_JSON_FIELDS`: `gh` exits
 * non-zero on a `--json` name it does not know, `classifyWorktreePullRequests` reads a non-zero
 * exit as `failed`, and every row's PR line then goes with it. Only fields old enough to predate
 * any `gh` still in use belong here.
 */
export const WORKTREE_PR_JSON_FIELDS = 'number,title,url,headRefName,state,isDraft,author'

/**
 * `--head <branch>`, not a repo-wide list: on a high-churn repo any affordable `--limit` is a
 * recency window that live open PRs fall out of. No `--repo` — `gh` finds the repo from the cwd.
 * `gh` is the configured tool word and replaces `gh`; it is never quoted.
 */
export function worktreePullRequestListCommand(branch: string, gh = 'gh'): string {
  return `${gh} pr list --state all --head ${singleQuoted(branch)} --json ${WORKTREE_PR_JSON_FIELDS} --limit 100`
}

/**
 * The line to hand `runCli` for a workspace. A remote workspace runs the command in its VM, rooted
 * at the translated bridge path; a remote path that is not a bridge path degrades to a plain
 * prefix. Unprefixed, `gh` in a remote workspace would answer with the Mac's GitHub account.
 */
export function workspaceCommandLine(command: string, remoteCommand: string | null, expandedPath: string): string {
  if (remoteCommand === null) return command
  return vmCommand(command, remoteCommand, expandedPath)
}

const STATES: ReadonlySet<string> = new Set(['OPEN', 'MERGED', 'CLOSED'])

/**
 * One element. An unknown `state` or a malformed `author` fails the element, not the list.
 *
 * `isDraft` is the one field that never fails it. Everything above is load-bearing — a row with no
 * number, title or state has nothing to draw — but draftness only tints a line in the hover sheet,
 * and failing the element over it would blank the whole PR line instead.
 */
export function decodeWorktreePullRequest(raw: unknown): WorktreePullRequest | null {
  if (typeof raw !== 'object' || raw === null) return null
  const value = raw as Record<string, unknown>
  if (typeof value.number !== 'number') return null
  if (typeof value.title !== 'string') return null
  if (typeof value.url !== 'string') return null
  if (typeof value.headRefName !== 'string') return null
  if (typeof value.state !== 'string' || !STATES.has(value.state)) return null

  let author: { login: string } | null
  if (value.author === null || value.author === undefined) {
    author = null
  } else if (typeof value.author === 'object' && typeof (value.author as Record<string, unknown>).login === 'string') {
    author = { login: (value.author as Record<string, unknown>).login as string }
  } else {
    return null
  }

  return {
    number: value.number,
    title: value.title,
    url: value.url,
    headRefName: value.headRefName,
    state: value.state as WorktreePullRequestState,
    isDraft: value.isDraft === true,
    author,
  }
}

/** `null` when stdout is not a JSON array, raw or sliced. */
export function parseWorktreePullRequests(stdout: string): DecodedList<WorktreePullRequest> | null {
  const raw = parseJsonArrayLenient(stdout)
  return raw === null ? null : decodeListLenient(raw, decodeWorktreePullRequest)
}

/** An open PR beats any non-open one; within the same class the highest number wins. */
export function bestPullRequest(prs: readonly WorktreePullRequest[]): WorktreePullRequest | null {
  let best: WorktreePullRequest | null = null
  for (const pr of prs) {
    if (best === null) {
      best = pr
      continue
    }
    const prOpen = pr.state === 'OPEN'
    const bestOpen = best.state === 'OPEN'
    if (prOpen !== bestOpen ? prOpen : pr.number > best.number) best = pr
  }
  return best
}

/**
 * Launch failure, timeout, a non-zero exit and unparseable output are all `failed`.
 *
 * A non-empty array whose every element fails to decode is `failed`, not `absent`: every element
 * being bad is evidence of a changed schema, not of an empty list, and reading it as `absent`
 * would make a GitHub schema change look like every PR having closed. `[]` is still `absent`.
 */
export function classifyWorktreePullRequests(result: GhCliOutcome): PullRequestRead {
  // A timeout never carries an exit status (`runCli`'s guarantee), so this covers it too.
  if (result.status !== 0) return { type: 'failed' }
  const decoded = parseWorktreePullRequests(result.stdout)
  if (decoded === null) return { type: 'failed' }
  if (decoded.total > 0 && decoded.values.length === 0) return { type: 'failed' }
  const best = bestPullRequest(decoded.values)
  return best === null ? { type: 'absent' } : { type: 'found', pullRequest: best }
}

export interface ScanStamp {
  readonly branch: string
  readonly at: number
}

/** A changed branch is stale however recent the stamp. `>=`, so a zero threshold always rescans. */
export function shouldRescan(last: ScanStamp | undefined, branch: string, now: number, thresholdMs: number): boolean {
  if (last === undefined) return true
  if (last.branch !== branch) return true
  return now - last.at >= thresholdMs
}

/** Every live git worktree, whether or not its branch is known — only leaving this set drops a PR. */
export function liveWorktreeIDs(workspaces: readonly Workspace[]): ReadonlySet<string> {
  return new Set(workspaces.filter(isLiveGitWorktree).map((workspace) => workspace.id))
}

/**
 * The three-way fold. `scanned` is the ids a definitive read answered — the only ids the caller
 * stamps fresh. `failed` keeps the carried-forward PR and stays unstamped, so the next refresh retries.
 */
export function mergePullRequestReads(
  current: PullRequestMap,
  currentIDs: ReadonlySet<string>,
  results: ReadonlyMap<string, PullRequestRead>,
): { readonly next: PullRequestMap; readonly scanned: ReadonlySet<string> } {
  const next: Record<string, WorktreePullRequest> = {}
  for (const [id, pr] of Object.entries(current)) {
    if (currentIDs.has(id)) next[id] = pr
  }
  const scanned = new Set<string>()
  for (const [id, result] of results) {
    if (!currentIDs.has(id)) continue
    if (result.type === 'found') {
      next[id] = result.pullRequest
      scanned.add(id)
    } else if (result.type === 'absent') {
      delete next[id]
      scanned.add(id)
    }
  }
  return { next, scanned }
}

function samePullRequest(a: WorktreePullRequest, b: WorktreePullRequest): boolean {
  return (
    a.number === b.number &&
    a.title === b.title &&
    a.url === b.url &&
    a.headRefName === b.headRefName &&
    a.state === b.state &&
    a.isDraft === b.isDraft &&
    (a.author?.login ?? null) === (b.author?.login ?? null)
  )
}

export function pullRequestMapsEqual(a: PullRequestMap, b: PullRequestMap): boolean {
  const aKeys = Object.keys(a)
  if (aKeys.length !== Object.keys(b).length) return false
  return aKeys.every((id) => Object.hasOwn(b, id) && samePullRequest(a[id]!, b[id]!))
}

/** Every state has a word here, `OPEN` included: the hover sheet names the state outright, where
 *  the row's badge below stays silent about the ordinary case. */
export const PULL_REQUEST_STATE_LABEL: Readonly<Record<WorktreePullRequestState, string>> = {
  OPEN: 'Open',
  MERGED: 'Merged',
  CLOSED: 'Closed',
}

/** The badge a settled PR shows in place of the CI tint on its icon. An open PR has none. */
export function pullRequestBadgeLabel(state: WorktreePullRequestState): string | null {
  return state === 'OPEN' ? null : PULL_REQUEST_STATE_LABEL[state]
}

/**
 * `[repo#N](url)`. The repo comes from the URL's `…/owner/repo/pull/N` tail, not from `origin`, so
 * copying needs no `git` call and a fork's PR names the upstream repo it lives in.
 */
export function pullRequestMarkdownLink(pr: Pick<WorktreePullRequest, 'number' | 'url'>): string {
  const repo = /\/([^/]+)\/pull\/\d+\/?$/.exec(pr.url)?.[1] ?? ''
  return `[${repo}#${pr.number}](${pr.url})`
}
