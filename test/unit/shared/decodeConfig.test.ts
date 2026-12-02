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

  it.each([
    ['a comment marker', '{ "url": "https://example.com" }'],
    ['an escaped quote before a comment marker', String.raw`{ "name": "say \"hi\" // not a comment" }`],
    ['a comma before a bracket', '{ "note": "a, ]" }'],
  ])('leaves %s inside a string literal untouched', (_name, input) => {
    expect(jsonPrepass(input)).toBe(input)
  })
})
