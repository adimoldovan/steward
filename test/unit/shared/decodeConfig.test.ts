import { describe, expect, it } from 'vitest'
import { jsonPrepass } from '../../../src/shared/decodeConfig.ts'

describe('jsonPrepass', () => {
  it('strips a line comment', () => {
    expect(jsonPrepass('{ "a": 1 // trailing note\n}')).toBe('{ "a": 1 \n}')
  })

  it('strips a block comment', () => {
    expect(jsonPrepass('{ /* note */ "a": 1 }')).toBe('{  "a": 1 }')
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

  it('strips a trailing comma before a closing bracket', () => {
    expect(jsonPrepass('[1, 2,]')).toBe('[1, 2]')
  })

  it('strips a trailing comma before a closing brace', () => {
    expect(jsonPrepass('{ "a": 1, }')).toBe('{ "a": 1 }')
  })

  it('leaves an ordinary comma alone', () => {
    expect(jsonPrepass('[1, 2, 3]')).toBe('[1, 2, 3]')
  })

  it('does not strip a comma-then-bracket sequence inside a string', () => {
    const input = '{ "note": "a, ]" }'
    expect(jsonPrepass(input)).toBe(input)
  })
})
