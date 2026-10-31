import { createHash, randomUUID } from 'node:crypto'
import { appendFile, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { configDir } from './paths.ts'
import { singleQuoted } from '../shared/shellQuoting.ts'

/**
 * Every git and CLI command Steward ran on a workspace's behalf, appended to one plain-text file
 * per directory under `<configDir>/activity/`. The Activity pane shows that file, and the file
 * outlives the app, so a failure can still be read after a relaunch.
 */

/** Cap on the captured output kept per entry — a `git diff` read can run to megabytes. */
export const MAX_OUTPUT_BYTES = 4096
/** How far past `MAX_OUTPUT_BYTES` redaction still looks, so a URL straddling the cut is matched whole. */
export const REDACTION_SLACK = 2048
/** A log past this size is cut back to its newest half. */
export const MAX_LOG_BYTES = 2 * 1024 * 1024
/** Marks the start of each entry. */
const ENTRY_MARK = '── '
/** An entry's whole header start, which output is unlikely to reproduce, so a trim cuts only there. */
const ENTRY_START = /\n── \d{4}-\d\d-\d\d \d\d:\d\d:\d\d · /

/**
 * Path key for a directory, resolved so the *same* directory reached two ways lands in one file
 * (`ActivityLog.swift:153-172`) — e.g. a workspace root reached through a symlink against the
 * physical path `git rev-parse --show-toplevel` reports. Falls back to the raw path when the
 * directory can't be statted (gone since the launch being recorded, or a throwaway test path).
 *
 * Async, over `realpath` rather than `realpathSync`: this runs on every git command and
 * every Activity pane read, against a workspace path that can sit on a dead mount and hang or stat
 * slowly (`configStore.ts`'s "must not gate the sidebar") — a sync call would freeze the main
 * thread for however long that takes. Only a successful resolution is cached; a raw-path fallback
 * is retried on the next call, so a directory that becomes resolvable later isn't pinned to the
 * wrong key for the life of the process.
 */
const resolvedKeys = new Map<string, string>()

export async function activityKey(directory: string): Promise<string> {
  const cached = resolvedKeys.get(directory)
  if (cached !== undefined) return cached
  try {
    const resolved = await realpath(directory)
    resolvedKeys.set(directory, resolved)
    return resolved
  } catch {
    return directory
  }
}

let directoryOverride: string | null = null

/** Only for tests: writes every log into `directory`, or back under the config directory with `null`. */
export function setActivityLogDirectory(directory: string | null): void {
  directoryOverride = directory
}

function activityDirectory(): string {
  return directoryOverride ?? join(configDir(), 'activity')
}

/** `<configDir>/activity/<folder name>-<hash of the key>.log`: readable in Finder, unique per key. */
export function activityLogPath(key: string): string {
  const name = basename(key).replace(/[^A-Za-z0-9._-]/g, '_') || 'root'
  const hash = createHash('sha1').update(key).digest('hex').slice(0, 8)
  return join(activityDirectory(), `${name}-${hash}.log`)
}

/**
 * Strips the whole userinfo of any `scheme://…@host` to `***@` (`ActivityLog.swift:201-224`), so
 * `https://user:ghp_xxx@github.com/o/r.git` reads as `https://***@github.com/o/r.git`. The
 * boundary group (matched and re-emitted, not just asserted) is what stops a scheme attempt
 * restarting at every offset inside a run of scheme-class characters — each attempt anchors to
 * where the previous one ended, keeping this linear instead of quadratic on a long run with no
 * `/` or whitespace in it.
 */
export function redact(text: string): string {
  if (!text.includes('://')) return text
  return text.replace(
    /(^|[^a-zA-Z0-9+.-])([a-zA-Z0-9+.-]*:\/\/)[^/\s]*@/g,
    (_match, boundary: string, scheme: string) => `${boundary}${scheme}***@`,
  )
}

type Outcome = { readonly type: 'exited'; readonly code: number } | { readonly type: 'launchFailed' } | { readonly type: 'timedOut' }

function toOutcome(status: number | null, timedOut: boolean): Outcome {
  if (timedOut) return { type: 'timedOut' }
  if (status === null) return { type: 'launchFailed' }
  return { type: 'exited', code: status }
}

function outcomeLabel(outcome: Outcome): string {
  switch (outcome.type) {
    case 'exited':
      return outcome.code === 0 ? 'ok' : `exit ${outcome.code}`
    case 'launchFailed':
      return 'launch failed'
    case 'timedOut':
      return 'timed out'
  }
}

/**
 * Redacted, truncated capture of what a launch produced (`ActivityLog.swift:225-240`).
 *
 * Redaction runs over `data.subarray(0, MAX_OUTPUT_BYTES + REDACTION_SLACK)` — before truncation,
 * not after: cutting first can land the byte boundary inside a credential and take the `@` with
 * it, leaving the secret on screen. Only `MAX_OUTPUT_BYTES` is ever shown, so the rest of that
 * window is scanned purely to catch a credential straddling the display cut; past the window
 * entirely isn't scanned at all, since nothing there could ever be displayed.
 */
function capturedOutput(outcome: Outcome, stdout: Buffer, stderr: Buffer, launchErrorMessage: string): string {
  if (outcome.type === 'timedOut') return ''
  if (outcome.type === 'launchFailed') return redact(launchErrorMessage)

  let data = stdout
  if (stderr.length > 0) {
    if (data.length > 0 && data[data.length - 1] !== 0x0a) data = Buffer.concat([data, Buffer.from('\n')])
    data = Buffer.concat([data, stderr])
  }
  const window = redact(data.subarray(0, MAX_OUTPUT_BYTES + REDACTION_SLACK).toString('utf8'))
  if (data.length <= MAX_OUTPUT_BYTES) return window

  // Redaction only ever shortens text, so `window` can end up shorter than what was scanned. Give
  // back exactly the slack that shrinkage cost, so the displayed text never reaches past what was
  // actually scanned whole — a URL straddling the display cut is still shown fully redacted.
  const windowBytes = Buffer.byteLength(window, 'utf8')
  const hasUnscannedBytes = data.length > MAX_OUTPUT_BYTES + REDACTION_SLACK
  const cut = hasUnscannedBytes ? Math.min(MAX_OUTPUT_BYTES, Math.max(0, windowBytes - REDACTION_SLACK)) : MAX_OUTPUT_BYTES
  const truncated = Buffer.from(window, 'utf8').subarray(0, cut).toString('utf8')
  return `${truncated}\n… truncated (${data.length} bytes)`
}

/** `git <args>`, with a whitespace- (or empty-) carrying argument single-quoted, so `git diff -- 'my file.txt'` can't read as two paths. */
function commandText(args: readonly string[]): string {
  const words = args.map((arg) => (arg.length === 0 || /\s/.test(arg) ? singleQuoted(arg) : arg))
  return ['git', ...words].join(' ')
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : `${value}`
}

/** Local `YYYY-MM-DD HH:MM:SS`. */
function timestamp(at: number): string {
  const d = new Date(at)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

/** Sub-second runs read better in milliseconds than as "0.0s". */
function durationLabel(durationMs: number): string {
  return durationMs < 1000 ? `${Math.round(durationMs)}ms` : `${(durationMs / 1000).toFixed(1)}s`
}

/** What every runner reports about one launch, whatever it launched. */
interface RunRecord {
  /** The runner's `cwd`, or its `attributedTo` override for a reader running below the workspace root. */
  readonly directory: string
  readonly startedAt: number
  readonly status: number | null
  readonly timedOut: boolean
  readonly stdout: Buffer
  readonly stderr: Buffer
  /** The spawn error's message, for a launch that never started. Empty for every other outcome. */
  readonly launchErrorMessage: string
}

export interface GitRunRecord extends RunRecord {
  readonly args: readonly string[]
}

export interface CliRunRecord extends RunRecord {
  /** The whole line handed to the login shell's `-c`, remote prefix and all — already a command line, so there is no prefix to add. */
  readonly commandLine: string
}

/**
 * The recording chokepoint for `runGit` — the one place any git launch reaches the log; no caller
 * records for itself and there is no second runner.
 *
 * `key` arrives already resolved — the caller starts `activityKey` concurrently with the
 * spawn rather than this function calling it synchronously on the way in.
 */
export function recordGitRun(record: GitRunRecord, key: string): void {
  recordRun(commandText(record.args), record, key)
}

/**
 * The same chokepoint for `runCli`, which is handed a whole command line where `runGit` is handed
 * argv and has to spell `git` in front of it.
 *
 * The line is recorded **in full** (verified rather than assumed): neither `gh` nor `fizzy`
 * ever receives a credential in its argv or environment — both authenticate from their own stores —
 * so there is nothing here for `redact` to catch that a repository URL wouldn't also carry.
 */
export function recordCliRun(record: CliRunRecord, key: string): void {
  recordRun(record.commandLine, record, key)
}

/**
 * Per key, the output of the last clean run of each command written. A watcher-driven
 * `git status` re-runs every few hundred milliseconds, and writing each identical run would push
 * what the reader came for out past the trim. A failure is always written and forgets the clean
 * output, so the recovery after it is written too.
 */
const lastClean = new Map<string, Map<string, string>>()
// ponytail: forgets everything past this many commands per key; an LRU if repeats ever flood back in.
const MAX_REMEMBERED_COMMANDS = 500
/** Keys remembered at once; the least recently recorded is forgotten past this. */
const MAX_REMEMBERED_KEYS = 32

function recordRun(command: string, record: RunRecord, key: string): void {
  const outcome = toOutcome(record.status, record.timedOut)
  const shown = redact(command)
  const output = capturedOutput(outcome, record.stdout, record.stderr, record.launchErrorMessage)
  const clean = outcome.type === 'exited' && outcome.code === 0

  const remembered = lastClean.get(key) ?? new Map<string, string>()
  lastClean.delete(key)
  lastClean.set(key, remembered)
  if (lastClean.size > MAX_REMEMBERED_KEYS) lastClean.delete(lastClean.keys().next().value!)
  if (clean) {
    if (remembered.get(shown) === output) return
    if (remembered.size >= MAX_REMEMBERED_COMMANDS) remembered.clear()
    remembered.set(shown, output)
  } else {
    remembered.delete(shown)
  }

  const header = `${ENTRY_MARK}${timestamp(record.startedAt)} · ${outcomeLabel(outcome)} · ${durationLabel(Date.now() - record.startedAt)}`
  const body = output.length > 0 ? output : outcome.type === 'launchFailed' ? '(no error message)' : '(no output)'
  const text = `${header}\n$ ${shown}\n${body.endsWith('\n') ? body : `${body}\n`}\n`
  const path = activityLogPath(key)
  enqueue(path, () =>
    appendEntry(path, text).catch((error: unknown) => {
      // Not written after all, so the next identical run must not be skipped.
      if (clean && remembered.get(shown) === output) remembered.delete(shown)
      throw error
    }),
  )
}

/**
 * The log holds command output — file contents from `git show`, issue text from `gh` — so it is
 * readable by its owner only, like the Linear key's file.
 */
async function appendEntry(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await appendFile(path, text, { mode: 0o600 })
  // The entry is written; a failed trim only leaves the file long, and must not undo the dedupe.
  await trimLog(path).catch(() => undefined)
}

async function trimLog(path: string): Promise<void> {
  if ((await stat(path)).size <= MAX_LOG_BYTES) return
  // Measured in bytes, not characters: a log of mostly multi-byte text would otherwise trim on
  // nearly every append. A cut landing inside a character only garbles text before the first
  // header, which is dropped anyway.
  const content = await readFile(path)
  const tail = content.subarray(content.length - MAX_LOG_BYTES / 2).toString('utf8')
  const match = ENTRY_START.exec(tail)
  // Unique per write, so a second Steward running at once can't rename this one's half-written
  // file. An entry that other process appends between this read and the rename is still lost.
  const tempPath = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(tempPath, match === null ? '' : tail.slice(match.index + 1), { mode: 0o600 })
    await rename(tempPath, path)
  } catch (error) {
    await rm(tempPath, { force: true })
    throw error
  }
}

/** One write chain per file, so two appends and a trim never interleave. */
const chains = new Map<string, Promise<void>>()

function enqueue(path: string, write: () => Promise<void>): void {
  // A failed write is dropped: the log must never break the git or CLI call that fed it.
  const next = (chains.get(path) ?? Promise.resolve()).then(write).catch(() => undefined)
  chains.set(path, next)
  void next.then(() => {
    if (chains.get(path) === next) chains.delete(path)
  })
}

/** Resolves once every write queued so far has landed. */
export async function flushActivityLog(): Promise<void> {
  await Promise.all([...chains.values()])
}

/** The whole log for `key`, oldest entry first; empty when nothing has run there yet. */
export async function readActivityLog(key: string): Promise<string> {
  await chains.get(activityLogPath(key))
  try {
    return await readFile(activityLogPath(key), 'utf8')
  } catch {
    return ''
  }
}

/**
 * Deletes the log of `directory`, through the file's write chain so an append already queued for it
 * cannot bring it back. A run still in flight can, with one entry; the launch prune takes that file. The directory must still exist, or its key cannot resolve to the one its
 * entries were written under.
 */
export async function deleteActivityLog(directory: string): Promise<void> {
  const key = await activityKey(directory)
  lastClean.delete(key)
  const path = activityLogPath(key)
  enqueue(path, () => rm(path, { force: true }))
  await chains.get(path)
}

/** A log unwritten for this long belongs to a folder no longer in use. */
export const MAX_LOG_AGE_MS = 30 * 24 * 60 * 60 * 1000

/** Deletes every log, and every temp file a failed trim left, last changed more than `MAX_LOG_AGE_MS` ago. */
export async function pruneActivityLogs(now = Date.now()): Promise<void> {
  const directory = activityDirectory()
  let names: string[]
  try {
    names = await readdir(directory)
  } catch {
    return
  }
  await Promise.all(
    names
      .filter((name) => name.endsWith('.log') || name.endsWith('.tmp'))
      .map(async (name) => {
        const path = join(directory, name)
        const prune = async (): Promise<void> => {
          try {
            if (now - (await stat(path)).mtimeMs > MAX_LOG_AGE_MS) await rm(path, { force: true })
          } catch {
            // Gone already, or unreadable: nothing to prune.
          }
        }
        // A log is checked inside its write chain, so an entry appended at launch is not deleted with it.
        if (!name.endsWith('.log')) return prune()
        enqueue(path, prune)
        await chains.get(path)
      }),
  )
}

/** Only for tests: forgets which clean runs were written. */
export function resetActivityMemory(): void {
  lastClean.clear()
}
