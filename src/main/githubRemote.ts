import { runGit } from './git.ts'
import type { GitResult } from './git.ts'
import { parse, toWebURL } from '../shared/githubRemoteURL.ts'

/**
 * The repo web base URL (`https://host/owner/repo`) for a git remote string, or `null` when the string
 * isn't a recognisable `owner/repo` remote. `parse` in `src/shared/githubRemoteURL.ts` decides, so the
 * browse links get its rulings: a nested `group/subgroup/repo` path and a host, owner or repo holding
 * whitespace or a control character are refused, never truncated or cleaned (P7-R20, P7-R31), and the
 * URL is always `https` whatever the remote's own scheme (P7-R32).
 */
export function parseRemote(remote: string): string | null {
  const parsed = parse(remote)
  return parsed === null ? null : toWebURL(parsed)
}

/**
 * A non-zero exit (no origin, not a repository) means "no URL", regardless of whatever `git`
 * happened to put on stdout — kept separate from `repoURL` so the status check is unit-testable
 * without a real `git` process.
 */
export function resolveOrigin(result: GitResult): string | null {
  if (result.status !== 0) return null
  return parseRemote(result.stdout.toString('utf8'))
}

/**
 * The repo web URL for `root`, resolved from its `origin` remote — one cheap `git remote get-url`
 * with no network round-trip, run through `runGit` (so it appears in the Activity pane, ruling
 * P5-R72).
 */
export async function repoURL(root: string): Promise<string | null> {
  return resolveOrigin(await runGit(['remote', 'get-url', 'origin'], root))
}
