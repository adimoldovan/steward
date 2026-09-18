/**
 * Shared plumbing for the `gh` and `fizzy` readers, ported from `LoginShellCLI`'s two-stage JSON parse
 * and each reader's `read`/`fetch` error branching (survey §7, §9.2): the lenient JSON parse, the
 * per-element list decode, `firstNonEmptyLine`, and `ghCallFailureMessage`. Only the issues and pull
 * requests readers use that last one; Fizzy reports failure inside its envelope, and the viewer, PR
 * discovery and CI poll readers collapse every failure to one value.
 *
 * Structurally typed against `CliResult` (`src/main/cli.ts`) rather than importing it — nothing in
 * `src/shared/` may import from `src/main/` or `node:*`.
 */

export interface GhCliOutcome {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
  readonly timedOut: boolean
}

export type GithubReadResult<T> = { readonly status: 'ok'; readonly value: T } | { readonly status: 'unavailable'; readonly message: string }

const LAUNCH_FAILED_MESSAGE = "Couldn't run gh. Is the GitHub CLI installed?"

function timeoutMessage(timeoutMs: number): string {
  return `gh didn't respond within ${Math.round(timeoutMs / 1000)} seconds.`
}

/** The first line that isn't all whitespace, trimmed — `null` when stderr is blank or whitespace-only. */
export function firstNonEmptyLine(text: string): string | null {
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed !== '') return trimmed
  }
  return null
}

/**
 * `null` once the call exited 0 and `stdout` is ready to parse; otherwise the exact message survey
 * §7 pins for that failure. Branch order — timeout, launch failure, non-zero exit — relies on one
 * guarantee of `runCli`'s: `timedOut` is true only when the run never produced a real exit code
 * (`status` stays `null`), so a real `status` always means `timedOut` is false and the three branches
 * never overlap. That guarantee is `cli.ts`'s to keep, not this function's — two places it once broke
 * are a post-timeout kill that itself failed settling as a plain launch failure, and a call that
 * exited cleanly right after the timer fired settling as a timeout.
 */
export function ghCallFailureMessage(result: GhCliOutcome, timeoutMs: number, silentStderrMessage: string): string | null {
  if (result.timedOut) return timeoutMessage(timeoutMs)
  if (result.status === null) return LAUNCH_FAILED_MESSAGE
  if (result.status !== 0) return firstNonEmptyLine(result.stderr) ?? silentStderrMessage
  return null
}

function sliceBetween(text: string, open: string, close: string): string | null {
  const start = text.indexOf(open)
  const end = text.lastIndexOf(close)
  return start === -1 || end === -1 || end < start ? null : text.slice(start, end + 1)
}

function tryParseArray(text: string): unknown[] | null {
  try {
    const parsed: unknown = JSON.parse(text)
    return Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** Raw stdout first, then a `[`…`]` slice fallback for rc-chatter-polluted stdout (survey §9.2). */
export function parseJsonArrayLenient(stdout: string): unknown[] | null {
  return tryParseArray(stdout) ?? tryParseArray(sliceBetween(stdout, '[', ']') ?? '')
}

function tryParseObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** Raw stdout first, then a `{`…`}` slice fallback — the object counterpart used by the object-shaped readers (survey §4/§9.2). */
export function parseJsonObjectLenient(stdout: string): Record<string, unknown> | null {
  return tryParseObject(stdout) ?? tryParseObject(sliceBetween(stdout, '{', '}') ?? '')
}

export interface DecodedList<T> {
  readonly values: readonly T[]
  /** The array's own length before decoding — callers compare it against `values.length` to tell a genuinely empty `[]` apart from an array where every element failed (P7-R9, P7-R34). */
  readonly total: number
}

/** Constraint 8: a per-element decode failure drops that element and keeps the rest — never the whole list. */
export function decodeListLenient<T>(raw: unknown[], decodeElement: (item: unknown) => T | null): DecodedList<T> {
  const values: T[] = []
  for (const item of raw) {
    const decoded = decodeElement(item)
    if (decoded !== null) values.push(decoded)
  }
  return { values, total: raw.length }
}
