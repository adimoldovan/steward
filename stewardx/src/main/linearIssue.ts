import { normalized } from '../shared/linearIssueId.ts'
import { parseLinearIssueResponse } from '../shared/linearIssue.ts'
import type { LinearIssue } from '../shared/linearIssue.ts'
import { buildLinearIssueRequest, LINEAR_REQUEST_TIMEOUT_MS } from '../shared/linearIssueRequest.ts'

/**
 * The thin reader half of `LinearIssueReader` (survey §5, §10). `buildLinearIssueRequest`/
 * `parseLinearIssueResponse` do the real work in `src/shared/`; this just sends the request over
 * Node's global `fetch` and maps the four outcomes to the reader's exact strings.
 *
 * Does not import `src/main/cli.ts` — the key only ever goes out over `fetch`, never through a
 * spawned process (§12 trap 8), and a structural check elsewhere enforces that this stays true.
 */

export type LinearIssueReadResult =
  | { readonly status: 'ok'; readonly issue: LinearIssue }
  | { readonly status: 'notFound'; readonly message: string }
  | { readonly status: 'apiError'; readonly message: string }
  | { readonly status: 'unavailable'; readonly message: string }

const UNREACHABLE_MESSAGE = "Couldn't reach Linear. Check your connection and try again."
const UNPARSEABLE_MESSAGE = "Couldn't read the response from Linear."

type FetchFn = typeof fetch

/**
 * HTTP status is ignored by construction — only the parsed body decides the outcome, never
 * `response.status`. A thrown `fetch` (including the timeout abort) and a body that fails to
 * *read* (`response.text()` throws) are both transport failures, mapped to the same message; a
 * body that reads fine but doesn't parse is the separate "malformed" message.
 */
export async function readLinearIssue(identifier: string, apiKey: string, fetchFn: FetchFn = fetch): Promise<LinearIssueReadResult> {
  const request = buildLinearIssueRequest(identifier, apiKey)

  let body: string
  try {
    const response = await fetchFn(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      signal: AbortSignal.timeout(LINEAR_REQUEST_TIMEOUT_MS),
    })
    body = await response.text()
  } catch {
    return { status: 'unavailable', message: UNREACHABLE_MESSAGE }
  }

  const outcome = parseLinearIssueResponse(body)
  if (outcome === null) return { status: 'unavailable', message: UNPARSEABLE_MESSAGE }
  if (outcome.kind === 'issue') return { status: 'ok', issue: outcome.issue }
  if (outcome.kind === 'apiError') return { status: 'apiError', message: outcome.message }
  return { status: 'notFound', message: `No Linear issue ${normalized(identifier)} found.` }
}
