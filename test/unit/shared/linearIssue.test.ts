import { describe, expect, it } from 'vitest'
import { decodeLinearIssue, isOpen, LINEAR_GENERIC_API_ERROR_MESSAGE, parseLinearIssueResponse } from '../../../src/shared/linearIssue.ts'
import type { LinearIssue } from '../../../src/shared/linearIssue.ts'

/** Port of `LinearIssueTests` and `LinearIssueParserTests` (3, 5). */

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

  it('rounds a non-whole float, not just a x.0 one', () => {
    const issue = { ...GOOD_ISSUE_JSON, number: 7.4 }
    const outcome = parseLinearIssueResponse(body({ data: { issue } }))
    expect(outcome).toEqual({ kind: 'issue', issue: { ...GOOD_ISSUE, number: 7 } })
  })

  it('rejects a number that overflows to Infinity', () => {
    // JSON.stringify can't produce this literal (Infinity serializes to "null"), so the body is hand-written.
    const raw =
      '{"data":{"issue":{"identifier":"ENG-123","title":"T","number":1e400,"url":"https://x","branchName":null,"state":null}}}'
    expect(parseLinearIssueResponse(raw)).toBeNull()
  })

  it.each([
    ['null data.issue is a successful not-found, not an error', { data: { issue: null } }],
    ['absent data.issue is not-found', { data: {} }],
  ])('%s', (_name, value) => {
    expect(parseLinearIssueResponse(body(value))).toEqual({ kind: 'notFound' })
  })

  it('surfaces the first errors entry message', () => {
    const outcome = parseLinearIssueResponse(body({ errors: [{ message: 'boom' }, { message: 'other' }] }))
    expect(outcome).toEqual({ kind: 'apiError', message: 'boom' })
  })

  it('falls back to the generic message when the first error has none', () => {
    const outcome = parseLinearIssueResponse(body({ errors: [{}] }))
    expect(outcome).toEqual({ kind: 'apiError', message: 'Linear returned an error.' })
  })

  it('uses the first entry, even when a later entry has a message the first one lacks', () => {
    const outcome = parseLinearIssueResponse(body({ errors: [{}, { message: 'second' }] }))
    expect(outcome).toEqual({ kind: 'apiError', message: LINEAR_GENERIC_API_ERROR_MESSAGE })
  })

  it('errors take precedence over data, even when data.issue is a valid issue', () => {
    const outcome = parseLinearIssueResponse(body({ errors: [{ message: 'boom' }], data: { issue: GOOD_ISSUE_JSON } }))
    expect(outcome).toEqual({ kind: 'apiError', message: 'boom' })
  })

  // Errors win over data even when data.issue is itself malformed (missing required
  // fields here), not just when it's a valid issue — checking errors before touching data at all
  // means a malformed data.issue never gets a chance to sink the response instead.
  it('errors take precedence even when data.issue is malformed', () => {
    const outcome = parseLinearIssueResponse(body({ errors: [{ message: 'boom' }], data: { issue: { identifier: 'ENG-1' } } }))
    expect(outcome).toEqual({ kind: 'apiError', message: 'boom' })
  })

  it.each([
    ['an empty errors array', []],
    ['a null errors', null],
  ])('%s is "no errors" and falls through to data', (_name, errors) => {
    const outcome = parseLinearIssueResponse(body({ errors, data: { issue: GOOD_ISSUE_JSON } }))
    expect(outcome).toEqual({ kind: 'issue', issue: GOOD_ISSUE })
  })

  // The errors rows sit beside a valid data.issue, so only the errors-shape rule can reject them.
  it.each([
    ['non-JSON bytes', 'not json{'],
    ['a line of noise before an otherwise-valid body — no lenient object-slice fallback', `a stray line of text\n${body({ data: { issue: GOOD_ISSUE_JSON } })}`],
    ['a top-level JSON array', '[]'],
    ['a shape with neither data nor errors', body({})],
    ['data as an array', body({ data: [] })],
    ['errors present but not an array', body({ errors: 42, data: { issue: GOOD_ISSUE_JSON } })],
    ['an errors entry that is not an object, even beside a valid data.issue', body({ errors: ['not an object'], data: { issue: GOOD_ISSUE_JSON } })],
    ['an errors entry whose message is present but not a string', body({ errors: [{ message: 123 }], data: { issue: GOOD_ISSUE_JSON } })],
  ])('%s returns null', (_name, raw) => {
    expect(parseLinearIssueResponse(raw)).toBeNull()
  })

  it.each([
    ['a malformed issue object (missing title)', { identifier: 'ENG-1', number: 1, url: 'https://x', state: null }],
    ['a missing identifier', { ...GOOD_ISSUE_JSON, identifier: undefined }],
    ['a missing number', { ...GOOD_ISSUE_JSON, number: undefined }],
    ['a string number', { ...GOOD_ISSUE_JSON, number: '123' }],
    ['an empty url', { ...GOOD_ISSUE_JSON, url: '' }],
    ['a missing url', { ...GOOD_ISSUE_JSON, url: undefined }],
    ['a branchName of the wrong type (not silently dropped)', { ...GOOD_ISSUE_JSON, branchName: 42 }],
    ['a state of the wrong type', { ...GOOD_ISSUE_JSON, state: 'started' }],
    ['a state.type of the wrong type', { ...GOOD_ISSUE_JSON, state: { type: 7 } }],
  ])('%s returns null, not a half-built issue', (_name, issue) => {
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
