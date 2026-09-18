import { describe, expect, it } from 'vitest'
import { singleQuoted } from '../../../src/shared/shellQuoting.ts'

describe('singleQuoted', () => {
  it('wraps the empty string', () => {
    expect(singleQuoted('')).toBe("''")
  })

  it('wraps a plain word', () => {
    expect(singleQuoted('hello')).toBe("'hello'")
  })

  it('escapes an embedded single quote with the POSIX idiom', () => {
    expect(singleQuoted("it's")).toBe("'it'\\''s'")
  })

  it('wraps a value containing a newline', () => {
    expect(singleQuoted('line one\nline two')).toBe("'line one\nline two'")
  })
})
