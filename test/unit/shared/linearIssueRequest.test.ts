import { describe, expect, it } from 'vitest'
import { buildLinearIssueRequest } from '../../../src/shared/linearIssueRequest.ts'

/** Port of `LinearIssueRequestTests`. */

describe('buildLinearIssueRequest', () => {
  it('posts the query with the normalized id to the GraphQL endpoint, the raw key as Authorization', () => {
    const request = buildLinearIssueRequest('  eng-123  ', 'lin_api_key')
    expect(request.url).toBe('https://api.linear.app/graphql')
    expect(request.method).toBe('POST')
    expect(request.headers['Authorization']).toBe('lin_api_key')
    expect(request.headers['Content-Type']).toBe('application/json')
    expect(JSON.parse(request.body)).toEqual({
      query: 'query IssueByID($id: String!) { issue(id: $id) { identifier number title url branchName state { type } } }',
      variables: { id: 'ENG-123' },
    })
  })
})
