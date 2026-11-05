import {
  decodeGitHubPullRequestsResult,
  mergePullRequests,
  primaryCommand,
  reviewRequestedCommand,
  searchCommand,
} from '../shared/githubPullRequest.ts'
import type { GitHubPullRequest, PullRequestFilter } from '../shared/githubPullRequest.ts'
import type { GithubReadResult } from '../shared/githubCliResult.ts'
import { decodeSectionResult, sectionCommand } from '../shared/myPullRequests.ts'
import type { MyPullRequests, MyPullRequestsSection, MyPullRequestsQuery } from '../shared/myPullRequests.ts'
import { workspaceCommandLine } from '../shared/worktreePullRequest.ts'
import { CLI_TIMEOUT_MS, runCli } from './cli.ts'
import type { RunCliOptions } from './cli.ts'

/**
 * The thin reader half of `GitHubPullRequestsReader` — the command builders,
 * per-query parse, and `mergePullRequests` do the real work in `src/shared/githubPullRequest.ts`;
 * this runs the primary query (chosen by `filter`) and the `review-requested:@me` query concurrently
 * ("a caller firing two queries runs them concurrently rather than accepting 60s", `cli.ts`), then
 * merges them. `cwd` is required for the same reason as the other readers.
 *
 * Only the primary query's failure reaches the caller. A failed review-requested query
 * swallows to `[]` and surfaces no message — the pane shows correct rows with zero review badges,
 * not an error. The "none" vs "couldn't find out" rule is about a worktree's PR *state*, and
 * this is only a badge on rows that are themselves already correct.
 *
 * A remote workspace's prefix runs both queries in its VM, rooted at `cwd`'s VM path.
 */
export async function readGitHubPullRequests(
  cwd: string,
  filter: PullRequestFilter,
  gh = 'gh',
  options: RunCliOptions = {},
  remoteCommand: string | null = null,
): Promise<GithubReadResult<readonly GitHubPullRequest[]>> {
  const timeoutMs = options.timeoutMs ?? CLI_TIMEOUT_MS
  const [primaryResult, reviewResult] = await Promise.all([
    runCli(workspaceCommandLine(primaryCommand(filter, gh), remoteCommand, cwd), cwd, options),
    runCli(workspaceCommandLine(reviewRequestedCommand(gh), remoteCommand, cwd), cwd, options),
  ])

  const primary = decodeGitHubPullRequestsResult(primaryResult, timeoutMs)
  if (primary.status === 'unavailable') return primary

  const review = decodeGitHubPullRequestsResult(reviewResult, timeoutMs)
  const reviewRequested = review.status === 'ok' ? review.value : []

  return { status: 'ok', value: mergePullRequests(primary.value, reviewRequested) }
}

/**
 * `GitHubPullRequestsReader.search`: the New Worktree sheet's free-text search across all authors. The
 * query is user input and reaches `gh` only through `searchCommand`'s `singleQuoted`. One
 * query, merged against nothing — the sheet's rows carry no review badge.
 */
export async function searchGitHubPullRequests(
  cwd: string,
  query: string,
  gh = 'gh',
  options: RunCliOptions = {},
  remoteCommand: string | null = null,
): Promise<GithubReadResult<readonly GitHubPullRequest[]>> {
  const result = await runCli(workspaceCommandLine(searchCommand(query, gh), remoteCommand, cwd), cwd, options)
  const decoded = decodeGitHubPullRequestsResult(result, options.timeoutMs ?? CLI_TIMEOUT_MS)
  return decoded.status === 'ok' ? { status: 'ok', value: mergePullRequests(decoded.value, []) } : decoded
}

/** The Pull Requests screen's sections, read together, across every repository, so from `home`. */
export async function readMyPullRequests(
  query: MyPullRequestsQuery,
  sections: readonly MyPullRequestsSection[],
  home: string,
  gh = 'gh',
  options: RunCliOptions = {},
): Promise<MyPullRequests> {
  const timeoutMs = options.timeoutMs ?? CLI_TIMEOUT_MS
  const results = await Promise.all(
    sections.map(async (section) => decodeSectionResult(section, await runCli(sectionCommand(section, query, gh), home, options), timeoutMs)),
  )
  return Object.fromEntries(sections.map((section, index) => [section, results[index]!])) as MyPullRequests
}
