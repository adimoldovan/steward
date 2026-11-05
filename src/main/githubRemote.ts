import { homedir } from 'node:os'
import { runGit } from './git.ts'
import type { GitResult } from './git.ts'
import { parse, toWebURL, type GitHubRemote } from '../shared/githubRemoteURL.ts'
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
 * `owner/repo`, lower-cased, to the first top-level workspace whose one remote is `origin` on that
 * github.com repository: the Pull Requests screen's worktree actions need a workspace to put the
 * worktree in. A clone with a second remote is left out: `gh pr checkout <number>` then picks its
 * own base repository (an `upstream` before `origin`), and could check out another repository's
 * pull request with the same number.
 */
export async function readRepoWorkspaces(): Promise<Record<string, string>> {
  const read = await readWorkspaces()
  if (!read.ok) return {}
  const home = homedir()
  const candidates = rootWorkspaces(read.workspaces).filter((workspace) => !isArchived(workspace))
  const remotes = await Promise.all(candidates.map((workspace) => soleOriginRemote(expandTilde(workspace.path, home))))
  const map: Record<string, string> = {}
  candidates.forEach(({ id }, index) => {
    const remote = remotes[index]
    if (remote == null || remote.host.toLowerCase() !== 'github.com') return
    map[`${remote.owner}/${remote.repo}`.toLowerCase()] ??= id
  })
  return map
}

/**
 * Memoised by path, because `config:changed` fires on every `workspaces.json` write — a rename, a
 * reorder, a group change, a worktree added — and re-spawning `git` for every workspace on each one
 * buys nothing: a remote essentially never changes. The cache is never invalidated, which is exactly
 * the refresh policy the logo already has: a new remote appears at the next app start. The promise
 * is cached, not the value, so two readers at once spawn one `git`.
 */
function memoisedGit<T>(args: readonly string[], decode: (stdout: string) => T): (root: string) => Promise<T | null> {
  const cache = new Map<string, Promise<T | null>>()
  return (root) => {
    const cached = cache.get(root)
    if (cached !== undefined) return cached
    const answer = runGit(args, root).then((result) => {
      // A launch failure or a timeout is not an answer, so it is not cached — a VM that comes up
      // later gets its logo at the next read rather than being written off for the run.
      if (result.status === null) cache.delete(root)
      return result.status === 0 ? decode(result.stdout.toString('utf8')) : null
    })
    cache.set(root, answer)
    return answer
  }
}

const originRemote = memoisedGit(['remote', 'get-url', 'origin'], parse)
/**
 * Not memoised, unlike `originRemote`: it guards against checking out the wrong repository, and
 * `git remote add` or `set-url` can change the answer at any time. `git remote -v` prints one
 * `<name>\t<url> (fetch)` and one `(push)` line per remote; a partial clone adds `[blob:none]` after
 * `(fetch)`.
 */
async function soleOriginRemote(root: string): Promise<GitHubRemote | null> {
  const result = await runGit(['remote', '-v'], root)
  if (result.status !== 0) return null
  const lines = result.stdout.toString('utf8').split('\n').filter((line) => line.trim() !== '')
  if (lines.some((line) => !line.startsWith('origin\t'))) return null
  const url = lines.map((line) => /^origin\t(\S+) \(fetch\)/.exec(line)?.[1]).find((match) => match !== undefined)
  return url === undefined ? null : parse(url)
}

async function avatarURL(root: string): Promise<string | null> {
  const parsed = await originRemote(root)
  // `parse` refuses a host that is not a hostname, so only the owner needs encoding — and it needs
  // it, since a `?` or `#` there would otherwise cut the renderer's query string off the end.
  return parsed === null ? null : `https://${parsed.host}/${encodeURIComponent(parsed.owner)}.png`
}
