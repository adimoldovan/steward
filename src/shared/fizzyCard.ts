import { decodeListLenient, firstNonEmptyLine, parseJsonObjectLenient } from './githubCliResult.ts'
import { singleQuoted } from './shellQuoting.ts'

/**
 * Port of `FizzyCardsReader`/`FizzyCardsParser`/`FizzyEnvelope` (survey §1, §2). Fizzy's failure
 * model is not `gh`'s: a handled failure is `{"success": false, "error": {...}}` at **exit 0**, so
 * `ghCallFailureMessage`'s "non-zero exit means failure" premise does not transfer — the JSON is
 * always attempted first and branched on `success`, independent of exit status (§12 trap 1).
 *
 * Structurally typed against `CliResult`, same rule as `GhCliOutcome` — nothing here may import from
 * `src/main/` or `node:*`.
 */
export interface FizzyCliOutcome {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
  readonly timedOut: boolean
}

/** Port of `FizzyCard` (survey §2). Fizzy's response carries many more per-card keys; they're ignored. */
export interface FizzyCard {
  readonly number: number
  readonly title: string
  readonly closed: boolean
  readonly url: string
}

export type FizzyReadResult =
  | { readonly status: 'ok'; readonly cards: readonly FizzyCard[] }
  | { readonly status: 'apiError'; readonly message: string }
  | { readonly status: 'unavailable'; readonly message: string }

/** `fizzy card list --board <id>` (survey §1). Default `card list` returns the board's open cards only. */
export function fizzyCardListCommand(boardId: string, fizzy = 'fizzy'): string {
  return `${fizzy} card list --board ${singleQuoted(boardId)}`
}

const LAUNCH_FAILED_MESSAGE = "Couldn't run fizzy. Is the Fizzy CLI installed?"
const GENERIC_API_ERROR_MESSAGE = 'Fizzy returned an error.'
const CARDS_UNPARSEABLE_MESSAGE = "Couldn't read the cards fizzy returned."

function timeoutMessage(timeoutMs: number): string {
  return `fizzy didn't respond within ${Math.round(timeoutMs / 1000)} seconds.`
}

function decodeFizzyCard(raw: unknown): FizzyCard | null {
  if (typeof raw !== 'object' || raw === null) return null
  const value = raw as Record<string, unknown>
  if (typeof value.number !== 'number') return null
  if (typeof value.title !== 'string') return null
  if (typeof value.closed !== 'boolean') return null
  if (typeof value.url !== 'string' || value.url === '') return null
  return { number: value.number, title: value.title, closed: value.closed, url: value.url }
}

type EnvelopeOutcome = { readonly kind: 'cards'; readonly cards: readonly FizzyCard[] } | { readonly kind: 'apiError'; readonly message: string } | null

/**
 * Port of `FizzyCardsParser.parse` (survey §2). Leniency is per element, never for the container:
 * one bad card is dropped and the rest survive; `data` that isn't an array at all fails the whole
 * envelope. `success` missing or wrong-typed is the one thing that means "never a Fizzy envelope"
 * at all — that's `null`, distinct from an `apiError`.
 */
function decodeFizzyEnvelope(stdout: string): EnvelopeOutcome {
  const envelope = parseJsonObjectLenient(stdout)
  if (envelope === null) return null
  if (typeof envelope.success !== 'boolean') return null

  if (envelope.success) {
    const rawData = envelope.data
    if (rawData === undefined || rawData === null) return { kind: 'cards', cards: [] }
    if (!Array.isArray(rawData)) return null
    const decoded = decodeListLenient(rawData, decodeFizzyCard)
    // P7-R36: a non-empty raw array where every element failed to decode is a broken contract,
    // not an empty board — report malformed output, not `.cards([])`. Applied at the decode step
    // only; the `openCards` backstop's post-filter empty result must never trip this.
    if (decoded.total > 0 && decoded.values.length === 0) return null
    return { kind: 'cards', cards: decoded.values }
  }

  // §12 trap 4: `success: false` is trustworthy even when `error` beside it isn't — a malformed
  // `error` shape falls back to the generic message, it never collapses this branch to `null`.
  //
  // P7-R37: this branch never reads `data`, even if it's present and malformed. The Swift decodes
  // `data` unconditionally and a bad shape there fails the whole envelope regardless of `success` —
  // this port deliberately does not replicate that: `success` is the JSON's own authoritative verdict
  // (§12 trap 1), and Fizzy's own error message is more useful to the user than a generic "couldn't
  // read the cards" would be, even when whatever else rode along in the envelope is garbage.
  const error = envelope.error
  const message =
    typeof error === 'object' && error !== null && typeof (error as Record<string, unknown>).message === 'string'
      ? ((error as Record<string, unknown>).message as string)
      : GENERIC_API_ERROR_MESSAGE
  return { kind: 'apiError', message }
}

/**
 * Port of `FizzyCardsReader.read` (survey §1, §10). Launch failure and timeout are reader-level
 * (before any parse is attempted); Fizzy's own error message and the generic fallback belong to the
 * parser above. A stdout that isn't a decodable envelope at all uses stderr's first non-blank line
 * when there is one, else the generic unparseable message.
 */
export function decodeFizzyCardsResult(result: FizzyCliOutcome, timeoutMs: number): FizzyReadResult {
  if (result.timedOut) return { status: 'unavailable', message: timeoutMessage(timeoutMs) }
  if (result.status === null) return { status: 'unavailable', message: LAUNCH_FAILED_MESSAGE }

  const outcome = decodeFizzyEnvelope(result.stdout)
  if (outcome === null) {
    return { status: 'unavailable', message: firstNonEmptyLine(result.stderr) ?? CARDS_UNPARSEABLE_MESSAGE }
  }
  if (outcome.kind === 'apiError') return { status: 'apiError', message: outcome.message }
  return { status: 'ok', cards: outcome.cards }
}

/**
 * `FizzyCardsReader.openCards` (survey §2) — a defensive backstop against `card list`'s default
 * ever stopping to be open-cards-only, applied after a parser that is faithful and returns closed
 * cards too when Fizzy sends them. Kept separate from the parser so both are independently testable.
 */
export function openCards(cards: readonly FizzyCard[]): readonly FizzyCard[] {
  return cards.filter((card) => !card.closed)
}
