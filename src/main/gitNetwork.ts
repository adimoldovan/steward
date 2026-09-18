import { attributedToOptions, gitFailureMessage, runGit } from './git.ts'
import type { GitNetworkOutcome } from '../shared/gitNetwork.ts'

/**
 * Fetch, pull, push — the changed-files pane's branch header menu (`GitSyncService.swift`/
 * `GitPullService.swift`, survey-branch.md §1). Every network call carries `http.lowSpeed*` (a
 * *stalled* transfer errors out; a merely slow one doesn't), a non-interactive environment (a
 * credential prompt fails immediately instead of hanging), and a two-minute process timeout Steward
 * never had — `http.lowSpeed*` alone doesn't bound a slow-but-alive transfer, and a hung write blocks
 * every other write queued behind it on `gitQueue`.
 */

const LOW_SPEED_ARGS = ['-c', 'http.lowSpeedLimit=1', '-c', 'http.lowSpeedTime=15']
const NETWORK_TIMEOUT_MS = 2 * 60_000

/** `GIT_SSH_COMMAND` layered onto whatever the process already inherited, never replacing it. */
function networkEnv(): NodeJS.ProcessEnv {
  const inherited = process.env.GIT_SSH_COMMAND
  const base = inherited !== undefined && inherited.length > 0 ? inherited : 'ssh'
  return {
    GIT_TERMINAL_PROMPT: '0',
    GIT_SSH_COMMAND: `${base} -o BatchMode=yes -o ConnectTimeout=10`,
  }
}

/** `workspaceRoot` defaults to `repo`; ipc.ts passes the real workspace root (`RunGitOptions.attributedTo`). */
async function runNetwork(args: readonly string[], context: string, repo: string, workspaceRoot: string): Promise<GitNetworkOutcome> {
  const result = await runGit(args, repo, {
    timeoutMs: NETWORK_TIMEOUT_MS,
    env: networkEnv(),
    ...attributedToOptions(repo, workspaceRoot),
  })
  const message = gitFailureMessage(result, context)
  return message === null ? { ok: true } : { ok: false, message }
}

export function fetchBranch(repo: string, workspaceRoot: string = repo): Promise<GitNetworkOutcome> {
  return runNetwork([...LOW_SPEED_ARGS, 'fetch'], 'Could not fetch', repo, workspaceRoot)
}

/**
 * `rev-parse @{u}` first — no network, a plain local ref check. A non-zero exit (detached HEAD, or a
 * branch with no upstream) skips `pull` entirely: the app says so itself, rather than letting `pull`
 * run and fail with git's own wording (`GitSyncService.swift:38-40`).
 */
export async function pullBranch(repo: string, workspaceRoot: string = repo): Promise<GitNetworkOutcome> {
  const preflight = await runGit(
    ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
    repo,
    attributedToOptions(repo, workspaceRoot),
  )
  if (preflight.status !== 0) {
    // `skipped` is set here and nowhere else (P6-R47): the auto-pull reads it as "nothing to show".
    return { ok: false, skipped: true, message: 'Nothing to pull: the current branch has no upstream configured.' }
  }
  return runNetwork([...LOW_SPEED_ARGS, 'pull', '--ff-only'], 'Could not pull', repo, workspaceRoot)
}

/** No `-u`/`--set-upstream`: a branch with no upstream fails with git's own message, not an app-authored one. */
export function pushBranch(repo: string, workspaceRoot: string = repo): Promise<GitNetworkOutcome> {
  return runNetwork([...LOW_SPEED_ARGS, 'push'], 'Could not push', repo, workspaceRoot)
}
