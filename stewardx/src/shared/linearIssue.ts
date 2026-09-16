/**
 * Port of `LinearIssue` and `LinearIssueParser` (survey §8). Unlike Fizzy's card array
 * (`src/shared/fizzyCard.ts`), leniency runs the other way (§12 trap 3): Linear has exactly one
 * issue, and any bad required field sinks the whole response to malformed — never a half-built
 * issue, never "not found". Parsed with plain `JSON.parse`, not `parseJsonObjectLenient` — an HTTP
 * body has no shell noise in front of it to strip.
 */

export interface LinearIssue {
  readonly identifier: string
  readonly number: number
  readonly title: string
  readonly url: string
  readonly branchName: string | null
  readonly stateType: string | null
}

const CLOSED_STATE_TYPES = ['completed', 'canceled']

/**
 * `stateType == null` is open (the safe default, also covering an unrecognized future category).
 * Compared case-insensitively against exactly two closed categories; every other value is open.
 */
export function isOpen(issue: Pick<LinearIssue, 'stateType'>): boolean {
  if (issue.stateType === null) return true
  const lowered = issue.stateType.toLowerCase()
  return !CLOSED_STATE_TYPES.includes(lowered)
}

export type LinearIssueOutcome =
  | { readonly kind: 'issue'; readonly issue: LinearIssue }
  | { readonly kind: 'notFound' }
  | { readonly kind: 'apiError'; readonly message: string }

export const LINEAR_GENERIC_API_ERROR_MESSAGE = 'Linear returned an error.'

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** `state` absent/null → `null`; `state.type` absent/null → `null`; wrong types anywhere → malformed. */
function decodeState(raw: unknown): { readonly type: string | null } | null {
  if (raw === undefined || raw === null) return { type: null }
  if (!isPlainObject(raw)) return null
  const type = raw.type
  if (type === undefined || type === null) return { type: null }
  return typeof type === 'string' ? { type } : null
}

/**
 * One issue object. Required: `identifier`, `title` (strings), `number` (a finite JSON number,
 * rounded — Linear's schema types this `Float!`, so `7.0`/`7.4` must decode as `7`; a value that
 * overflows to `Infinity`, e.g. `1e400`, is rejected, matching the Swift `Double` decode), `url`
 * (a non-empty string).
 * `branchName`: absent/null → `null`; present with a wrong type → malformed. Any required field
 * missing or wrong-typed fails the whole object, not just that field.
 */
export function decodeLinearIssue(raw: unknown): LinearIssue | null {
  if (!isPlainObject(raw)) return null

  if (typeof raw.identifier !== 'string') return null
  if (typeof raw.title !== 'string') return null
  if (typeof raw.number !== 'number' || !Number.isFinite(raw.number)) return null
  if (typeof raw.url !== 'string' || raw.url === '') return null

  let branchName: string | null = null
  if (raw.branchName !== undefined && raw.branchName !== null) {
    if (typeof raw.branchName !== 'string') return null
    branchName = raw.branchName
  }

  const state = decodeState(raw.state)
  if (state === null) return null

  return {
    identifier: raw.identifier,
    number: Math.round(raw.number),
    title: raw.title,
    url: raw.url,
    branchName,
    stateType: state.type,
  }
}

/**
 * `errors` absent or JSON `null` is "no errors" (`[]`). Present but not an array, or an entry whose
 * `message` is present but not a string, is malformed — the Swift decodes `[GraphQLError]?` with no
 * `Lenient` wrapper, so a bad shape anywhere in the array fails the whole decode.
 */
function decodeErrors(raw: unknown): ReadonlyArray<{ readonly message: string | null }> | null {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) return null
  const errors: Array<{ message: string | null }> = []
  for (const entry of raw) {
    if (!isPlainObject(entry)) return null
    const message = entry.message
    if (message === undefined || message === null) {
      errors.push({ message: null })
    } else if (typeof message === 'string') {
      errors.push({ message })
    } else {
      return null
    }
  }
  return errors
}

/**
 * Parse order (§8), exact:
 * 1. Not a JSON object → malformed (`null`).
 * 2. `errors` non-empty → apiError, checked *before* `data` — even when `data.issue` is also a
 *    valid issue.
 * 3. `data` absent (or not an object) → malformed.
 * 4. `data.issue` present → the issue.
 * 5. `data.issue` null or absent → not found.
 */
export function parseLinearIssueResponse(body: string): LinearIssueOutcome | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return null
  }
  if (!isPlainObject(parsed)) return null

  // P7-R39: non-empty `errors` wins even when `data`/`data.issue` is itself malformed, a deliberate
  // divergence from the Swift (which decodes the whole response first, so a malformed `data` there
  // sinks to malformed regardless of `errors`). Linear's own message is more useful than the generic
  // "couldn't read the response" fallback, and a GraphQL error riding beside partial data is normal.
  const errors = decodeErrors(parsed.errors)
  if (errors === null) return null
  if (errors.length > 0) {
    return { kind: 'apiError', message: errors[0]!.message ?? LINEAR_GENERIC_API_ERROR_MESSAGE }
  }

  const data = parsed.data
  if (!isPlainObject(data)) return null

  const rawIssue = data.issue
  if (rawIssue === undefined || rawIssue === null) return { kind: 'notFound' }

  const issue = decodeLinearIssue(rawIssue)
  return issue === null ? null : { kind: 'issue', issue }
}

/**
 * What the New Worktree sheet's lookup gets back: the issue already reduced to its title and derived
 * worktree name, or the reason there is none. Not found and Linear's own errors are `unavailable` too.
 */
export type LinearLookupResult =
  | { readonly status: 'ok'; readonly title: string; readonly worktreeName: string }
  | { readonly status: 'unavailable'; readonly message: string }
