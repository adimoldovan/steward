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

  it.each([
    ['an ordinary name, trimmed', '  notes.txt  '],
    ['a colon — not one of the three checks', 'a:b'],
    ['a leading dot — hidden files are allowed', '.env'],
    ['a NUL byte — built in code, never as a literal', `a${String.fromCharCode(0)}b`],
  ])('deliberately accepts %s', (_name, name) => {
    expect(nameValidationError(name)).toBeNull()
  })
})
