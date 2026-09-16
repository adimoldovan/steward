import { decodeListLenient, parseJsonObjectLenient } from './githubCliResult.ts'
import type { GhCliOutcome } from './githubCliResult.ts'
import { expandTilde, isGitBackedWorktree, isLiveGitWorktree, type Workspace } from './workspace.ts'
import { decodeWorktreePullRequest, type PullRequestMap, type WorktreePullRequest } from './worktreePullRequest.ts'

/**
 * The CI poll for worktrees with an open PR (survey-worktree-pr-ci §1.4-1.5, §2.2, §5): the
 * `gh pr view` command and parse, the check-rollup reduction, approval, and the pure parts of the
 * poll detector's state machine. The detector that runs them is `src/main/worktreeCIStatusDetector.ts`.
 */

/** `null` beside it means no dot: no Actions checks, a PR that is not open, or no poll yet. */
export type WorktreeCIStatus = 'passed' | 'running' | 'failed'

/** One `statusCheckRollup` element. Every field but the discriminator is optional, so a `StatusContext` decodes. */
export interface CIStatusCheck {
  readonly typename: string
  readonly name: string | null
  readonly workflowName: string | null
  readonly status: string | null
  readonly conclusion: string | null
  readonly startedAt: string | null
}

export interface PullRequestReview {
  /** `null` for a ghost (deleted) reviewer. */
  readonly author: { readonly login: string } | null
  readonly state: string
  readonly submittedAt: string
}

export interface WorktreeCIPoll {
  /** Fresher than the discovered PR, so it shadows it wherever both exist. */
  readonly pullRequest: WorktreePullRequest
  readonly ciStatus: WorktreeCIStatus | null
  readonly reviews: readonly PullRequestReview[]
}

/** `id -> poll`. A plain object so it crosses IPC unchanged. */
export type CIPollMap = Readonly<Record<string, WorktreeCIPoll>>

export type PullRequestApproval = 'byViewer' | 'ofViewersPullRequest'

/**
 * `reviews`, never `latestReviews`: on a fork PR GitHub's `latestReviews` silently omits a genuine
 * approval. Not `reviewDecision` either — it is null unless the repo requires reviews. `title` and
 * `author` are re-requested because the poll's PR replaces the discovered one.
 */
export const CI_VIEW_JSON_FIELDS = 'number,title,url,headRefName,state,author,statusCheckRollup,reviews'

/**
 * By number, never a list: `gh pr list --json statusCheckRollup` 504s on a large repo, and a 504
 * reads as "no data" for every worktree in it. No `--repo` — `gh` finds the repo from the cwd.
 */
export function ciViewCommand(number: number, gh = 'gh'): string {
  return `${gh} pr view ${number} --json ${CI_VIEW_JSON_FIELDS}`
}

function optionalString(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null
  return typeof value === 'string' ? value : undefined
}

/** A field of the wrong type fails the element, not the rollup. */
export function decodeCIStatusCheck(raw: unknown): CIStatusCheck | null {
  if (typeof raw !== 'object' || raw === null) return null
  const value = raw as Record<string, unknown>
  if (typeof value.__typename !== 'string') return null
  const name = optionalString(value.name)
  const workflowName = optionalString(value.workflowName)
  const status = optionalString(value.status)
  const conclusion = optionalString(value.conclusion)
  const startedAt = optionalString(value.startedAt)
  if (name === undefined || workflowName === undefined || status === undefined || conclusion === undefined || startedAt === undefined) {
    return null
  }
  return { typename: value.__typename, name, workflowName, status, conclusion, startedAt }
}

export function decodePullRequestReview(raw: unknown): PullRequestReview | null {
  if (typeof raw !== 'object' || raw === null) return null
  const value = raw as Record<string, unknown>
  if (typeof value.state !== 'string' || typeof value.submittedAt !== 'string') return null
  let author: { login: string } | null
  if (value.author === null || value.author === undefined) {
    author = null
  } else if (typeof value.author === 'object' && typeof (value.author as Record<string, unknown>).login === 'string') {
    author = { login: (value.author as Record<string, unknown>).login as string }
  } else {
    return null
  }
  return { author, state: value.state, submittedAt: value.submittedAt }
}

/** `gh` fills `workflowName` only for Actions check runs. Legacy statuses and other apps' runs are ignored. */
export function isGitHubActions(check: CIStatusCheck): boolean {
  return check.typename === 'CheckRun' && (check.workflowName ?? '') !== ''
}

const FAILING_CONCLUSIONS: ReadonlySet<string> = new Set(['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE', 'ACTION_REQUIRED', 'CANCELLED', 'STALE'])

// P7-R12, deliberate: the two unrecognised-value defaults point opposite ways. An unknown
// conclusion on a completed run passes (fail-open: GitHub adding a benign conclusion must not turn
// every dot red); an unknown or missing status runs (fail-cautious: a run we cannot read as
// finished must not show green). Do not harmonise them.
export function isFailure(check: CIStatusCheck): boolean {
  return check.status === 'COMPLETED' && check.conclusion !== null && FAILING_CONCLUSIONS.has(check.conclusion)
}

export function isRunning(check: CIStatusCheck): boolean {
  return check.status !== 'COMPLETED'
}

// P7-R12, deliberate: `gh` marshals an unset start time as Go's zero time `0001-01-01T00:00:00Z`,
// not null. Read as a real timestamp it is very old, so a queued re-run would lose to the passing
// attempt it supersedes and the dot would show green while the run waits — indefinitely, for an
// environment approval.
export function startTimestamp(check: CIStatusCheck): string | null {
  const startedAt = check.startedAt
  if (startedAt === null || startedAt === '' || startedAt.startsWith('0001-01-01')) return null
  return startedAt
}

/** 2: not started and still running, newer than anything that ran. 0: not started but concluded, older than anything that ran. */
function startOrder(check: CIStatusCheck): number {
  if (startTimestamp(check) !== null) return 1
  return isRunning(check) ? 2 : 0
}

/**
 * Settles a same-second tie from the rollup's contents, never from GitHub's order. A failure ranks
 * last — picking the cancelled half of a cancelled/re-run pair would pin the dot red — and an
 * unfinished attempt outranks a passed one, so a tie resolves to the cautious yellow.
 */
function tieBreak(check: CIStatusCheck): number {
  if (isFailure(check)) return 0
  return isRunning(check) ? 2 : 1
}

/** `>=`: the attempt already kept wins an exact tie, so the fold is order-independent. */
export function supersedes(mine: CIStatusCheck, theirs: CIStatusCheck): boolean {
  const a = [startOrder(mine), startTimestamp(mine) ?? '', tieBreak(mine)] as const
  const b = [startOrder(theirs), startTimestamp(theirs) ?? '', tieBreak(theirs)] as const
  if (a[0] !== b[0]) return a[0] > b[0]
  if (a[1] !== b[1]) return a[1] > b[1]
  return a[2] >= b[2]
}

/**
 * The rollup carries every attempt on the head commit, superseded ones included, so reducing it raw
 * pins the dot red on a PR GitHub shows green.
 *
 * P7-R12, deliberate: the key is `(name, workflowName)`, broader than `gh pr checks`' own, which
 * adds the triggering event. `gh pr view` does not export the event, and a second-event pair is the
 * very case this collapses. Accepted cost: two concurrently valid runs on one SHA collapse too.
 *
 * The key is a nested map, not a joined string, so a name containing a separator cannot collide
 * with another pair. An attempt with no name is kept: dropping it could hide a live failure.
 */
export function latestAttempts(checks: readonly CIStatusCheck[]): CIStatusCheck[] {
  const latest = new Map<string, Map<string, CIStatusCheck>>()
  const unkeyed: CIStatusCheck[] = []
  for (const check of checks) {
    if (check.name === null || check.name === '' || check.workflowName === null) {
      unkeyed.push(check)
      continue
    }
    let byWorkflow = latest.get(check.name)
    if (byWorkflow === undefined) {
      byWorkflow = new Map()
      latest.set(check.name, byWorkflow)
    }
    const seen = byWorkflow.get(check.workflowName)
    if (seen !== undefined && supersedes(seen, check)) continue
    byWorkflow.set(check.workflowName, check)
  }
  return [...unkeyed, ...[...latest.values()].flatMap((byWorkflow) => [...byWorkflow.values()])]
}

/** Failure beats running beats passed: a failure shows at once, without waiting on slow jobs. */
export function reduceCIStatus(checks: readonly CIStatusCheck[]): WorktreeCIStatus | null {
  const actions = latestAttempts(checks.filter(isGitHubActions))
  if (actions.length === 0) return null
  if (actions.some(isFailure)) return 'failed'
  if (actions.some(isRunning)) return 'running'
  return 'passed'
}

/** `null` when stdout is not a JSON object, raw or sliced, its PR half does not decode, or a list field is not a list. */
export function parseCIPoll(stdout: string): WorktreeCIPoll | null {
  const raw = parseJsonObjectLenient(stdout)
  if (raw === null) return null
  const pullRequest = decodeWorktreePullRequest(raw)
  if (pullRequest === null) return null
  // A rollup that is not an array is "could not find out", never "no checks": read as no checks, a
  // bad read would take a red dot off the row. An absent `reviews` is only no approval.
  if (!Array.isArray(raw.statusCheckRollup)) return null
  if (raw.reviews !== undefined && raw.reviews !== null && !Array.isArray(raw.reviews)) return null
  const checks = decodeListLenient(raw.statusCheckRollup, decodeCIStatusCheck).values
  const reviews = Array.isArray(raw.reviews) ? decodeListLenient(raw.reviews, decodePullRequestReview).values : []
  // A merged or closed PR's rollup is not reduced: its badge speaks instead of a dot.
  const ciStatus = pullRequest.state === 'OPEN' ? reduceCIStatus(checks) : null
  return { pullRequest, ciStatus, reviews }
}

/** One `null` for every failure: launch, timeout, non-zero exit, unparseable output. */
export function classifyCIPoll(result: GhCliOutcome): WorktreeCIPoll | null {
  if (result.status !== 0) return null
  return parseCIPoll(result.stdout)
}

const OPINIONATED: ReadonlySet<string> = new Set(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'])

/** Each reviewer's latest opinionated verdict, keyed by lower-cased login. A later comment undoes nothing. */
function latestVerdicts(reviews: readonly PullRequestReview[]): Map<string, PullRequestReview> {
  const latest = new Map<string, PullRequestReview>()
  for (const review of reviews) {
    if (review.author === null || !OPINIONATED.has(review.state)) continue
    const login = review.author.login.toLowerCase()
    const seen = latest.get(login)
    if (seen === undefined || review.submittedAt > seen.submittedAt) latest.set(login, review)
  }
  return latest
}

/**
 * `byViewer`: my own latest verdict on the PR is an approval. `ofViewersPullRequest`: I wrote it,
 * some reviewer's latest verdict approves and none requests changes. `null` for a PR that is not
 * open, or while the viewer's login is unknown.
 */
export function pullRequestApproval(poll: WorktreeCIPoll, viewerLogin: string | null): PullRequestApproval | null {
  if (poll.pullRequest.state !== 'OPEN' || viewerLogin === null) return null
  const login = viewerLogin.toLowerCase()
  const verdicts = latestVerdicts(poll.reviews)
  if (verdicts.get(login)?.state === 'APPROVED') return 'byViewer'
  if (poll.pullRequest.author?.login.toLowerCase() !== login) return null
  const states = [...verdicts.values()].map((review) => review.state)
  return states.includes('APPROVED') && !states.includes('CHANGES_REQUESTED') ? 'ofViewersPullRequest' : null
}

/** What the poll reads for one worktree. */
export interface CIPollItem {
  readonly id: string
  readonly number: number
  /** Expanded — the `cwd` `gh` discovers the repo from. */
  readonly path: string
  readonly remoteCommand: string | null
  readonly gh: string
}

/** Resolves a workspace's `gh` tool word. Every workspace runs bare `gh` until that setting exists. */
export type GhCommandFor = (workspace: Workspace) => string

export const bareGh: GhCommandFor = () => 'gh'

/** Live git worktrees whose discovered PR is open, one each, in list order. */
export function buildCIPollItems(workspaces: readonly Workspace[], pullRequests: PullRequestMap, home: string, ghFor: GhCommandFor = bareGh): CIPollItem[] {
  const items: CIPollItem[] = []
  for (const workspace of workspaces) {
    if (!isLiveGitWorktree(workspace)) continue
    const pr = Object.hasOwn(pullRequests, workspace.id) ? pullRequests[workspace.id]! : null
    if (pr === null || pr.state !== 'OPEN') continue
    items.push({ id: workspace.id, number: pr.number, path: expandTilde(workspace.path, home), remoteCommand: workspace.remoteCommand, gh: ghFor(workspace) })
  }
  return items
}

/** The account `gh` answers as: the tool word and where it runs. A remote workspace's VM has its own. */
export interface LoginHost {
  readonly key: string
  readonly gh: string
  readonly remoteCommand: string | null
  /** The worktree `gh api user` runs in. */
  readonly path: string
}

/** Stable and collision-free for any two strings, unlike a joined pair. */
export function loginHostKey(gh: string, remoteCommand: string | null): string {
  return JSON.stringify([gh, remoteCommand])
}

/**
 * One host per distinct `(gh, remoteCommand)`, run in an open-PR worktree where there is one — the
 * path with the strongest evidence of still existing. Wider than the poll items: archived worktrees
 * and settled PRs count, because the row hides my own author on those too.
 */
export function loginHosts(workspaces: readonly Workspace[], pullRequests: PullRequestMap, home: string, ghFor: GhCommandFor = bareGh): LoginHost[] {
  const withPR = workspaces.filter((workspace) => isGitBackedWorktree(workspace) && Object.hasOwn(pullRequests, workspace.id))
  const ordered = [...withPR.filter((workspace) => pullRequests[workspace.id]!.state === 'OPEN'), ...withPR]
  const hosts = new Map<string, LoginHost>()
  for (const workspace of ordered) {
    const gh = ghFor(workspace)
    const key = loginHostKey(gh, workspace.remoteCommand)
    if (!hosts.has(key)) hosts.set(key, { key, gh, remoteCommand: workspace.remoteCommand, path: expandTilde(workspace.path, home) })
  }
  return [...hosts.values()]
}

/**
 * A merged or closed result keeps its snapshot — the badge stays and its PR still shadows discovery
 * — but leaves the item set, so nothing reads it again. A failed read is absent from `computed`, so
 * the last poll survives and the dot does not flicker off.
 */
export function applyPoll(
  computed: CIPollMap,
  pollByID: CIPollMap,
  items: readonly CIPollItem[],
): { readonly pollByID: CIPollMap; readonly items: readonly CIPollItem[] } {
  const settled = new Set(Object.entries(computed).filter(([, poll]) => poll.pullRequest.state !== 'OPEN').map(([id]) => id))
  return { pollByID: { ...pollByID, ...computed }, items: settled.size === 0 ? items : items.filter((item) => !settled.has(item.id)) }
}

/**
 * The poll's per-worktree guard (P7-R10): an entry applies only when its token beats the one last
 * applied to that worktree. Not the discovery detector's wholesale guard — a running-only tick and a
 * full sweep overlap constantly, and a wholesale gate would let the one-item tick discard the sweep.
 */
export function freshEntries(
  computed: CIPollMap,
  token: number,
  appliedGeneration: ReadonlyMap<string, number>,
): { readonly fresh: CIPollMap; readonly appliedGeneration: ReadonlyMap<string, number> } {
  const fresh: Record<string, WorktreeCIPoll> = {}
  const applied = new Map(appliedGeneration)
  for (const [id, poll] of Object.entries(computed)) {
    if (token > (appliedGeneration.get(id) ?? -Infinity)) {
      fresh[id] = poll
      applied.set(id, token)
    }
  }
  return { fresh, appliedGeneration: applied }
}

/**
 * The timer's fixed tick picks who to read: everyone on a sweep tick, otherwise only worktrees last
 * seen running. No poll yet is not running — a cold start would otherwise read every PR every tick.
 */
export function dueItems(tick: number, items: readonly CIPollItem[], pollByID: CIPollMap, sweepEveryTicks: number): readonly CIPollItem[] {
  if (tick % Math.max(1, sweepEveryTicks) === 0) return items
  return items.filter((item) => Object.hasOwn(pollByID, item.id) && pollByID[item.id]!.ciStatus === 'running')
}

export function ciPollMapsEqual(a: CIPollMap, b: CIPollMap): boolean {
  const aKeys = Object.keys(a)
  if (aKeys.length !== Object.keys(b).length) return false
  // Every poll is built by `parseCIPoll` in one field order, so its serialisation is canonical.
  return aKeys.every((id) => Object.hasOwn(b, id) && JSON.stringify(a[id]) === JSON.stringify(b[id]))
}

/** Host key (`loginHostKey`) -> login. */
export type ViewerLoginMap = Readonly<Record<string, string>>

/** `null` while the login for the workspace's host is unknown. Keyed exactly as the detector keys it. */
export function viewerLoginFor(workspace: Workspace, logins: ViewerLoginMap): string | null {
  const key = loginHostKey(bareGh(workspace), workspace.remoteCommand)
  return Object.hasOwn(logins, key) ? logins[key]! : null
}

/** The PR a row shows: the poll's when there is one, because it is fresher than discovery's. */
export function shownPullRequest(id: string, polls: CIPollMap, pullRequests: PullRequestMap): WorktreePullRequest | null {
  if (Object.hasOwn(polls, id)) return polls[id]!.pullRequest
  return Object.hasOwn(pullRequests, id) ? pullRequests[id]! : null
}
