import { spawn as nodeSpawn } from 'node:child_process'
import { activityKey, recordCliRun } from './activityLog.ts'
import type { Spawn } from './externalApps.ts'
import { Semaphore } from './semaphore.ts'

/**
 * The one place StewardX spawns an external CLI — `gh`, `fizzy`, and the OrbStack bridge probe
 * (port of `LoginShellCLI.swift`, P7-R1). A sibling of `runGit`, not a generalization of it
 * (P7-R4): `runGit` spawns `/usr/bin/git` as plain argv with `shell: false`, where a metacharacter
 * is always a literal argument. This runner cannot. It takes a **command line**, re-parsed by a
 * shell, because that is the only way `gh`/`fizzy` resolve on the user's `PATH` and the only way a
 * remote workspace's `orb -m <vm>` prefix works at all.
 *
 * There is therefore **no argv escape hatch**. Every value a caller interpolates into that line —
 * branch name, search query, board id, path — goes through `singleQuoted` from
 * `src/shared/shellQuoting.ts` (P7-R24), so a branch named `$(rm -rf ~)` reaches `gh` as those
 * literal characters. The one thing never quoted is the configured tool token itself (`gh`, or a
 * user's own `ghe`): quoting a bare word blocks the alias resolution that running through `-l -i`
 * exists to provide, and that token is the user's own config, at the same trust level as
 * `claudeCommand`.
 *
 * Remote workspaces are **not** a second spawn path. There is always exactly one spawned process,
 * the Mac-side login shell; remoteness only changes the string handed to its `-c`. Callers pick
 * `script(...)` or `rooted(...)` from `src/shared/remoteShell.ts` and this runner spawns what it is
 * given — it never wraps a command on its own (P7-R2).
 */

/** Per invocation, not per logical read (`LoginShellCLI.swift:47`). A caller firing two queries runs them concurrently rather than accepting 60s. */
export const CLI_TIMEOUT_MS = 30_000

/**
 * Slots in the app-wide limiter (`StewardSettings.swift:44`). Shared by everything: background
 * PR/CI detectors polling every worktree queue behind the same four slots as a pane's manual
 * refresh. Without it the first sidebar scan fans one spawn out per worktree at once, each paying
 * the login shell's ~0.2s of `.zshrc` sourcing.
 *
 * Steward reads this from `~/.config/steward/settings.json` (1-32, once at launch). StewardX has no
 * settings file yet, so it is a constant until one exists.
 */
export const MAX_CONCURRENT_CLI_RUNS = 4

/**
 * How long a run that has already exited may still wait on its pipes (`ProcessRunner.swift:115`).
 * They normally EOF the instant the child closes them, but a grandchild that outlived the shell
 * holds them open — and Node's `close` event waits for *every* holder, so without this a
 * backgrounded job would hang the caller forever rather than for two seconds.
 */
const DRAIN_GRACE_MS = 2_000

/**
 * A process result, and nothing more opinionated (P7-R3). `fizzy` reports handled failures inside
 * its JSON envelope with exit status 0, so "non-zero means failed" is true for `gh` and false for
 * `fizzy` — a runner that returned a verdict would have to be wrong for one of its two tools. Each
 * reader decides what its own failure looks like.
 *
 * `status`/`timedOut` disambiguate the two ways a run reports no exit code, as in `GitResult`: a
 * launch failure (`status: null, timedOut: false`) and a kill on timeout (`status: null,
 * timedOut: true`).
 *
 * Text, not bytes, unlike `GitResult`: every consumer either parses JSON or reads the first line of
 * stderr. Nothing here can be binary, and nothing needs to detect invalid UTF-8 the way the status
 * porcelain parser does.
 */
export interface CliResult {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
  readonly timedOut: boolean
}

export interface RunCliOptions {
  /** Sends `SIGTERM` and reports `timedOut: true` once this many ms pass with no exit. */
  readonly timeoutMs?: number
  /** Files this run's activity-log entry under this directory instead of `cwd` — same rule as `RunGitOptions.attributedTo`. */
  readonly attributedTo?: string
  /** Injected so no unit test ever spawns a real shell. */
  readonly spawn?: Spawn
}

/**
 * `-l` **and** `-i` together, never `-l` alone (`LoginShellCLI.swift:14-17`, f-227). A GUI-launched
 * app inherits a PATH without Homebrew's `/opt/homebrew/bin`, and a non-interactive login shell
 * doesn't source `.zshrc` — which is where both that PATH addition and any `gh` alias live. `$SHELL`
 * comes from the inherited environment, never from `/etc/passwd`.
 */
function loginShell(): string {
  return process.env.SHELL ?? '/bin/zsh'
}

/** The app-wide limiter. Module-scoped so no caller can opt out of the cap by forgetting to pass one. */
const limiter = new Semaphore(MAX_CONCURRENT_CLI_RUNS)

/**
 * Runs `commandLine` through a login-interactive shell in `cwd`, behind the shared concurrency cap.
 * `cwd` is always the **Mac-side** path even for a remote workspace: `gh` discovers the repo from
 * the git remote there, and `orb` ignores the caller's working directory entirely (which is why a
 * remote line `cd`s on the far side instead).
 */
export function runCli(commandLine: string, cwd: string, options: RunCliOptions = {}): Promise<CliResult> {
  return limiter.run(() => spawnLoginShell(commandLine, cwd, options))
}

function spawnLoginShell(commandLine: string, cwd: string, options: RunCliOptions): Promise<CliResult> {
  const timeoutMs = options.timeoutMs ?? CLI_TIMEOUT_MS
  const spawnFn = options.spawn ?? nodeSpawn
  const startedAt = Date.now()
  const directory = options.attributedTo ?? cwd
  // Started beside the spawn and never awaited here, exactly as `runGit` does it: `activityKey` can
  // hang on a dead mount, and gating every CLI call on that stat would make one unmounted workspace
  // stall the others.
  const keyPromise = activityKey(directory)
  return new Promise((resolve) => {
    // The child inherits the app's environment whole. Nothing is injected and nothing stripped:
    // both tools authenticate from their own stores, so there is no credential to pass (P7-R5).
    const child = spawnFn(loginShell(), ['-l', '-i', '-c', commandLine], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let timedOut = false
    let settled = false
    let graceTimer: ReturnType<typeof setTimeout> | undefined

    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
    }, timeoutMs)

    // Both streams are read as they arrive. Draining one to completion before touching the other
    // deadlocks a command that floods both past the ~64KB pipe buffer — Foundation's runner needed
    // a queue per stream for this, and Node needs both handlers registered up front.
    child.stdout?.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
    child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk))

    const settle = (status: number | null, ranTimedOut: boolean, launchErrorMessage: string): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (graceTimer !== undefined) clearTimeout(graceTimer)
      const stdout = Buffer.concat(stdoutChunks)
      const stderr = Buffer.concat(stderrChunks)
      // `resolve` runs in a `finally` so a throw out of `recordCliRun` (or a rejection out of
      // `keyPromise`) still settles the caller instead of hanging it forever.
      const finish = (key: string): void => {
        try {
          recordCliRun({ commandLine, directory, startedAt, status, timedOut: ranTimedOut, stdout, stderr, launchErrorMessage }, key)
        } finally {
          resolve({ status, stdout: stdout.toString('utf8'), stderr: stderr.toString('utf8'), timedOut: ranTimedOut })
        }
      }
      void keyPromise.then(finish, () => finish(directory))
    }

    child.on('error', (error) => settle(null, false, error.message))
    child.on('exit', (code) => {
      graceTimer = setTimeout(() => settle(code, timedOut, ''), DRAIN_GRACE_MS)
    })
    child.on('close', (code) => settle(code, timedOut, ''))
  })
}
