import { decodeGitHubIssuesResult, issuesCommand } from '../shared/githubIssue.ts'
import type { GitHubIssue } from '../shared/githubIssue.ts'
import type { GithubReadResult } from '../shared/githubCliResult.ts'
import { CLI_TIMEOUT_MS, runCli } from './cli.ts'
import type { RunCliOptions } from './cli.ts'

/**
 * The thin reader half of `GitHubIssuesReader` (survey §2, §7) — `issuesCommand`/
 * `decodeGitHubIssuesResult` do the real work in `src/shared/githubIssue.ts`; this just spawns
 * `gh issue list` and hands the result to the parser. `cwd` is required (P7-R30): `gh` resolves the
 * repo from it, and an omitted `cwd` would silently ask about whatever repo the app is sitting in.
 */
export async function readGitHubIssues(
  cwd: string,
  gh = 'gh',
  options: RunCliOptions = {},
): Promise<GithubReadResult<readonly GitHubIssue[]>> {
  const result = await runCli(issuesCommand(gh), cwd, options)
  return decodeGitHubIssuesResult(result, options.timeoutMs ?? CLI_TIMEOUT_MS)
}
