import { describe, expect, it } from 'vitest'
import {
  buildLinearIssueRequest,
  LINEAR_GRAPHQL_ENDPOINT,
  LINEAR_ISSUE_QUERY,
  LINEAR_REQUEST_TIMEOUT_MS,
} from '../../../src/shared/linearIssueRequest.ts'

/** Port of `LinearIssueRequestTests` (survey §5, §11). */

describe('buildLinearIssueRequest', () => {
  it('posts to the Linear GraphQL endpoint', () => {
    const request = buildLinearIssueRequest('ENG-123', 'lin_api_key')
    expect(request.url).toBe(LINEAR_GRAPHQL_ENDPOINT)
    expect(request.url).toBe('https://api.linear.app/graphql')
    expect(request.method).toBe('POST')
  })

  it('sends the raw key with no Bearer prefix, and Content-Type: application/json', () => {
    const request = buildLinearIssueRequest('ENG-123', 'lin_api_key')
    expect(request.headers['Authorization']).toBe('lin_api_key')
    expect(request.headers['Content-Type']).toBe('application/json')
  })

  it('sends the query verbatim and the normalized id in variables', () => {
    const request = buildLinearIssueRequest('  eng-123  ', 'lin_api_key')
    const body = JSON.parse(request.body) as { query: string; variables: { id: string } }
    expect(body.query).toBe(LINEAR_ISSUE_QUERY)
    expect(body.variables.id).toBe('ENG-123')
  })

  it('the parsed body matches a literal object — the query copied out, not compared to the source constant', () => {
    const request = buildLinearIssueRequest('ENG-123', 'lin_api_key')
    const body = JSON.parse(request.body) as unknown
    expect(body).toEqual({
      query: 'query IssueByID($id: String!) { issue(id: $id) { identifier number title url branchName state { type } } }',
      variables: { id: 'ENG-123' },
    })
  })

  it('has a 15 second default timeout constant', () => {
    expect(LINEAR_REQUEST_TIMEOUT_MS).toBe(15_000)
  })
})
