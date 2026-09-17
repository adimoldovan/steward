import { parseJsonObjectLenient } from './githubCliResult.ts'
import type { GhCliOutcome } from './githubCliResult.ts'

/**
 * Port of `GitHubViewerReader` (survey §2, §4): the authenticated GitHub login, resolved from
 * `gh api user`. `gh` is a bare token, never quoted — quoting it would defeat the alias resolution
 * that running through a login-interactive shell exists to provide (see the `src/main/cli.ts` header).
 */
export function viewerCommand(gh = 'gh'): string {
  return `${gh} api user`
}

/**
 * The `login` field, or `null` for any failure at all — launch, timeout, non-zero exit, unparseable
 * output, and a blank login string all collapse to the same `null` (survey §4). Every other key
 * `gh api user` returns is ignored. There is no distinct message for this reader: its one consumer
 * treats "can't identify my own PRs/reviews" the same whatever broke.
 */
export function parseViewerLogin(result: GhCliOutcome): string | null {
  // Every non-`null` `GhCliOutcome` failure (launch, timeout, non-zero exit) leaves `status !== 0`;
  // only a clean exit reaches the parse below.
  if (result.status !== 0) return null
  const parsed = parseJsonObjectLenient(result.stdout)
  if (parsed === null) return null
  const login = parsed.login
  return typeof login === 'string' && login !== '' ? login : null
}
