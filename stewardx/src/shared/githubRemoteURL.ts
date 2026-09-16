/**
 * Parses a `git remote get-url origin` line into the host/owner/repo it names. Ported from
 * `Steward/GitHub/GitHubRemoteURL.swift` (survey §1) — same algorithm, one deliberate divergence
 * (P7-R20): a path with more than two segments (a GitLab-style `group/subgroup/repo` remote) is
 * rejected here rather than silently truncated to its first two segments as the Swift does. The
 * Swift's truncation was never pinned by a test either way, and a truncated owner/repo names a
 * different repository, not a lenient reading of the same one.
 *
 * The Swift's result was a `URL` — always `https://host/owner/repo`, whatever scheme the remote
 * itself carried (`http://` upgraded, `ssh://`/`git://` converted). This result is components, not
 * a URL, so that guarantee lives nowhere here: a web URL built from `host`/`owner`/`repo` is always
 * `https`, regardless of the remote's own scheme, and the caller that needs one builds it (Task 4).
 */

export interface GitHubRemote {
  host: string
  owner: string
  repo: string
}

export function parse(remote: string): GitHubRemote | null {
  const trimmed = remote.trim()
  if (trimmed === '') return null

  let host: string
  let path: string

  const schemeIndex = trimmed.indexOf('://')
  if (schemeIndex !== -1) {
    let rest = trimmed.slice(schemeIndex + 3)
    const atIndex = rest.indexOf('@')
    if (atIndex !== -1) rest = rest.slice(atIndex + 1)
    const slashIndex = rest.indexOf('/')
    if (slashIndex === -1) return null
    host = rest.slice(0, slashIndex)
    path = rest.slice(slashIndex + 1)
  } else {
    const colonIndex = trimmed.indexOf(':')
    if (colonIndex === -1) return null
    host = trimmed.slice(0, colonIndex)
    path = trimmed.slice(colonIndex + 1)
    const atIndex = host.indexOf('@')
    if (atIndex !== -1) host = host.slice(atIndex + 1)
  }

  const portIndex = host.indexOf(':')
  if (portIndex !== -1) host = host.slice(0, portIndex)

  if (path.startsWith('/')) path = path.slice(1)
  if (path.endsWith('/')) path = path.slice(0, -1)
  if (path.endsWith('.git')) path = path.slice(0, -4)

  const segments = path.split('/').filter((segment) => segment !== '')
  if (host === '' || segments.length < 2) return null
  if (segments.length > 2) return null // P7-R20: reject rather than truncate a nested path

  const [owner, repo] = segments as [string, string]

  // P7-R31: replaces the Swift's URL(string:) well-formedness check — reject rather than sanitize.
  if (hasWhitespaceOrControl(host) || hasWhitespaceOrControl(owner) || hasWhitespaceOrControl(repo)) {
    return null
  }

  return { host, owner, repo }
}

function hasWhitespaceOrControl(value: string): boolean {
  return /[\s\x00-\x1f\x7f]/.test(value)
}

/**
 * P7-R32: the repo's web base URL — always `https`, whatever scheme the remote itself carried, the
 * guarantee `parse`'s `URL` result used to carry in the Swift (this module's own doc comment, and
 * survey §1). Small and pure so "open in browser" (a later task) needs nothing more than this plus
 * `parse`.
 */
export function toWebURL(remote: GitHubRemote): string {
  return `https://${remote.host}/${remote.owner}/${remote.repo}`
}
