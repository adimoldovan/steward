import { decodeListLenient, parseJsonObjectLenient } from './githubCliResult.ts'
import type { GhCliOutcome } from './githubCliResult.ts'
import { expandTilde, isGitBackedWorktree, isLiveGitWorktree, resolvedGhCommand, type Workspace } from './workspace.ts'
import { decodeWorktreePullRequest, type PullRequestMap, type WorktreePullRequest } from './worktreePullRequest.ts'

/**
 * The CI poll for worktrees with an open PR: the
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
  /** Reviewers asked but yet to answer. A team is its slug, not its members. */
  readonly reviewRequests: readonly ReviewRequest[]
  /**
   * The tally behind `ciStatus`, for the worktree hover sheet. Same fold, so the two agree.
   *
   * It is finer-grained than `ciStatus`, and `ciPollMapsEqual` compares whole polls — so a tick
   * where one more check of a still-running run finished now publishes where it used to be
   * suppressed. That costs one IPC payload and one sidebar reconcile per such tick — a no-op for
   * the rows, whose keys do not move, plus a redraw of the hover card when one is open. That is
   * the price of the card being current while it is up.
   */
  readonly checkCounts: CheckCounts
}

/** `id -> poll`. A plain object so it crosses IPC unchanged. */
export type CIPollMap = Readonly<Record<string, WorktreeCIPoll>>

export type PullRequestApproval = 'byViewer' | 'ofViewersPullRequest'

/** A verdict someone has given, or `PENDING` for a reviewer still being waited on. */
export type ReviewerState = 'APPROVED' | 'CHANGES_REQUESTED' | 'DISMISSED' | 'PENDING'

export interface PullRequestReviewer {
  readonly login: string
  readonly state: ReviewerState
}

/**
 * `reviews`, never `latestReviews`: on a fork PR GitHub's `latestReviews` silently omits a genuine
 * approval. Not `reviewDecision` either — it is null unless the repo requires reviews. `title` and
 * `author` are re-requested because the poll's PR replaces the discovered one.
 *
 * Adding a field here is not free: `gh` exits non-zero on a `--json` field it does not know, and
 * `classifyCIPoll` reads any non-zero exit as `null` — so one unknown name takes every CI dot and
 * every discovered PR off the sidebar, on this Mac and inside whatever VM a remote workspace runs.
 * Only fields old enough to predate any `gh` still in use belong here.
 */
export const CI_VIEW_JSON_FIELDS = 'number,title,url,headRefName,state,isDraft,author,statusCheckRollup,reviews,reviewRequests'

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

/**
 * `team` keeps a team's slug from ever matching a user's login: only a user's request can take
 * that user's verdict back to pending.
 */
export interface ReviewRequest {
  readonly name: string
  readonly team: boolean
}

/**
 * One `reviewRequests` element. `gh` emits a user as `{login}` and a team as `{name, slug}`, so
 * both shapes are read here rather than fanning a team out to its members — a membership lookup is
 * a second API call for a line of text.
 */
export function decodeReviewRequest(raw: unknown): ReviewRequest | null {
  if (typeof raw !== 'object' || raw === null) return null
  const value = raw as Record<string, unknown>
  if (typeof value.login === 'string' && value.login !== '') return { name: value.login, team: false }
  for (const key of ['slug', 'name']) {
    const candidate = value[key]
    if (typeof candidate === 'string' && candidate !== '') return { name: candidate, team: true }
  }
  return null
}

/** `gh` fills `workflowName` only for Actions check runs. Legacy statuses and other apps' runs are ignored. */
export function isGitHubActions(check: CIStatusCheck): boolean {
  return check.typename === 'CheckRun' && (check.workflowName ?? '') !== ''
}

const FAILING_CONCLUSIONS: ReadonlySet<string> = new Set(['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE', 'ACTION_REQUIRED', 'CANCELLED', 'STALE'])

// Deliberate: the two unrecognised-value defaults point opposite ways. An unknown
// conclusion on a completed run passes (fail-open: GitHub adding a benign conclusion must not turn
// every dot red); an unknown or missing status runs (fail-cautious: a run we cannot read as
// finished must not show green). Do not harmonise them.
export function isFailure(check: CIStatusCheck): boolean {
  return check.status === 'COMPLETED' && check.conclusion !== null && FAILING_CONCLUSIONS.has(check.conclusion)
}

export function isRunning(check: CIStatusCheck): boolean {
  return check.status !== 'COMPLETED'
}

// Deliberate: `gh` marshals an unset start time as Go's zero time `0001-01-01T00:00:00Z`,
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
 * Deliberate: the key is `(name, workflowName)`, broader than `gh pr checks`' own, which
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

export interface CheckCounts {
  readonly passed: number
  readonly running: number
  readonly failed: number
  readonly total: number
}

/**
 * The latest attempt of every Actions check, tallied. `isFailure` and `isRunning` split on
 * `status === 'COMPLETED'`, so the three buckets are disjoint and sum to `total`.
 */
export function countChecks(checks: readonly CIStatusCheck[]): CheckCounts {
  const actions = latestAttempts(checks.filter(isGitHubActions))
  let passed = 0
  let running = 0
  let failed = 0
  for (const check of actions) {
    if (isFailure(check)) failed += 1
    else if (isRunning(check)) running += 1
    else passed += 1
  }
  return { passed, running, failed, total: actions.length }
}

/** Failure beats running beats passed: a failure shows at once, without waiting on slow jobs. */
export function ciStatusOf(counts: CheckCounts): WorktreeCIStatus | null {
  if (counts.total === 0) return null
  if (counts.failed > 0) return 'failed'
  return counts.running > 0 ? 'running' : 'passed'
}

/** The row's CI status, shown as the tint on its PR icon ("the dot" in the comments here). Over
 *  `countChecks`, so the tint and the hover sheet's tally cannot disagree. */
export function reduceCIStatus(checks: readonly CIStatusCheck[]): WorktreeCIStatus | null {
  return ciStatusOf(countChecks(checks))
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
  if (raw.reviewRequests !== undefined && raw.reviewRequests !== null && !Array.isArray(raw.reviewRequests)) return null
  const checks = decodeListLenient(raw.statusCheckRollup, decodeCIStatusCheck).values
  const reviews = Array.isArray(raw.reviews) ? decodeListLenient(raw.reviews, decodePullRequestReview).values : []
  const reviewRequests = Array.isArray(raw.reviewRequests) ? decodeListLenient(raw.reviewRequests, decodeReviewRequest).values : []
  // A merged or closed PR's rollup is not reduced: its badge speaks instead of a dot. The tally is
  // computed either way — the hover sheet shows what a settled PR's checks did.
  const checkCounts = countChecks(checks)
  const ciStatus = pullRequest.state === 'OPEN' ? ciStatusOf(checkCounts) : null
  return { pullRequest, ciStatus, reviews, reviewRequests, checkCounts }
}

/** One `null` for every failure: launch, timeout, non-zero exit, unparseable output. */
export function classifyCIPoll(result: GhCliOutcome): WorktreeCIPoll | null {
  if (result.status !== 0) return null
  return parseCIPoll(result.stdout)
}

/**
 * Typed as `ReviewerState`, not as bare strings, and that is load-bearing: `reviewersOf` below
 * reads a verdict straight out of here into a `ReviewerState`. Adding a state to this list is a
 * compile error until `ReviewerState` carries it, and carrying it there fails the exhaustive icon
 * and label records in `renderer/worktreeHoverSheet.ts` — so a verdict added *here* cannot reach
 * the card as an undefined glyph and an undefined tooltip.
 *
 * It does not run the other way: a state added to `ReviewerState` and not to this set is simply
 * never a verdict, which is `PENDING`'s case by design.
 */
const OPINIONATED: ReadonlySet<string> = new Set<ReviewerState>(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'])

/** Each reviewer's latest opinionated verdict, keyed by lower-cased login. A later comment undoes nothing. */
export function latestVerdicts(reviews: readonly PullRequestReview[]): Map<string, PullRequestReview> {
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
 * Users only, lower-cased. GitHub drops a review request once that reviewer answers, so a login here that also
 * has a verdict was asked again after it. A re-request after new commits leaves the old review as it
 * was — only a branch rule that dismisses stale approvals turns it `DISMISSED` — so the request is
 * the one sign the verdict no longer stands.
 */
function rerequested(poll: WorktreeCIPoll): Set<string> {
  return new Set(poll.reviewRequests.filter((request) => !request.team).map((request) => request.name.toLowerCase()))
}

/**
 * Everyone with an opinion on the PR, each at their latest verdict, then everyone still being
 * waited on. Derived rather than stored: `reviews` already crosses IPC for the approval badge, and
 * a second copy of it on the poll is one more thing to keep in step.
 *
 * A re-requested reviewer is `PENDING`, as on GitHub, whatever their last verdict was.
 */
export function reviewersOf(poll: WorktreeCIPoll): PullRequestReviewer[] {
  const reviewers: PullRequestReviewer[] = []
  const seen = rerequested(poll)
  for (const review of latestVerdicts(poll.reviews).values()) {
    if (review.author === null || seen.has(review.author.login.toLowerCase())) continue
    reviewers.push({ login: review.author.login, state: review.state as ReviewerState })
  }
  const pending = new Set<string>()
  for (const { name } of poll.reviewRequests) {
    const key = name.toLowerCase()
    if (pending.has(key)) continue
    pending.add(key)
    reviewers.push({ login: name, state: 'PENDING' })
  }
  return reviewers
}

/**
 * `byViewer`: my own latest verdict on the PR is an approval and nobody has asked me to review it
 * again. `ofViewersPullRequest`: I wrote it, some reviewer's latest verdict approves and was not
 * re-requested, and none requests changes. `null` for a PR that is not open, or while the viewer's
 * login is unknown.
 *
 * A re-request takes an approval out but leaves a change request in: GitHub keeps blocking on it
 * until that reviewer answers, and the badge must never claim more than GitHub would.
 */
export function pullRequestApproval(poll: WorktreeCIPoll, viewerLogin: string | null): PullRequestApproval | null {
  if (poll.pullRequest.state !== 'OPEN' || viewerLogin === null) return null
  const login = viewerLogin.toLowerCase()
  const verdicts = latestVerdicts(poll.reviews)
  const waiting = rerequested(poll)
  const approves = (reviewer: string): boolean => verdicts.get(reviewer)?.state === 'APPROVED' && !waiting.has(reviewer)
  if (approves(login)) return 'byViewer'
  if (poll.pullRequest.author?.login.toLowerCase() !== login) return null
  const reviewers = [...verdicts.keys()]
  return reviewers.some(approves) && !reviewers.some((reviewer) => verdicts.get(reviewer)!.state === 'CHANGES_REQUESTED')
    ? 'ofViewersPullRequest'
    : null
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

/** Live git worktrees whose discovered PR is open, one each, in list order. */
export function buildCIPollItems(workspaces: readonly Workspace[], pullRequests: PullRequestMap, home: string): CIPollItem[] {
  const items: CIPollItem[] = []
  for (const workspace of workspaces) {
    if (!isLiveGitWorktree(workspace)) continue
    const pr = Object.hasOwn(pullRequests, workspace.id) ? pullRequests[workspace.id]! : null
    if (pr === null || pr.state !== 'OPEN') continue
    items.push({ id: workspace.id, number: pr.number, path: expandTilde(workspace.path, home), remoteCommand: workspace.remoteCommand, gh: resolvedGhCommand(workspace) })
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
export function loginHosts(workspaces: readonly Workspace[], pullRequests: PullRequestMap, home: string): LoginHost[] {
  const withPR = workspaces.filter((workspace) => isGitBackedWorktree(workspace) && Object.hasOwn(pullRequests, workspace.id))
  const ordered = [...withPR.filter((workspace) => pullRequests[workspace.id]!.state === 'OPEN'), ...withPR]
  const hosts = new Map<string, LoginHost>()
  for (const workspace of ordered) {
    const gh = resolvedGhCommand(workspace)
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
 * The poll's per-worktree guard: an entry applies only when its token beats the one last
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
  const key = loginHostKey(resolvedGhCommand(workspace), workspace.remoteCommand)
  return Object.hasOwn(logins, key) ? logins[key]! : null
}

/** The PR a row shows: the poll's when there is one, because it is fresher than discovery's. */
export function shownPullRequest(id: string, polls: CIPollMap, pullRequests: PullRequestMap): WorktreePullRequest | null {
  if (Object.hasOwn(polls, id)) return polls[id]!.pullRequest
  return Object.hasOwn(pullRequests, id) ? pullRequests[id]! : null
}
