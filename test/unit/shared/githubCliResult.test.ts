import { describe, expect, it } from 'vitest'
import {
  decodeListLenient,
  firstNonEmptyLine,
  ghCallFailureMessage,
  parseJsonArrayLenient,
  parseJsonObjectLenient,
  type GhCliOutcome,
} from '../../../src/shared/githubCliResult.ts'

function outcome(overrides: Partial<GhCliOutcome> = {}): GhCliOutcome {
  return { status: 0, stdout: '', stderr: '', timedOut: false, ...overrides }
}

const SILENT = 'Nothing to show.'

describe('firstNonEmptyLine', () => {
  it.each([
    ['the first line, trimmed', '  not logged in  \nmore\n', 'not logged in'],
    ['the first line that is not all whitespace', '\n \t\n  HTTP 502\nmore', 'HTTP 502'],
    ['null for blank text', '', null],
    ['null for whitespace-only text', '\n  \n\t\n', null],
  ])('returns %s', (_name, text, expected) => {
    expect(firstNonEmptyLine(text)).toBe(expected)
  })
})

describe('ghCallFailureMessage', () => {
  it('is null for a clean exit, whatever stderr holds', () => {
    expect(ghCallFailureMessage(outcome({ stderr: 'a warning\n' }), 30_000, SILENT)).toBeNull()
  })

  it('reports a timeout in whole seconds of the timeout it was given', () => {
    expect(ghCallFailureMessage(outcome({ status: null, timedOut: true }), 30_000, SILENT)).toBe("gh didn't respond within 30 seconds.")
    expect(ghCallFailureMessage(outcome({ status: null, timedOut: true }), 5_400, SILENT)).toBe("gh didn't respond within 5 seconds.")
  })

  it('reports a launch failure when there is no exit status and no timeout', () => {
    expect(ghCallFailureMessage(outcome({ status: null }), 30_000, SILENT)).toBe("Couldn't run gh. Is the GitHub CLI installed?")
  })

  it("reports a non-zero exit with stderr's first non-blank line, trimmed", () => {
    expect(ghCallFailureMessage(outcome({ status: 1, stderr: '\n  not logged in to any hosts\nmore noise\n' }), 30_000, SILENT)).toBe(
      'not logged in to any hosts',
    )
  })

  it("falls back to the caller's message for a non-zero exit with silent stderr", () => {
    expect(ghCallFailureMessage(outcome({ status: 1, stderr: ' \n\t\n' }), 30_000, SILENT)).toBe(SILENT)
  })
})

describe('parseJsonArrayLenient', () => {
  it('parses clean stdout', () => {
    expect(parseJsonArrayLenient('[1,{"a":2}]')).toEqual([1, { a: 2 }])
  })

  it('slices from the first [ to the last ] when rc-file chatter surrounds the array', () => {
    expect(parseJsonArrayLenient('Last login: Mon\n[{"a":[1]}]\nbye\n')).toEqual([{ a: [1] }])
  })

  it.each([
    ['unparseable text', 'not json'],
    ['an object', '{"a":1}'],
    ['a ] before the [', '] [1'],
    ['an empty string', ''],
    ['a bracket slice that is not JSON', 'x [not json] y'],
  ])('is null for %s', (_name, stdout) => {
    expect(parseJsonArrayLenient(stdout)).toBeNull()
  })
})

describe('parseJsonObjectLenient', () => {
  it('parses clean stdout', () => {
    expect(parseJsonObjectLenient('{"login":"me"}')).toEqual({ login: 'me' })
  })

  it('slices from the first { to the last } when rc-file chatter surrounds the object', () => {
    expect(parseJsonObjectLenient('Last login: Mon\n{"a":{"b":1}}\nbye\n')).toEqual({ a: { b: 1 } })
  })

  it.each([
    ['unparseable text', 'not json'],
    ['an array', '[1]'],
    ['null', 'null'],
    ['a } before the {', '} {'],
    ['a brace slice that is not JSON', 'x {nope} y'],
  ])('is null for %s', (_name, stdout) => {
    expect(parseJsonObjectLenient(stdout)).toBeNull()
  })
})

describe('decodeListLenient', () => {
  const evenOnly = (item: unknown): number | null => (typeof item === 'number' && item % 2 === 0 ? item : null)

  it('drops each element that fails to decode, keeps the rest in order, and counts the input', () => {
    expect(decodeListLenient([2, 3, 'x', 4], evenOnly)).toEqual({ values: [2, 4], total: 4 })
  })

  it('tells an empty list apart from one where every element failed', () => {
    expect(decodeListLenient([], evenOnly)).toEqual({ values: [], total: 0 })
    expect(decodeListLenient([1, 3], evenOnly)).toEqual({ values: [], total: 2 })
  })
})
