import { ghCallFailureMessage, parseJsonObjectLenient } from './githubCliResult.ts'
import type { GhCliOutcome, GithubReadResult } from './githubCliResult.ts'
import { singleQuoted } from './shellQuoting.ts'
import { latestVerdicts, type PullRequestReview } from './worktreeCIStatus.ts'

/**
 * The Pull Requests screen: every open pull request the signed-in GitHub user is involved in, across
 * all repositories, in four sections. `gh api graphql`, because `gh search prs` has no review
 * decision and no check counts. One call per section: one call for all four took 8–10 s, and GitHub
 * answers 502 past 10 s.
 */
export type MyPullRequestsSection = 'created' | 'review' | 'team' | 'closed'
export type MyPullRequestsSort = 'created' | 'updated'

export interface MyPullRequestsQuery {
  readonly created: MyPullRequestsSort
  readonly review: MyPullRequestsSort
  /** Repository owners, user or organisation, whose pull requests no section shows. */
  readonly excludedOwners: readonly string[]
}

export const MY_PULL_REQUESTS_SECTIONS: readonly MyPullRequestsSection[] = ['created', 'review', 'team', 'closed']
export const SECTION_LIMIT = 20
export const CLOSED_LIMIT = 10
// ponytail: search cannot sort by close date, so the closed section sorts the 30 most recently
// updated by `closedAt`. A pull request closed long ago but commented on today can still show.
const CLOSED_FETCH = 30

const SEARCHES: Readonly<Record<MyPullRequestsSection, string>> = {
  created: 'is:pr is:open archived:false author:@me',
  review: 'is:pr is:open archived:false user-review-requested:@me',
  team: 'is:pr is:open archived:false review-requested:@me -user-review-requested:@me',
  closed: 'is:pr is:closed archived:false involves:@me',
}

// A GitHub login. The owner goes into a quoted GraphQL string inside a quoted shell word.
const OWNER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/

export function decodeMyPullRequestsQuery(raw: unknown): MyPullRequestsQuery {
  const value = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {}
  const sort = (field: unknown): MyPullRequestsSort => (field === 'created' ? 'created' : 'updated')
  const owners = Array.isArray(value.excludedOwners) ? value.excludedOwners : []
  const excludedOwners = owners.filter((owner): owner is string => typeof owner === 'string' && OWNER.test(owner))
  return { created: sort(value.created), review: sort(value.review), excludedOwners }
}

/** The sections the renderer asked for, in screen order. Anything else, or nothing, means all four. */
export function decodeMyPullRequestsSections(raw: unknown): readonly MyPullRequestsSection[] {
  const asked = Array.isArray(raw) ? MY_PULL_REQUESTS_SECTIONS.filter((section) => raw.includes(section)) : []
  return asked.length === 0 ? MY_PULL_REQUESTS_SECTIONS : asked
}

export function sectionSearch(section: MyPullRequestsSection, query: MyPullRequestsQuery): string {
  const sort = section === 'created' ? query.created : section === 'review' ? query.review : 'updated'
  const excluded = query.excludedOwners.map((owner) => ` -org:${owner}`).join('')
  return `${SEARCHES[section]}${excluded} sort:${sort}-desc`
}

/** The section's search on github.com, for its More on GitHub button. */
export function sectionBrowseURL(section: MyPullRequestsSection, query: MyPullRequestsQuery): string {
  return `https://github.com/pulls?q=${encodeURIComponent(sectionSearch(section, query))}`
}

export function sectionLimit(section: MyPullRequestsSection): number {
  return section === 'closed' ? CLOSED_LIMIT : SECTION_LIMIT
}

const FRAGMENT = `fragment prs on SearchResultItemConnection {
  issueCount
  nodes { ... on PullRequest {
    number title url isDraft state updatedAt closedAt
    author { login avatarUrl(size: 40) }
    repository { nameWithOwner owner { __typename avatarUrl(size: 48) } }
    reviewRequests(first: 20) { nodes { requestedReviewer { ... on Team { combinedSlug } ... on User { login } } } }
    reviews(last: 50, states: [APPROVED, CHANGES_REQUESTED, DISMISSED]) { nodes { state submittedAt author { login } } }
    commits(last: 1) { nodes { commit { statusCheckRollup { state contexts {
      checkRunCount checkRunCountsByState { state count }
      statusContextCount statusContextCountsByState { state count }
    } } } } }
  } }
}`

/** The search strings come from `SEARCHES`, a validated sort and validated owners, so none holds a quote. */
export function sectionCommand(section: MyPullRequestsSection, query: MyPullRequestsQuery, gh = 'gh'): string {
  const first = section === 'closed' ? CLOSED_FETCH : SECTION_LIMIT
  const graphql = `query { result: search(type: ISSUE, first: ${first}, query: "${sectionSearch(section, query)}") { ...prs } }\n${FRAGMENT}`
  return `${gh} api graphql -f query=${singleQuoted(graphql)}`
}

export type ReviewDecision = 'APPROVED' | 'CHANGES_REQUESTED'
export type ChecksState = 'success' | 'failure' | 'pending'

export interface MyPullRequest {
  readonly number: number
  readonly title: string
  readonly url: string
  /** `owner/name`. */
  readonly repository: string
  readonly author: string | null
  readonly authorAvatar: string | null
  /** The repository owner's avatar: a user's picture or an organisation's logo. */
  readonly ownerAvatar: string | null
  /** A user's picture is drawn round, an organisation's logo square, as GitHub does. */
  readonly ownerIsUser: boolean
  readonly isDraft: boolean
  readonly state: 'OPEN' | 'CLOSED' | 'MERGED'
  readonly updatedAt: string
  readonly closedAt: string | null
  /**
   * Read from the reviews, not from GitHub's `reviewDecision`: that field ignores an approval from
   * a reviewer who cannot push to the repository.
   */
  readonly reviewDecision: ReviewDecision | null
  /** The logins behind `reviewDecision`. Empty when it is null. */
  readonly reviewers: readonly string[]
  /** The teams asked to review, as `org/team`. */
  readonly teams: readonly string[]
  readonly checks: { readonly state: ChecksState; readonly passed: number; readonly total: number } | null
}

export interface MyPullRequestsList {
  readonly items: readonly MyPullRequest[]
  /** Every match on GitHub, not only the ones fetched. */
  readonly total: number
}

/** Each section is read on its own, so one can fail while the others show. A read holds only the sections it asked for. */
export type MyPullRequests = Readonly<Partial<Record<MyPullRequestsSection, GithubReadResult<MyPullRequestsList>>>>

type Json = Record<string, unknown>
const object = (value: unknown): Json | null => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null)
const array = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])

/** The renderer loads these as `<img>`, so only an `https` URL gets through. */
function avatar(raw: unknown): string | null {
  const url = object(raw)?.avatarUrl
  return typeof url === 'string' && url.startsWith('https://') ? url : null
}

const PASSING = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED'])

function countPassing(counts: unknown): number {
  let passed = 0
  for (const entry of array(counts)) {
    const value = object(entry)
    if (value !== null && typeof value.state === 'string' && PASSING.has(value.state) && typeof value.count === 'number') passed += value.count
  }
  return passed
}

function decodeChecks(raw: unknown): MyPullRequest['checks'] {
  const commit = object(object(array(object(raw)?.nodes)[0])?.commit)
  const rollup = object(commit?.statusCheckRollup)
  const contexts = object(rollup?.contexts)
  if (rollup === null || contexts === null) return null
  const total = (typeof contexts.checkRunCount === 'number' ? contexts.checkRunCount : 0) + (typeof contexts.statusContextCount === 'number' ? contexts.statusContextCount : 0)
  if (total === 0) return null
  const state: ChecksState = rollup.state === 'SUCCESS' ? 'success' : rollup.state === 'FAILURE' || rollup.state === 'ERROR' ? 'failure' : 'pending'
  return { state, passed: countPassing(contexts.checkRunCountsByState) + countPassing(contexts.statusContextCountsByState), total }
}

/**
 * The rules of `pullRequestApproval` (`worktreeCIStatus.ts`), kept in step with it: one change
 * request outweighs any approval, and a reviewer asked again no longer approves, but still blocks.
 */
function decodeReview(reviews: unknown, requests: unknown): Pick<MyPullRequest, 'reviewDecision' | 'reviewers'> {
  const decoded: PullRequestReview[] = []
  for (const node of array(object(reviews)?.nodes)) {
    const { state, submittedAt, author } = object(node) ?? {}
    const login = object(author)?.login
    if (typeof state !== 'string' || typeof submittedAt !== 'string') continue
    decoded.push({ author: typeof login === 'string' ? { login } : null, state, submittedAt })
  }
  const asked = new Set(
    array(object(requests)?.nodes)
      .map((node) => object(object(node)?.requestedReviewer)?.login)
      .filter((login): login is string => typeof login === 'string')
      .map((login) => login.toLowerCase()),
  )
  const verdicts = [...latestVerdicts(decoded)]
  const logins = (keep: (key: string, state: string) => boolean): string[] =>
    verdicts.filter(([key, review]) => keep(key, review.state)).map(([, review]) => review.author!.login)
  const blocking = logins((_, state) => state === 'CHANGES_REQUESTED')
  if (blocking.length > 0) return { reviewDecision: 'CHANGES_REQUESTED', reviewers: blocking }
  const approving = logins((key, state) => state === 'APPROVED' && !asked.has(key))
  return approving.length > 0 ? { reviewDecision: 'APPROVED', reviewers: approving } : { reviewDecision: null, reviewers: [] }
}

const STATES = new Set<unknown>(['OPEN', 'CLOSED', 'MERGED'])

export function decodeMyPullRequest(raw: unknown): MyPullRequest | null {
  const value = object(raw)
  if (value === null) return null
  const { number, title, url, isDraft, state, updatedAt, closedAt } = value
  if (typeof number !== 'number' || typeof title !== 'string' || typeof url !== 'string' || url === '') return null
  if (typeof isDraft !== 'boolean' || typeof updatedAt !== 'string' || !STATES.has(state)) return null
  const repositoryNode = object(value.repository)
  const repository = repositoryNode?.nameWithOwner
  if (typeof repository !== 'string') return null
  const login = object(value.author)?.login
  const teams = array(object(value.reviewRequests)?.nodes)
    .map((node) => object(object(node)?.requestedReviewer)?.combinedSlug)
    .filter((slug): slug is string => typeof slug === 'string')
  return {
    number,
    title,
    url,
    repository,
    author: typeof login === 'string' ? login : null,
    authorAvatar: avatar(value.author),
    ownerAvatar: avatar(repositoryNode?.owner),
    ownerIsUser: object(repositoryNode?.owner)?.__typename === 'User',
    isDraft,
    state: state as MyPullRequest['state'],
    updatedAt,
    closedAt: typeof closedAt === 'string' ? closedAt : null,
    ...decodeReview(value.reviews, value.reviewRequests),
    teams,
    checks: decodeChecks(value.commits),
  }
}

function decodeSection(section: MyPullRequestsSection, raw: unknown): MyPullRequestsList | null {
  const value = object(raw)
  if (value === null || typeof value.issueCount !== 'number') return null
  const items = array(value.nodes)
    .map(decodeMyPullRequest)
    .filter((pullRequest) => pullRequest !== null)
  if (section !== 'closed') return { items, total: value.issueCount }
  // ISO-8601 Zulu strings: lexicographic order is chronological order.
  const closed = items.sort((a, b) => (b.closedAt ?? '').localeCompare(a.closedAt ?? ''))
  return { items: closed.slice(0, CLOSED_LIMIT), total: value.issueCount }
}

const UNPARSEABLE = "Couldn't read the pull requests gh returned."

export function decodeSectionResult(section: MyPullRequestsSection, result: GhCliOutcome, timeoutMs: number): GithubReadResult<MyPullRequestsList> {
  const failure = ghCallFailureMessage(result, timeoutMs, "Couldn't read your pull requests from GitHub.")
  if (failure !== null) return { status: 'unavailable', message: failure }
  const list = decodeSection(section, object(parseJsonObjectLenient(result.stdout)?.data)?.result)
  return list === null ? { status: 'unavailable', message: UNPARSEABLE } : { status: 'ok', value: list }
}
