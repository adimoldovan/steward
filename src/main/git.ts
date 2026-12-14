import { spawn } from 'node:child_process'
import { activityKey, recordGitRun } from './activityLog.ts'
import { SerialQueue } from './serialQueue.ts'

/** The standard macOS shim that dispatches to the active developer-dir git (`GitProcess.swift:7`). Never a PATH lookup. */
export const GIT = '/usr/bin/git'

/**
 * Put before every git run. `core.fsmonitor` names a program that git runs on each index refresh,
 * which is most reads; an agent account that can write `.git/config` would have it run as this
 * account. It only makes git faster, so nothing is lost. Hooks are another such path: see
 * `addWorktree` and README, *Tasks*.
 */
export const FSMONITOR_OFF = ['-c', 'core.fsmonitor=false'] as const

/** Generous default for a status/log/show read; the network commands supply their own. */
export const DEFAULT_TIMEOUT_MS = 30_000

export interface RunGitOptions {
  /** Sends `SIGTERM` and reports `timedOut: true` once this many ms pass with no exit. */
  readonly timeoutMs?: number
  /** Layered onto `process.env`, never a replacement — PATH and the rest of the app's own env survive. */
  readonly env?: NodeJS.ProcessEnv
  /**
   * Files this run's activity-log entry under this directory instead of `cwd`.
   * `gitWrite.ts`/`gitDiff.ts`/`gitNetwork.ts` run in the *repository* root, which for a workspace
   * nested inside a larger repo sits above the workspace root the Activity pane is keyed by —
   * without this they'd file under a directory the pane never asks for. A reader running below
   * the workspace root passes a required `attributedTo`.
   */
  readonly attributedTo?: string
  /**
   * Runs git as this account through `sudo -n -H -u '#<uid>'`, never prompting. Sandvault's sudoers
   * grant lets the host account run `/usr/bin/env` as the sandbox account, so the argv goes through
   * it. `-H` matters: without it git, as that account, dies reading the caller's unreadable
   * `~/.config/git/config`. A refused sudo exits non-zero with stderr starting `sudo:`, or fails to launch at all.
   */
  readonly runAsUid?: number
}

/** The sudo program, never a PATH lookup. */
export const SUDO = '/usr/bin/sudo'

/**
 * `status`/`timedOut` disambiguate the two ways a process never reports an exit code: a launch
 * failure (`status: null, timedOut: false`) and a kill on timeout (`status: null, timedOut: true`,
 * since `SIGTERM` gives the child no chance to exit on its own).
 *
 * `stdout`/`stderr` are raw bytes, not decoded text: the status porcelain parser needs bytes to flag
 * a path that isn't valid UTF-8, and a blob read may be binary.
 */
export interface GitResult {
  readonly status: number | null
  readonly stdout: Buffer
  readonly stderr: Buffer
  readonly timedOut: boolean
}

/**
 * Runs git as a plain argv array — `shell: false`, never `exec`, never a template string — so a path
 * beginning with `-` or carrying a shell metacharacter is a literal argument, never re-parsed. Callers
 * own their own flags (a `--` guard included): this adds only `FSMONITOR_OFF` in front of them.
 */
export function runGit(args: readonly string[], cwd: string, options: RunGitOptions = {}): Promise<GitResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const startedAt = Date.now()
  const directory = options.attributedTo ?? cwd
  // Started beside the spawn, never awaited here: `activityKey` can hang on a dead mount, and
  // waiting for it before spawning would gate every git command on that same stat. The handlers
  // below await it instead, so by the time `await runGit(...)` returns the entry is queued for
  // the log file (`flushActivityLog` waits for the write itself).
  const keyPromise = activityKey(directory)
  return new Promise((resolve) => {
    const [command, argv] =
      options.runAsUid === undefined
        ? [GIT, [...FSMONITOR_OFF, ...args]]
        : [SUDO, ['-n', '-H', '-u', `#${options.runAsUid}`, '/usr/bin/env', GIT, ...FSMONITOR_OFF, ...args]]
    const child = spawn(command, argv, {
      cwd,
      env: { ...process.env, ...options.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let timedOut = false
    let settled = false

    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
    }, timeoutMs)

    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk))

    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const stdout = Buffer.concat(stdoutChunks)
      const stderr = Buffer.concat(stderrChunks)
      // `resolve` runs in a `finally` so a throw out of `recordGitRun` (or a rejection out of
      // `keyPromise`) still settles the caller instead of hanging it forever.
      const finish = (key: string): void => {
        try {
          recordGitRun({ args, directory, startedAt, status: null, timedOut: false, stdout, stderr, launchErrorMessage: error.message }, key)
        } finally {
          resolve({ status: null, stdout, stderr, timedOut: false })
        }
      }
      void keyPromise.then(finish, () => finish(directory))
    })

    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const stdout = Buffer.concat(stdoutChunks)
      const stderr = Buffer.concat(stderrChunks)
      const finish = (key: string): void => {
        try {
          recordGitRun({ args, directory, startedAt, status: code, timedOut, stdout, stderr, launchErrorMessage: '' }, key)
        } finally {
          resolve({ status: code, stdout, stderr, timedOut })
        }
      }
      void keyPromise.then(finish, () => finish(directory))
    })
  })
}

/**
 * `{ attributedTo: workspaceRoot }` when it differs from `repo`, else `undefined` — a caller whose
 * workspace root coincides with the repository root (the ordinary case) then carries no redundant
 * option (spreading `undefined` into an object literal is a no-op), so the argv-level tests
 * pinning `runGit`'s exact call shape (`gitNetworkArgv.test.ts`) see no difference from before
 * attribution existed.
 */
export function attributedToOptions(repo: string, workspaceRoot: string): Pick<RunGitOptions, 'attributedTo'> | undefined {
  return workspaceRoot === repo ? undefined : { attributedTo: workspaceRoot }
}

/**
 * The trimmed `rev-parse --show-toplevel` output, or `null` for any non-zero exit or launch
 * failure — the one signal that means "not a git repository" (`GitStatusReader.swift:96-100`'s
 * comment: "Non-zero (typically 128) means 'not a git repository'").
 */
export async function repositoryRoot(cwd: string): Promise<string | null> {
  const result = await runGit(['rev-parse', '--show-toplevel'], cwd)
  if (result.status !== 0) return null
  return result.stdout.toString('utf8').trim()
}

/**
 * A timeout is reported before a launch failure is even considered, since a killed process also
 * carries `status: null`. `null` means success. Git's own
 * output (stdout and stderr, since a write command's diagnosis can land on either) is what makes a
 * failure legible — never replaced by a message of this function's own invention, except when there
 * was no git process to ask.
 */
export function gitFailureMessage(result: GitResult, context: string): string | null {
  if (result.timedOut) return `${context}: timed out.`
  if (result.status === null) return `${context}: could not launch git.`
  if (result.status === 0) return null
  const output = Buffer.concat([result.stdout, result.stderr]).toString('utf8').trim()
  return `${context}:\n${output.length > 0 ? output : `git exited with status ${result.status}.`}`
}

/**
 * Serializes every git write across the whole app onto one FIFO queue
 * (`ChangedFilesView.swift:60-63`): two writes at once contend for `.git/index.lock` and the
 * loser fails. One queue, not one per workspace — two workspaces can be two worktrees of one
 * repository, sharing a single `.git`. `gitQueue` below is the one app-wide instance every write
 * channel — stage/unstage/discard, fetch/pull/push — enqueues onto.
 */
export const gitQueue = new SerialQueue()
