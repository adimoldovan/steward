import { runGit } from './git.ts'
import type { GitResult } from './git.ts'

/**
 * A port of `GitHubRemoteURL.parse` (`Steward/GitHub/GitHubRemoteURL.swift:17-59`): the repo web
 * base URL (`https://host/owner/repo`) parsed from a git remote string, or `null` when the string
 * isn't a recognisable `owner/repo` remote. Handles SCP-like SSH (`git@host:owner/repo.git`) and
 * the URL schemes (`https://…`, `ssh://…`, `git://…`), with an optional `user@`, an explicit
 * `:port` (meaningless once the output is always `https`), a trailing `.git`, and a trailing slash
 * all stripped. The host is kept as-is — not pinned to `github.com` — so a GitHub Enterprise
 * remote resolves too.
 */
export function parseRemote(remote: string): string | null {
  const trimmed = remote.trim()
  if (trimmed === '') return null

  let host: string
  let rawPath: string
  const schemeIndex = trimmed.indexOf('://')
  if (schemeIndex !== -1) {
    let rest = trimmed.slice(schemeIndex + 3)
    const at = rest.indexOf('@')
    if (at !== -1) rest = rest.slice(at + 1)
    const slash = rest.indexOf('/')
    if (slash === -1) return null
    let hostPart = rest.slice(0, slash)
    const portColon = hostPart.indexOf(':')
    if (portColon !== -1) hostPart = hostPart.slice(0, portColon)
    host = hostPart
    rawPath = rest.slice(slash + 1)
  } else {
    const colon = trimmed.indexOf(':')
    if (colon === -1) return null
    let hostPart = trimmed.slice(0, colon)
    const at = hostPart.indexOf('@')
    if (at !== -1) hostPart = hostPart.slice(at + 1)
    host = hostPart
    rawPath = trimmed.slice(colon + 1)
  }

  let path = rawPath
  // The leading-slash strip is faithful parity with the Swift, not a load-bearing line here: the
  // empty-component filter below already drops a leading slash's empty first component, so no
  // input distinguishes stripped from unstripped. The trailing-slash strip below *is* load-bearing
  // — it is what lets the `.git` suffix check see a `.git` that a trailing slash would otherwise hide.
  if (path.startsWith('/')) path = path.slice(1)
  if (path.endsWith('/')) path = path.slice(0, -1)
  if (path.endsWith('.git')) path = path.slice(0, -4)

  const components = path.split('/').filter((part) => part.length > 0)
  if (host === '' || components.length < 2) return null
  return `https://${host}/${components.slice(0, 2).join('/')}`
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
