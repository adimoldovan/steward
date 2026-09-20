/**
 * Parses a `git remote get-url origin` line into the host/owner/repo it names. A path with more
 * than two segments (a GitLab-style `group/subgroup/repo` remote) is rejected rather than
 * truncated: a truncated owner/repo names a different repository.
 *
 * The result is components, not a URL. `toWebURL` below builds one, always `https`, regardless of
 * the remote's own scheme.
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
  if (segments.length > 2) return null // Reject rather than truncate a nested path

  const [owner, repo] = segments as [string, string]

  // Reject rather than sanitize.
  if (hasWhitespaceOrControl(host) || hasWhitespaceOrControl(owner) || hasWhitespaceOrControl(repo)) {
    return null
  }

  return { host, owner, repo }
}

function hasWhitespaceOrControl(value: string): boolean {
  return /[\s\x00-\x1f\x7f]/.test(value)
}

/** The repo's web base URL — always `https`, whatever scheme the remote itself carried. */
export function toWebURL(remote: GitHubRemote): string {
  return `https://${remote.host}/${remote.owner}/${remote.repo}`
}
