import { spawn as nodeSpawn } from 'node:child_process'
import { activityKey, recordCliRun } from './activityLog.ts'
import type { Spawn } from './externalApps.ts'
import { Semaphore } from './semaphore.ts'

/**
 * The one place Steward spawns an external CLI — `gh`, `fizzy`, and the OrbStack bridge probe
 * (port of `LoginShellCLI.swift`). A sibling of `runGit`, not a generalization of it:
 * `runGit` spawns `/usr/bin/git` as plain argv with `shell: false`, where a metacharacter
 * is always a literal argument. This runner cannot. It takes a **command line**, re-parsed by a
 * shell, because that is the only way `gh`/`fizzy` resolve on the user's `PATH` and the only way a
 * remote workspace's `orb -m <vm>` prefix works at all.
 *
 * There is therefore **no argv escape hatch**. Every value a caller interpolates into that line —
 * branch name, search query, board id, path — goes through `singleQuoted` from
 * `src/shared/shellQuoting.ts`, so a branch named `$(touch pwned)` reaches `gh` as those
 * literal characters. The one thing never quoted is the configured tool token itself (`gh`, or a
 * user's own `ghe`): quoting a bare word blocks the alias resolution that running through `-l -i`
 * exists to provide, and that token is the user's own config, at the same trust level as
 * `claudeCommand`.
 *
 * Remote workspaces are **not** a second spawn path. There is always exactly one spawned process,
 * the Mac-side login shell; remoteness only changes the string handed to its `-c`. Callers pick
 * `script(...)` or `rooted(...)` from `src/shared/remoteShell.ts` and this runner spawns what it is
 * given — it never wraps a command on its own.
 */

/** Per invocation, not per logical read (`LoginShellCLI.swift:47`). A caller firing two queries runs them concurrently rather than accepting 60s. */
export const CLI_TIMEOUT_MS = 30_000

/**
 * The only value `cwd` may take besides a real path. `gh`/`fizzy` resolve the repo from
 * `cwd`, so an *absent* one is a decision, not an omission — and `string | undefined` let a caller
 * reach that state by simply forwarding a value the type system already says may be missing, with no
 * cast and nothing for a text-based check to see. Typing `cwd` as `string | typeof
 * NO_WORKING_DIRECTORY` makes `string | undefined` a compile error instead: only a call that spells
 * this symbol can omit a directory. Maps to `undefined` at the `spawn` call, where that already means
 * "inherit the app's own".
 */
export const NO_WORKING_DIRECTORY = Symbol('no working directory')

/**
 * Slots in the app-wide limiter. Shared by everything: background
 * PR/CI detectors polling every worktree queue behind the same four slots as a pane's manual
 * refresh. Without it the first sidebar scan fans one spawn out per worktree at once, each paying
 * the login shell's ~0.2s of `.zshrc` sourcing.
 *
 * A constant until there is a settings file to read it from.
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
 * How long `SIGTERM` has to work before `SIGKILL` follows it.
 *
 * `-i` is the flag that makes `gh` resolve as a `.zshrc` alias, and it is also the flag that leaves
 * the shell resident: a compound command line (`…; echo done`) or a tool defined as a shell
 * *function* is not `exec`'d, so the shell survives the whole run — and an interactive zsh ignores
 * `SIGTERM`. Measured: `zsh -l -i -c 'sleep 30 && echo done'` is still alive six seconds after the
 * signal. That is the ordinary shape of a call here, not a corner case, which is why the escalation
 * is not optional.
 */
const TERM_GRACE_MS = 2_000

/**
 * A process result, and nothing more opinionated. `fizzy` reports handled failures inside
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
  /** Files this run's activity-log entry under this directory instead of `cwd` — same rule as `RunGitOptions.attributedTo`. A run with no `cwd` needs it, or the entry has no workspace to file under. */
  readonly attributedTo?: string
  /** Injected so no unit test ever spawns a real shell. */
  readonly spawn?: Spawn
  /** Queues behind this limiter instead of the app-wide one. For a long run that must not hold up every `gh` poll. */
  readonly limiter?: Semaphore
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

/**
 * `-i` sources `.zshrc`, and a terminal's shell integration there (iTerm2's `ESC ]1337;…BEL`) writes
 * escape sequences to stdout even into a pipe, with no newline after them. They would prefix the
 * first line of every answer, so a JSON parse or an exact-line match fails. Only the caller's copy is
 * stripped; the activity log keeps the raw bytes.
 *
 * In order: OSC, CSI, DCS (tmux passthrough doubles each ESC inside it), then any other two-byte
 * escape such as `ESC =`. OSC and DCS bodies stop at a newline, so an unterminated one can't eat
 * the lines after it. The DCS body is capped because an ESC ESC pair can open a new DCS at its
 * second ESC, and an uncapped body made that rescan quadratic; a longer DCS is not stripped whole
 * and leaves its body behind. An 8-bit C1 introducer decodes to U+FFFD and is not caught.
 */
const TERMINAL_ESCAPE =
  /\x1b\][^\x07\x1b\n]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1bP(?:[^\x1b\n]|\x1b\x1b){0,1024}\x1b\\|\x1b[ -/]*[0-~]/g

export function stripTerminalEscapes(text: string): string {
  return text.includes('\x1b') ? text.replace(TERMINAL_ESCAPE, '') : text
}

/** The app-wide limiter. Module-scoped so no caller can opt out of the cap by forgetting to pass one. */
const limiter = new Semaphore(MAX_CONCURRENT_CLI_RUNS)

/**
 * Runs `commandLine` through a login-interactive shell, behind the shared concurrency cap.
 *
 * `cwd` is positional rather than an option so that omitting it — passing `NO_WORKING_DIRECTORY` — is
 * a decision written at the call site instead of a field somebody forgot. For `gh` it decides
 * everything: `gh` discovers the repo from the git remote of that directory, so a call without one
 * asks about whatever repo the app happens to be sitting in. Pass the workspace path.
 *
 * It is always the **Mac-side** path even for a remote workspace — `orb` ignores the caller's
 * working directory entirely, which is why a remote line `cd`s on the far side instead. The one
 * caller that passes `NO_WORKING_DIRECTORY` is the bridge probe, which must survive a bridge path
 * that has stopped existing because the machine is down; see `remoteBridgeProbe`.
 *
 * This promise resolves; it does not reject. Every failure — a shell that can't be launched, one
 * that won't die, a throw out of the spawn itself — arrives as a `CliResult`.
 */
export function runCli(
  commandLine: string,
  cwd: string | typeof NO_WORKING_DIRECTORY,
  options: RunCliOptions = {},
): Promise<CliResult> {
  return (options.limiter ?? limiter).run(() => spawnLoginShell(commandLine, cwd, options))
}

function spawnLoginShell(
  commandLine: string,
  cwd: string | typeof NO_WORKING_DIRECTORY,
  options: RunCliOptions,
): Promise<CliResult> {
  const timeoutMs = options.timeoutMs ?? CLI_TIMEOUT_MS
  const spawnFn = options.spawn ?? nodeSpawn
  const startedAt = Date.now()
  const spawnCwd = cwd === NO_WORKING_DIRECTORY ? undefined : cwd
  const directory = options.attributedTo ?? spawnCwd ?? process.cwd()
  // Started beside the spawn and never awaited here, exactly as `runGit` does it: `activityKey` can
  // hang on a dead mount, and gating every CLI call on that stat would make one unmounted workspace
  // stall the others.
  const keyPromise = activityKey(directory)
  return new Promise((resolve) => {
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let timedOut = false
    let settled = false
    // Every timer this run arms, so settling cancels the lot: the timeout, the `SIGKILL`
    // escalation, the backstop, and the post-exit drain grace.
    const timers: Array<ReturnType<typeof setTimeout>> = []
    const after = (ms: number, run: () => void): void => {
      timers.push(setTimeout(run, ms))
    }

    const settle = (status: number | null, ranTimedOut: boolean, launchErrorMessage: string): void => {
      if (settled) return
      settled = true
      for (const timer of timers) clearTimeout(timer)
      const stdout = Buffer.concat(stdoutChunks)
      const stderr = Buffer.concat(stderrChunks)
      // `resolve` runs in a `finally` so a throw out of `recordCliRun` (or a rejection out of
      // `keyPromise`) still settles the caller instead of hanging it forever.
      const finish = (key: string): void => {
        try {
          recordCliRun({ commandLine, directory, startedAt, status, timedOut: ranTimedOut, stdout, stderr, launchErrorMessage }, key)
        } finally {
          resolve({ status, stdout: stripTerminalEscapes(stdout.toString('utf8')), stderr: stripTerminalEscapes(stderr.toString('utf8')), timedOut: ranTimedOut })
        }
      }
      void keyPromise.then(finish, () => finish(directory))
    }

    // The child inherits the app's environment whole. Nothing is injected and nothing stripped:
    // both tools authenticate from their own stores, so there is no credential to pass.
    // A `cwd` that no longer exists is an ordinary launch failure, reported through `error`.
    // `NO_WORKING_DIRECTORY` maps to `undefined` here, which `spawn` reads as "inherit the app's own".
    const spawnOptions = { cwd: spawnCwd, stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'] }
    let child: ReturnType<Spawn>
    try {
      child = spawnFn(loginShell(), ['-l', '-i', '-c', commandLine], spawnOptions)
    } catch (error) {
      // `spawn` can throw where it would normally emit `error` — an invalid option shape, EACCES on
      // some platforms. Every caller is written as an `await` followed by a `status === null`
      // branch, and a rejection would skip past it.
      settle(null, false, error instanceof Error ? error.message : String(error))
      return
    }

    // Both streams are read as they arrive. Draining one to completion before touching the other
    // deadlocks a command that floods both past the ~64KB pipe buffer — Foundation's runner needed
    // a queue per stream for this, and Node needs both handlers registered up front.
    child.stdout?.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
    child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk))

    after(timeoutMs, () => {
      timedOut = true
      child.kill('SIGTERM')
      // An interactive login shell can ignore `SIGTERM` outright (see `TERM_GRACE_MS`), so the
      // signal is escalated and then stopped waiting on. A run that never settles holds one of four
      // shared slots for the life of the process: four of those and every `gh`, `fizzy` and probe
      // call in the app blocks forever on a slot that is never coming back. So the backstop settles
      // on this runner's own clock, whatever the child does or fails to do — `SIGKILL` can't be
      // caught, but even it doesn't guarantee an `exit` event will reach us.
      after(TERM_GRACE_MS, () => child.kill('SIGKILL'))
      after(TERM_GRACE_MS + DRAIN_GRACE_MS, () => settle(null, true, ''))
    })

    // A kill that fails once the timer has already fired (`error`) is still a timeout, not a launch
    // failure — the live `timedOut` carries that, rather than the `false` a launch failure would need.
    // Node reports a real exit code only when the process ended on its own, never when a
    // signal took it down — so `code === null` is the one signal that the timeout's kill is what
    // ended this run; a code means the call finished regardless of what the timer did meanwhile.
    // Both `exit` and `close` read it, since either can be the one that arrives.
    const timedOutForCode = (code: number | null): boolean => timedOut && code === null
    child.on('error', (error) => settle(null, timedOut, error.message))
    child.on('exit', (code) => {
      // Disarm the timeout here, not only in `settle`: a run that exits cleanly inside the last
      // `DRAIN_GRACE_MS` of its window would otherwise have `timedOut` flipped under it while the
      // pipes drained, and the activity log — which reads `timedOut` before `status` — would file a
      // successful call as a red timeout.
      for (const timer of timers) clearTimeout(timer)
      after(DRAIN_GRACE_MS, () => settle(code, timedOutForCode(code), ''))
    })
    child.on('close', (code) => settle(code, timedOutForCode(code), ''))
  })
}
