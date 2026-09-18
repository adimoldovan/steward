import { describe, expect, it } from 'vitest'
import { nameValidationError } from '../../../src/shared/fileOperations.ts'

describe('nameValidationError', () => {
  it('rejects an empty name after trimming whitespace', () => {
    expect(nameValidationError('')).toBe('Enter a name.')
    expect(nameValidationError('   ')).toBe('Enter a name.')
  })

  it('rejects a name containing a slash', () => {
    expect(nameValidationError('a/b')).toBe('A name can’t contain “/”.')
  })

  it('rejects "." and ".." after trimming, quoting the trimmed value', () => {
    expect(nameValidationError('.')).toBe('“.” isn’t a valid name.')
    expect(nameValidationError('..')).toBe('“..” isn’t a valid name.')
    expect(nameValidationError('  ..  ')).toBe('“..” isn’t a valid name.')
  })

  it('accepts an ordinary name, trimmed', () => {
    expect(nameValidationError('  notes.txt  ')).toBeNull()
  })

  it('deliberately accepts a colon — not one of the three checks', () => {
    expect(nameValidationError('a:b')).toBeNull()
  })

  it('deliberately accepts a leading dot — hidden files are allowed', () => {
    expect(nameValidationError('.env')).toBeNull()
  })

  it('deliberately accepts a NUL byte — built in code, never as a literal', () => {
    const withNul = `a${String.fromCharCode(0)}b`
    expect(nameValidationError(withNul)).toBeNull()
  })
})
