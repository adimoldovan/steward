import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { singleQuoted } from '../shared/shellQuoting.ts'
import { isFailure } from '../shared/activityLog.ts'
import type { ActivityEntry, ActivityOutcome } from '../shared/activityLog.ts'

/**
 * The in-memory record of every git command `runGit` ran on a workspace's behalf (port of
 * `ActivityLog.swift`, f-242). Nothing is persisted — the log starts empty each launch, and there
 * is no file path, no format, no rotation.
 *
 * Caps, verbatim from the Swift original:
 */
/** Ring size per directory; oldest entries fall off the back. */
export const MAX_ENTRIES_PER_DIRECTORY = 200
/** Cap on the captured output kept per entry — a `git diff` read can run to megabytes. */
export const MAX_OUTPUT_BYTES = 4096
/** How far past `MAX_OUTPUT_BYTES` redaction still looks, so a URL straddling the cut is matched whole. */
export const REDACTION_SLACK = 2048
/** Total directory rings kept; the least-recently-recorded ring is evicted whole past this. */
export const MAX_DIRECTORIES = 32

/**
 * Path key for a directory, resolved so the *same* directory reached two ways lands in one ring
 * (`ActivityLog.swift:153-172`) — e.g. a workspace root reached through a symlink against the
 * physical path `git rev-parse --show-toplevel` reports. Falls back to the raw path when the
 * directory can't be statted (gone since the launch being recorded, or a throwaway test path).
 *
 * Async, over `realpath` rather than `realpathSync` (P6-R54): this runs on every git command and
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

/** One directory's ring, plus the store's LRU order and eviction. */
export class ActivityLog {
  private readonly entriesByDirectory = new Map<string, ActivityEntry[]>()
  /** Directory keys in least-recently-recorded order, so the cap evicts the quietest ring. */
  private readonly directoryOrder: string[] = []

  /** The launches recorded for `key`, newest first. */
  entries(key: string): readonly ActivityEntry[] {
    const ring = this.entriesByDirectory.get(key)
    return ring === undefined ? [] : [...ring].reverse()
  }

  /** Directory keys currently holding a ring, least-recently-recorded first — for the cap tests. */
  recordedDirectories(): readonly string[] {
    return [...this.directoryOrder]
  }

  /** Only for tests — the app never clears the log. */
  removeAll(): void {
    this.entriesByDirectory.clear()
    this.directoryOrder.length = 0
  }

  record(entry: ActivityEntry, key: string): void {
    const ring = this.entriesByDirectory.get(key) ?? []

    // Coalesce a repeated clean command (P6-R55) — a watcher-driven `git status` re-running every
    // 150-200ms would otherwise flood the ring with identical rows and evict what the reader opened
    // the pane to see. A failure never coalesces in either direction, so a transient red stays its
    // own row instead of being swallowed by the green runs around it.
    let toInsert = entry
    if (!isFailure(entry.outcome)) {
      const previousIndex = ring.findIndex((candidate) => candidate.command === entry.command && !isFailure(candidate.outcome))
      if (previousIndex !== -1) {
        const previous = ring[previousIndex]!
        ring.splice(previousIndex, 1)
        // Arrival order is not start order (see the insert-by-start-time comment below), so the
        // merge takes whichever of the two actually started later, not whichever just arrived —
        // otherwise a slow, earlier run landing second could drag the row's timestamp backwards
        // and discard the newer run's own duration and output.
        const newer = entry.startedAt >= previous.startedAt ? entry : previous
        // The previous row's `id` survives the merge — it's the pane's per-row disclosure key, and
        // handing out a fresh one every repeat would collapse an expanded row on the next tick.
        toInsert = { ...newer, id: previous.id, repeats: previous.repeats + 1 }
      }
    }

    // Insert by start time, not arrival: a slow command can finish after one that started later,
    // so appending would let a stale entry outlive newer ones at the trim. Scanning from the back
    // finds the ordinary append case (nearly every insert) on its first step.
    let position = 0
    for (let i = ring.length - 1; i >= 0; i--) {
      if (ring[i]!.startedAt <= toInsert.startedAt) {
        position = i + 1
        break
      }
    }
    ring.splice(position, 0, toInsert)
    if (ring.length > MAX_ENTRIES_PER_DIRECTORY) ring.splice(0, ring.length - MAX_ENTRIES_PER_DIRECTORY)
    this.entriesByDirectory.set(key, ring)

    const existing = this.directoryOrder.indexOf(key)
    if (existing !== -1) this.directoryOrder.splice(existing, 1)
    this.directoryOrder.push(key)
    while (this.directoryOrder.length > MAX_DIRECTORIES) {
      const evicted = this.directoryOrder.shift() as string
      this.entriesByDirectory.delete(evicted)
    }
  }
}

/** The one instance every `runGit` launch and every pane read goes through. */
export const activityLog = new ActivityLog()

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

function toOutcome(status: number | null, timedOut: boolean): ActivityOutcome {
  if (timedOut) return { type: 'timedOut' }
  if (status === null) return { type: 'launchFailed' }
  return { type: 'exited', code: status }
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
function capturedOutput(outcome: ActivityOutcome, stdout: Buffer, stderr: Buffer, launchErrorMessage: string): string {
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
 * The recording chokepoint for `runGit` (P5-R60) — the one place any git launch becomes an
 * `ActivityEntry`; no caller records for itself and there is no second runner.
 *
 * `key` arrives already resolved (P6-R54) — the caller starts `activityKey` concurrently with the
 * spawn rather than this function calling it synchronously on the way in.
 *
 * No cancellation skip here (P5-R61): Steward skips a cancelled run so a superseded `git status`
 * doesn't file as a red failure. StewardX has no cancellation or superseding anywhere — `git.ts`
 * and `gitStatus.ts` carry no such mechanism — so the condition that skip guards against can't
 * arise. Add the skip here, gated on whatever supersedes a run, the day one is ported.
 */
export function recordGitRun(record: GitRunRecord, key: string): void {
  recordRun(commandText(record.args), record, key)
}

/**
 * The same chokepoint for `runCli` (P7-R1/P7-R4). `runGit` and `runCli` are siblings, so the log
 * gains a second entry point rather than a generalized runner: what differs is only how the
 * displayed command reads, since `runCli` is handed a whole command line where `runGit` is handed
 * argv and has to spell `git` in front of it.
 *
 * The line is recorded **in full** (P7-R5, verified rather than assumed): neither `gh` nor `fizzy`
 * ever receives a credential in its argv or environment — both authenticate from their own stores —
 * so there is nothing here for `redact` to catch that a repository URL wouldn't also carry.
 */
export function recordCliRun(record: CliRunRecord, key: string): void {
  recordRun(record.commandLine, record, key)
}

function recordRun(command: string, record: RunRecord, key: string): void {
  const outcome = toOutcome(record.status, record.timedOut)
  const entry: ActivityEntry = {
    id: randomUUID(),
    startedAt: record.startedAt,
    durationMs: Date.now() - record.startedAt,
    command: redact(command),
    outcome,
    output: capturedOutput(outcome, record.stdout, record.stderr, record.launchErrorMessage),
    repeats: 1,
  }
  activityLog.record(entry, key)
}
