import { describe, expect, it } from 'vitest'
import { decodeLinearIssue, isOpen, LINEAR_GENERIC_API_ERROR_MESSAGE, parseLinearIssueResponse } from '../../src/shared/linearIssue.ts'
import type { LinearIssue } from '../../src/shared/linearIssue.ts'

/** Port of `LinearIssueTests` and `LinearIssueParserTests` (survey §8, §11, §12 traps 2, 3, 5). */

const GOOD_ISSUE_JSON = {
  identifier: 'ENG-123',
  number: 123,
  title: 'Fix the thing',
  url: 'https://linear.app/acme/issue/ENG-123',
  branchName: 'adi/eng-123-fix',
  state: { type: 'started' },
}

const GOOD_ISSUE: LinearIssue = {
  identifier: 'ENG-123',
  number: 123,
  title: 'Fix the thing',
  url: 'https://linear.app/acme/issue/ENG-123',
  branchName: 'adi/eng-123-fix',
  stateType: 'started',
}

function body(value: unknown): string {
  return JSON.stringify(value)
}

describe('parseLinearIssueResponse', () => {
  it('parses a full happy-path issue', () => {
    expect(parseLinearIssueResponse(body({ data: { issue: GOOD_ISSUE_JSON } }))).toEqual({ kind: 'issue', issue: GOOD_ISSUE })
  })

  it('parses a float number, rounding it, and a null branchName', () => {
    const raw = '{"data":{"issue":{"identifier":"ENG-1","title":"T","number":7.0,"url":"https://x","branchName":null,"state":null}}}'
    const outcome = parseLinearIssueResponse(raw)
    expect(outcome).toEqual({
      kind: 'issue',
      issue: { identifier: 'ENG-1', number: 7, title: 'T', url: 'https://x', branchName: null, stateType: null },
    })
  })

  it('rejects a string number', () => {
    const issue = { ...GOOD_ISSUE_JSON, number: '123' }
    expect(parseLinearIssueResponse(body({ data: { issue } }))).toBeNull()
  })

  it('null data.issue is a successful not-found, not an error', () => {
    expect(parseLinearIssueResponse(body({ data: { issue: null } }))).toEqual({ kind: 'notFound' })
  })

  it('absent data.issue is not-found', () => {
    expect(parseLinearIssueResponse(body({ data: {} }))).toEqual({ kind: 'notFound' })
  })

  it('surfaces the first errors entry message', () => {
    const outcome = parseLinearIssueResponse(body({ errors: [{ message: 'boom' }, { message: 'other' }] }))
    expect(outcome).toEqual({ kind: 'apiError', message: 'boom' })
  })

  it('falls back to the generic message when the first error has none', () => {
    const outcome = parseLinearIssueResponse(body({ errors: [{}] }))
    expect(outcome).toEqual({ kind: 'apiError', message: LINEAR_GENERIC_API_ERROR_MESSAGE })
  })

  it('errors take precedence over data, even when data.issue is a valid issue', () => {
    const outcome = parseLinearIssueResponse(body({ errors: [{ message: 'boom' }], data: { issue: GOOD_ISSUE_JSON } }))
    expect(outcome).toEqual({ kind: 'apiError', message: 'boom' })
  })

  it('an empty errors array is "no errors" and falls through to data', () => {
    const outcome = parseLinearIssueResponse(body({ errors: [], data: { issue: GOOD_ISSUE_JSON } }))
    expect(outcome).toEqual({ kind: 'issue', issue: GOOD_ISSUE })
  })

  it('a null errors is "no errors" and falls through to data', () => {
    const outcome = parseLinearIssueResponse(body({ errors: null, data: { issue: GOOD_ISSUE_JSON } }))
    expect(outcome).toEqual({ kind: 'issue', issue: GOOD_ISSUE })
  })

  it('non-JSON bytes return null', () => {
    expect(parseLinearIssueResponse('not json{')).toBeNull()
  })

  it('a top-level JSON array returns null', () => {
    expect(parseLinearIssueResponse('[]')).toBeNull()
  })

  it('a top-level JSON null returns null', () => {
    expect(parseLinearIssueResponse('null')).toBeNull()
  })

  it('a shape with neither data nor errors returns null', () => {
    expect(parseLinearIssueResponse(body({}))).toBeNull()
  })

  it('data explicitly null returns null', () => {
    expect(parseLinearIssueResponse(body({ data: null }))).toBeNull()
  })

  it('data of the wrong type returns null', () => {
    expect(parseLinearIssueResponse(body({ data: 'foo' }))).toBeNull()
  })

  it('data as an array returns null', () => {
    expect(parseLinearIssueResponse(body({ data: [] }))).toBeNull()
  })

  it('errors present but not an array returns null', () => {
    expect(parseLinearIssueResponse(body({ errors: 42, data: { issue: GOOD_ISSUE_JSON } }))).toBeNull()
  })

  it('an errors entry that is not an object returns null', () => {
    expect(parseLinearIssueResponse(body({ errors: ['boom'] }))).toBeNull()
  })

  it('an errors entry whose message is present but not a string sinks the whole response', () => {
    const outcome = parseLinearIssueResponse(body({ errors: [{ message: 123 }], data: { issue: GOOD_ISSUE_JSON } }))
    expect(outcome).toBeNull()
  })

  it('a malformed issue object (missing title) returns null, not a half-built issue', () => {
    const issue = { identifier: 'ENG-1', number: 1, url: 'https://x', state: null }
    expect(parseLinearIssueResponse(body({ data: { issue } }))).toBeNull()
  })

  it('a missing identifier returns null', () => {
    const { identifier: _identifier, ...rest } = GOOD_ISSUE_JSON
    expect(parseLinearIssueResponse(body({ data: { issue: rest } }))).toBeNull()
  })

  it('a missing number returns null', () => {
    const { number: _number, ...rest } = GOOD_ISSUE_JSON
    expect(parseLinearIssueResponse(body({ data: { issue: rest } }))).toBeNull()
  })

  it('a missing or empty url returns null', () => {
    expect(parseLinearIssueResponse(body({ data: { issue: { ...GOOD_ISSUE_JSON, url: '' } } }))).toBeNull()
    const { url: _url, ...rest } = GOOD_ISSUE_JSON
    expect(parseLinearIssueResponse(body({ data: { issue: rest } }))).toBeNull()
  })

  it('a branchName of the wrong type returns null (not silently dropped)', () => {
    const issue = { ...GOOD_ISSUE_JSON, branchName: 42 }
    expect(parseLinearIssueResponse(body({ data: { issue } }))).toBeNull()
  })

  it('a state of the wrong type returns null', () => {
    const issue = { ...GOOD_ISSUE_JSON, state: 'started' }
    expect(parseLinearIssueResponse(body({ data: { issue } }))).toBeNull()
  })

  it('a state.type of the wrong type returns null', () => {
    const issue = { ...GOOD_ISSUE_JSON, state: { type: 7 } }
    expect(parseLinearIssueResponse(body({ data: { issue } }))).toBeNull()
  })

  it('a null state, or a state with a null/absent type, decodes stateType as null', () => {
    expect(parseLinearIssueResponse(body({ data: { issue: { ...GOOD_ISSUE_JSON, state: null } } }))?.kind).toBe('issue')
    const withNullType = parseLinearIssueResponse(body({ data: { issue: { ...GOOD_ISSUE_JSON, state: { type: null } } } }))
    expect(withNullType).toMatchObject({ kind: 'issue', issue: { stateType: null } })
    const withEmptyState = parseLinearIssueResponse(body({ data: { issue: { ...GOOD_ISSUE_JSON, state: {} } } }))
    expect(withEmptyState).toMatchObject({ kind: 'issue', issue: { stateType: null } })
  })
})

describe('decodeLinearIssue', () => {
  it('rejects a non-object raw value', () => {
    expect(decodeLinearIssue(null)).toBeNull()
    expect(decodeLinearIssue(42)).toBeNull()
    expect(decodeLinearIssue([])).toBeNull()
  })
})

describe('isOpen', () => {
  it('a null state is open', () => {
    expect(isOpen({ stateType: null })).toBe(true)
  })

  it('completed and canceled are closed, case-insensitively', () => {
    expect(isOpen({ stateType: 'completed' })).toBe(false)
    expect(isOpen({ stateType: 'canceled' })).toBe(false)
    expect(isOpen({ stateType: 'Completed' })).toBe(false)
    expect(isOpen({ stateType: 'CANCELED' })).toBe(false)
  })

  it('every other state is open', () => {
    for (const stateType of ['triage', 'backlog', 'unstarted', 'started']) {
      expect(isOpen({ stateType })).toBe(true)
    }
  })
})
