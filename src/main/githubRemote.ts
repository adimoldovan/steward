import { homedir } from 'node:os'
import { runGit } from './git.ts'
import type { GitResult } from './git.ts'
import { parse, toWebURL } from '../shared/githubRemoteURL.ts'
import { expandTilde, isArchived, rootWorkspaces } from '../shared/workspace.ts'
import { readGitRepoIDs, readWorkspaces } from './configStore.ts'

/**
 * The repo web base URL (`https://host/owner/repo`) for a git remote string, or `null` when the string
 * isn't a recognisable `owner/repo` remote. `parse` in `src/shared/githubRemoteURL.ts` decides, so the
 * browse links get its rules: a nested `group/subgroup/repo` path and a host, owner or repo holding
 * whitespace or a control character are refused, never truncated or cleaned, and the
 * URL is always `https` whatever the remote's own scheme.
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
 * with no network round-trip, run through `runGit` so it appears in the Activity pane.
 */
export async function repoURL(root: string): Promise<string | null> {
  return resolveOrigin(await runGit(['remote', 'get-url', 'origin'], root))
}

/**
 * `workspace id -> avatar URL` for every top-level workspace whose `origin` names an owner — what
 * the sidebar draws in place of the initial, in both of its states. Worktrees are skipped: the rail
 * already shows them an icon of their own, and they share their parent's remote anyway.
 *
 * The URL is built from the remote's *own* host, so a GitHub Enterprise workspace gets its own
 * server's avatar rather than github.com's. A host that serves no such path (a GitLab remote) 404s
 * and the row falls back to its initial, so no host allowlist is needed here.
 *
 * Off the critical path like `readGitRepoIDs`, and gated on it, so a folder that isn't a repository
 * never spawns a git process here. A workspace with no recognisable remote is simply absent.
 */
export async function readWorkspaceLogos(): Promise<Record<string, string>> {
  const [read, gitRepoIDs] = await Promise.all([readWorkspaces(), readGitRepoIDs()])
  if (!read.ok) return {}

  const repos = new Set(gitRepoIDs)
  const home = homedir()
  // `rootWorkspaces`, not `parentID === null`, so this agrees with the rows the sidebar actually
  // draws: a workspace whose `parentID` names nothing is a root there, and would otherwise be the
  // one row that never got a logo.
  const candidates = rootWorkspaces(read.workspaces)
    .filter((workspace) => !isArchived(workspace) && repos.has(workspace.id))
    .map((workspace) => ({ id: workspace.id, root: expandTilde(workspace.path, home) }))
  const urls = await Promise.all(candidates.map(({ root }) => avatarURL(root)))

  const logos: Record<string, string> = {}
  candidates.forEach(({ id }, index) => {
    const url = urls[index]!
    if (url !== null) logos[id] = url
  })
  return logos
}

/**
 * Memoised by path, because `config:changed` fires on every `workspaces.json` write — a rename, a
 * reorder, a group change, a worktree added — and re-spawning `git` for every workspace on each one
 * buys nothing: a remote essentially never changes. The cache is never invalidated, which is exactly
 * the refresh policy the logo already has: a new remote appears at the next app start.
 */
const avatarURLs = new Map<string, string | null>()

async function avatarURL(root: string): Promise<string | null> {
  const cached = avatarURLs.get(root)
  if (cached !== undefined) return cached

  const result = await runGit(['remote', 'get-url', 'origin'], root)
  // A launch failure or a timeout is not an answer, so it is not cached — a VM that comes up later
  // gets its logo at the next read rather than being written off for the run.
  if (result.status === null) return null

  const parsed = result.status === 0 ? parse(result.stdout.toString('utf8')) : null
  // `parse` refuses a host that is not a hostname, so only the owner needs encoding — and it needs
  // it, since a `?` or `#` there would otherwise cut the renderer's query string off the end.
  const url = parsed === null ? null : `https://${parsed.host}/${encodeURIComponent(parsed.owner)}.png`
  avatarURLs.set(root, url)
  return url
}
