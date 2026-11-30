import { describe, expect, it } from 'vitest'
import { isValid } from '../../../src/shared/linearIssueId.ts'

/** Port of `LinearIssueIDTests`. */

describe('isValid', () => {
  it.each([
    ['eng-123', true],
    ['  ENG-123  ', true],
    ['ABC2-45', true],
    ['ENG123', false],
    ['ENG-', false],
    ['-123', false],
    ['ENG-12a', false],
    ['ENGÉ-12', false],
    ['ENG-١٢', false],
  ])('%s -> %s', (input, expected) => {
    expect(isValid(input)).toBe(expected)
  })
})
