import { describe, expect, it } from 'vitest'
import { jsonPrepass } from '../../../src/shared/decodeConfig.ts'

describe('jsonPrepass', () => {
  it.each([
    ['a line comment', '{ "a": 1 // trailing note\n}', '{ "a": 1 \n}'],
    ['a block comment', '{ /* note */ "a": 1 }', '{  "a": 1 }'],
    ['a trailing comma before a closing bracket', '[1, 2,]', '[1, 2]'],
    ['a trailing comma before a closing brace', '{ "a": 1, }', '{ "a": 1 }'],
  ])('strips %s', (_name, input, expected) => {
    expect(jsonPrepass(input)).toBe(expected)
  })

  it('leaves a comment marker inside a string literal untouched', () => {
    expect(jsonPrepass('{ "url": "https://example.com" }')).toBe(
      '{ "url": "https://example.com" }',
    )
  })

  it('does not let an escaped quote end a string early', () => {
    const input = String.raw`{ "name": "say \"hi\" // not a comment" }`
    expect(jsonPrepass(input)).toBe(input)
  })

  it('does not strip a comma-then-bracket sequence inside a string', () => {
    const input = '{ "note": "a, ]" }'
    expect(jsonPrepass(input)).toBe(input)
  })
})
