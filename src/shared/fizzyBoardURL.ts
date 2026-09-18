import { parseJsonObjectLenient } from './githubCliResult.ts'
import { singleQuoted } from './shellQuoting.ts'

/**
 * Port of `FizzyBoardURL` (survey §1, §3): builds `fizzy board show <id>` and parses its envelope,
 * whose `data` is just `{url: ...}`. Every failure — launch, timeout, `success: false`, malformed
 * bytes, a `data` with no usable `url` — collapses to a bare `null` (§12 trap 10, deliberate and
 * asymmetric with the cards reader): the header link just hides, with no distinct message.
 */
export function fizzyBoardShowCommand(boardId: string, fizzy = 'fizzy'): string {
  return `${fizzy} board show ${singleQuoted(boardId)}`
}

/**
 * `parseJsonObjectLenient` already does the two-step "raw stdout, then a `{`…`}` slice fallback"
 * parse that `FizzyBoardURL.read` layers on top of `parse` in Swift, so no separate fallback call is
 * needed here.
 */
export function parseFizzyBoardURL(stdout: string): string | null {
  const envelope = parseJsonObjectLenient(stdout)
  if (envelope === null) return null
  if (envelope.success !== true) return null

  const data = envelope.data
  if (typeof data !== 'object' || data === null) return null
  const value = data as Record<string, unknown>
  return typeof value.url === 'string' && value.url !== '' ? value.url : null
}
