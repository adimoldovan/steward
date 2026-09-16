import { decodeListLenient, ghCallFailureMessage, parseJsonArrayLenient } from './githubCliResult.ts'
import type { GhCliOutcome, GithubReadResult } from './githubCliResult.ts'
import { singleQuoted } from './shellQuoting.ts'

/** `null` decodes cleanly (a ghost/deleted GitHub user emits `author: null`) — it is not a decode failure (survey §3, §9.6). */
export interface PullRequestAuthor {
  readonly login: string
}

/** Port of `GitHubPullRequest` (survey §3). `updatedAt` stays the raw ISO-8601 Zulu string — never parsed to a `Date` (survey §9.5). */
export interface GitHubPullRequest {
  readonly number: number
  readonly title: string
  readonly url: string
  readonly author: PullRequestAuthor | null
  readonly isDraft: boolean
  readonly updatedAt: string
  readonly reviewRequested: boolean
}

/** Port of `GitHubPullRequestsView.FilterMode`. `noPullRequests` never reaches `primaryCommand` in practice — the pane isn't built for it. */
export type PullRequestFilter = 'all' | 'mine' | 'noPullRequests'

export const PR_JSON_FIELDS = 'number,title,url,author,isDraft,updatedAt'
export const PR_LIST_LIMIT = 100

function prListCommand(gh: string, search: string | null): string {
  const searchClause = search === null ? '' : ` --search ${search}`
  return `${gh} pr list --state open${searchClause} --json ${PR_JSON_FIELDS} --limit ${PR_LIST_LIMIT}`
}

/**
 * Both fixed `@me` search terms go through `singleQuoted` like every other interpolated value
 * (Task 4's quoting ruling overrides the Swift, which double-quoted them as trusted literals —
 * Task 3 proved `singleQuoted` is a no-op for these two strings).
 */
export function involvedCommand(gh = 'gh'): string {
  return prListCommand(gh, singleQuoted('involves:@me'))
}

export function allCommand(gh = 'gh'): string {
  return prListCommand(gh, null)
}

export function reviewRequestedCommand(gh = 'gh'): string {
  return prListCommand(gh, singleQuoted('review-requested:@me'))
}

/** Free-text search behind the New Worktree sheet (later task) — the query is user input, so it is the one case that must reject shell injection. */
export function searchCommand(query: string, gh = 'gh'): string {
  return prListCommand(gh, singleQuoted(query))
}

/** `.all` → `allCommand`; `.mine` and the defensive `.noPullRequests` fallback → `involvedCommand` (survey §2). */
export function primaryCommand(filter: PullRequestFilter, gh = 'gh'): string {
  return filter === 'all' ? allCommand(gh) : involvedCommand(gh)
}

/** One array element. A present-but-malformed `author` fails the whole element — only the top-level object carries leniency (survey §3). */
export function decodeGitHubPullRequest(raw: unknown): GitHubPullRequest | null {
  if (typeof raw !== 'object' || raw === null) return null
  const value = raw as Record<string, unknown>
  if (typeof value.number !== 'number') return null
  if (typeof value.title !== 'string') return null
  if (typeof value.url !== 'string' || value.url === '') return null
  if (typeof value.isDraft !== 'boolean') return null
  if (typeof value.updatedAt !== 'string') return null

  let author: PullRequestAuthor | null
  if (value.author === null || value.author === undefined) {
    author = null
  } else if (typeof value.author === 'object' && typeof (value.author as Record<string, unknown>).login === 'string') {
    author = { login: (value.author as Record<string, unknown>).login as string }
  } else {
    return null
  }

  return { number: value.number, title: value.title, url: value.url, author, isDraft: value.isDraft, updatedAt: value.updatedAt, reviewRequested: false }
}

const PR_SILENT_STDERR_MESSAGE = 'No pull requests available for this workspace.'
const PR_UNPARSEABLE_MESSAGE = "Couldn't read the pull requests gh returned."

/**
 * Port of `GitHubPullRequestsReader.fetch`'s single-query error branching (survey §7), with P7-R9's
 * divergence: when the array is non-empty but *every* element fails to decode, this reports
 * `unavailable` rather than an empty list. The Swift's plain leniency would make a GitHub schema
 * change look exactly like every PR having closed — the "no pull requests" vs "gh couldn't answer"
 * confusion P7-R11 exists to prevent. P7-R34 extends this same rule to the issues reader below.
 */
export function decodeGitHubPullRequestsResult(result: GhCliOutcome, timeoutMs: number): GithubReadResult<readonly GitHubPullRequest[]> {
  const failure = ghCallFailureMessage(result, timeoutMs, PR_SILENT_STDERR_MESSAGE)
  if (failure !== null) return { status: 'unavailable', message: failure }

  const raw = parseJsonArrayLenient(result.stdout)
  if (raw === null) return { status: 'unavailable', message: PR_UNPARSEABLE_MESSAGE }

  const decoded = decodeListLenient(raw, decodeGitHubPullRequest)
  if (decoded.total > 0 && decoded.values.length === 0) return { status: 'unavailable', message: PR_UNPARSEABLE_MESSAGE }
  return { status: 'ok', value: decoded.values }
}

/**
 * Port of `GitHubPullRequestsReader.merge` (survey §6, P7-R25). Dedup keyed by `url`, first
 * occurrence wins — `primary` is concatenated first, so a PR in both lists keeps `primary`'s copy of
 * every field except `reviewRequested`, recomputed from the review set regardless of which copy won.
 * Sorted by `updatedAt` descending as a plain string compare (`gh` always emits the same fixed-width
 * Zulu ISO-8601 shape, so lexicographic order equals chronological order — survey §9.5), tie-broken
 * by `number` descending, compared numerically (a batch edit can collide two PRs at the same second).
 */
export function mergePullRequests(
  primary: readonly GitHubPullRequest[],
  reviewRequested: readonly GitHubPullRequest[],
): readonly GitHubPullRequest[] {
  const reviewUrls = new Set(reviewRequested.map((pr) => pr.url))
  const byUrl = new Map<string, GitHubPullRequest>()
  for (const pr of [...primary, ...reviewRequested]) {
    if (byUrl.has(pr.url)) continue
    byUrl.set(pr.url, { ...pr, reviewRequested: reviewUrls.has(pr.url) })
  }
  return [...byUrl.values()].sort((a, b) => {
    if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? -1 : 1
    return b.number - a.number
  })
}
