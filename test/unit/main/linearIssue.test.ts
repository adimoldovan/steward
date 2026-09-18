import { describe, expect, it, vi } from 'vitest'
import { readLinearIssue } from '../../../src/main/linearIssue.ts'
import { LINEAR_GRAPHQL_ENDPOINT } from '../../../src/shared/linearIssueRequest.ts'

/**
 * The thin reader half of `LinearIssueReader`. Request/parse branching are pinned in
 * `test/shared/linearIssueRequest.test.ts` and `test/shared/linearIssue.test.ts`; this checks
 * wiring — the right request, HTTP status ignored, and the three failure classes mapped to their
 * exact strings (survey §10). No test here reaches the network.
 */

function fakeResponse(text: string, status = 200): Response {
  return { status, text: () => Promise.resolve(text) } as unknown as Response
}

describe('readLinearIssue', () => {
  it('sends the built request to the injected fetch, with an AbortSignal', async () => {
    const fetchFn = vi.fn().mockResolvedValue(fakeResponse(JSON.stringify({ data: { issue: null } })))
    await readLinearIssue('eng-123', 'lin_key', fetchFn)
    expect(fetchFn).toHaveBeenCalledTimes(1)
    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(LINEAR_GRAPHQL_ENDPOINT)
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>)['Authorization']).toBe('lin_key')
    expect(init.signal).toBeInstanceOf(AbortSignal)
  })

  it('ignores a non-2xx HTTP status when the body is a good issue', async () => {
    const issueJson = {
      identifier: 'ENG-123',
      number: 123,
      title: 'Fix the thing',
      url: 'https://linear.app/acme/issue/ENG-123',
      branchName: null,
      state: null,
    }
    const fetchFn = vi.fn().mockResolvedValue(fakeResponse(JSON.stringify({ data: { issue: issueJson } }), 500))
    const result = await readLinearIssue('ENG-123', 'lin_key', fetchFn)
    expect(result).toEqual({
      status: 'ok',
      issue: { identifier: 'ENG-123', number: 123, title: 'Fix the thing', url: 'https://linear.app/acme/issue/ENG-123', branchName: null, stateType: null },
    })
  })

  it('reports the not-found message with the normalized identifier', async () => {
    const fetchFn = vi.fn().mockResolvedValue(fakeResponse(JSON.stringify({ data: { issue: null } })))
    const result = await readLinearIssue('  eng-999  ', 'lin_key', fetchFn)
    expect(result).toEqual({ status: 'notFound', message: 'No Linear issue ENG-999 found.' })
  })

  it('surfaces a GraphQL API error verbatim', async () => {
    const fetchFn = vi.fn().mockResolvedValue(fakeResponse(JSON.stringify({ errors: [{ message: 'not authorized' }] })))
    const result = await readLinearIssue('ENG-1', 'lin_key', fetchFn)
    expect(result).toEqual({ status: 'apiError', message: 'not authorized' })
  })

  it('falls back to the generic API-error message when the error has none', async () => {
    const fetchFn = vi.fn().mockResolvedValue(fakeResponse(JSON.stringify({ errors: [{}] })))
    const result = await readLinearIssue('ENG-1', 'lin_key', fetchFn)
    expect(result).toEqual({ status: 'apiError', message: 'Linear returned an error.' })
  })

  it('reports unavailable when fetch throws, including an abort', async () => {
    const fetchFn = vi.fn().mockRejectedValue(new DOMException('The operation was aborted.', 'AbortError'))
    const result = await readLinearIssue('ENG-1', 'lin_key', fetchFn)
    expect(result).toEqual({ status: 'unavailable', message: "Couldn't reach Linear. Check your connection and try again." })
  })

  it('treats a response body that fails to read as a transport failure, not a malformed body', async () => {
    const fetchFn = vi.fn().mockResolvedValue({ status: 200, text: () => Promise.reject(new Error('stream closed')) } as unknown as Response)
    const result = await readLinearIssue('ENG-1', 'lin_key', fetchFn)
    expect(result).toEqual({ status: 'unavailable', message: "Couldn't reach Linear. Check your connection and try again." })
  })

  it('reports the read-parse-failure message for bytes that come back but do not parse', async () => {
    const fetchFn = vi.fn().mockResolvedValue(fakeResponse('not json'))
    const result = await readLinearIssue('ENG-1', 'lin_key', fetchFn)
    expect(result).toEqual({ status: 'unavailable', message: "Couldn't read the response from Linear." })
  })
})
