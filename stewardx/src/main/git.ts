import { spawn } from 'node:child_process'

/** The standard macOS shim that dispatches to the active developer-dir git (`GitProcess.swift:7`). Never a PATH lookup. */
const GIT = '/usr/bin/git'

/** Generous default for a status/log/show read; Task 8 supplies its own for the network commands. */
export const DEFAULT_TIMEOUT_MS = 30_000

export interface RunGitOptions {
  /** Sends `SIGTERM` and reports `timedOut: true` once this many ms pass with no exit. */
  readonly timeoutMs?: number
  /** Layered onto `process.env`, never a replacement — PATH and the rest of the app's own env survive. */
  readonly env?: NodeJS.ProcessEnv
}

/**
 * `status`/`timedOut` disambiguate the two ways a process never reports an exit code: a launch
 * failure (`status: null, timedOut: false`) and a kill on timeout (`status: null, timedOut: true`,
 * since `SIGTERM` gives the child no chance to exit on its own). Steward never had to tell these
 * apart because it never set a timeout.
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
 * own their own flags (a `--` guard included): this takes the argv it's given and adds nothing to it.
 */
export function runGit(args: readonly string[], cwd: string, options: RunGitOptions = {}): Promise<GitResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  return new Promise((resolve) => {
    const child = spawn(GIT, [...args], {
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

    child.on('error', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ status: null, stdout: Buffer.concat(stdoutChunks), stderr: Buffer.concat(stderrChunks), timedOut: false })
    })

    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ status: code, stdout: Buffer.concat(stdoutChunks), stderr: Buffer.concat(stderrChunks), timedOut })
    })
  })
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
 * Steward's `GitActionError.outcome` (`GitActionError.swift:19-26`), verbatim for the two cases it
 * defines, plus the one Steward never needed: a timeout is reported before a launch failure is even
 * considered, since a killed process also carries `status: null`. `null` means success. Git's own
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
 * Serializes every git write across the whole app onto one FIFO queue (survey §5 "Serialization of
 * writes", `ChangedFilesView.swift:60-63`): two writes at once contend for `.git/index.lock` and the
 * loser fails. One queue, not one per workspace — two workspaces can be two worktrees of one
 * repository, sharing a single `.git`. `gitQueue` below is the one app-wide instance every write
 * channel (stage/unstage/discard now, Task 8's fetch/pull/push later) enqueues onto.
 */
export class GitQueue {
  private tail: Promise<void> = Promise.resolve()

  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task, task)
    this.tail = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }
}

export const gitQueue = new GitQueue()
