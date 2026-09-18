import { describe, expect, it } from 'vitest'
import { isValid, normalized } from '../../../src/shared/linearIssueId.ts'

/** Port of `LinearIssueIDTests` (survey §6, §11). */

describe('normalized', () => {
  it('trims surrounding whitespace and upper-cases', () => {
    expect(normalized('  eng-123  ')).toBe('ENG-123')
  })
})

describe('isValid', () => {
  it.each([
    ['ENG-123', true],
    ['eng-123', true],
    ['  ENG-123  ', true],
    ['ABC2-45', true],
    ['', false],
    ['ENG123', false],
    ['ENG-', false],
    ['-123', false],
    ['ENG-12-3', false],
    ['EN G-1', false],
    ['ENG-12a', false],
    ['ENGÉ-12', false],
    ['ENG-١٢', false],
  ])('%s -> %s', (input, expected) => {
    expect(isValid(input)).toBe(expected)
  })
})
