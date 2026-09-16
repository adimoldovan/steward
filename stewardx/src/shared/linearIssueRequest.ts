import { normalized } from './linearIssueId.ts'

/**
 * Port of `LinearIssueRequest` (survey §5). Pure builder — no `fetch`, no `node:*` — so a test can
 * check every byte of the request without a network. The reader (`src/main/linearIssue.ts`) is the
 * thin caller that actually sends it.
 */

export const LINEAR_GRAPHQL_ENDPOINT = 'https://api.linear.app/graphql'

/** Copied character for character from `LinearIssueRequest.query` (survey §5). */
export const LINEAR_ISSUE_QUERY =
  'query IssueByID($id: String!) { issue(id: $id) { identifier number title url branchName state { type } } }'

/** `LinearIssueRequest.build`'s default `timeout` parameter, always 15s at every production call site. */
export const LINEAR_REQUEST_TIMEOUT_MS = 15_000

export interface LinearIssueRequest {
  readonly url: string
  readonly method: 'POST'
  readonly headers: Readonly<Record<string, string>>
  readonly body: string
}

/** The id in `variables` is the **normalized** identifier (§6), not whatever the caller typed. */
export function buildLinearIssueRequest(identifier: string, apiKey: string): LinearIssueRequest {
  return {
    url: LINEAR_GRAPHQL_ENDPOINT,
    method: 'POST',
    // The raw key, no `Bearer` prefix — the form Linear requires for a personal API key.
    headers: { 'Content-Type': 'application/json', Authorization: apiKey },
    body: JSON.stringify({ query: LINEAR_ISSUE_QUERY, variables: { id: normalized(identifier) } }),
  }
}
