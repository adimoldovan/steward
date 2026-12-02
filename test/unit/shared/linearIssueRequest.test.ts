import { describe, expect, it } from 'vitest'
import { buildLinearIssueRequest } from '../../../src/shared/linearIssueRequest.ts'

/** Port of `LinearIssueRequestTests`. */

describe('buildLinearIssueRequest', () => {
  it('posts to the Linear GraphQL endpoint', () => {
    const request = buildLinearIssueRequest('ENG-123', 'lin_api_key')
    expect(request.url).toBe('https://api.linear.app/graphql')
    expect(request.method).toBe('POST')
  })

  it('sends the raw key with no Bearer prefix, and Content-Type: application/json', () => {
    const request = buildLinearIssueRequest('ENG-123', 'lin_api_key')
    expect(request.headers['Authorization']).toBe('lin_api_key')
    expect(request.headers['Content-Type']).toBe('application/json')
  })

  it('sends the normalized id in variables', () => {
    const request = buildLinearIssueRequest('  eng-123  ', 'lin_api_key')
    const body = JSON.parse(request.body) as { variables: { id: string } }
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
})
