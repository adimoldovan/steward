import { describe, expect, it } from 'vitest'
import { classifyLinearKey, linearKeyStatusOf } from '../../../src/shared/linearKey.ts'

/**
 * Each fixture is rejected by exactly one guard in `classifyLinearKey`, so deleting that guard turns
 * exactly its test red. Several fixtures are states the store never produces (a failed read that
 * still carries plaintext) — that is what isolates one guard from the ones after it.
 */

describe('classifyLinearKey', () => {
  it('reads no stored file as not configured', () => {
    expect(classifyLinearKey({ readError: 'notFound', encryptionAvailable: false, plaintext: null })).toEqual({ kind: 'notConfigured' })
  })

  it('reads a stored file that cannot be read as denied, not as not configured', () => {
    expect(classifyLinearKey({ readError: 'failed', encryptionAvailable: true, plaintext: 'lin_api_stored' })).toEqual({ kind: 'denied' })
  })

  it('reads a stored file as denied when encryption is not available', () => {
    expect(classifyLinearKey({ readError: null, encryptionAvailable: false, plaintext: 'lin_api_stored' })).toEqual({ kind: 'denied' })
  })

  it('reads a stored file that fails to decrypt as denied', () => {
    expect(classifyLinearKey({ readError: null, encryptionAvailable: true, plaintext: null })).toEqual({ kind: 'denied' })
  })

  it('reads a key that decrypts to whitespace only as not configured', () => {
    expect(classifyLinearKey({ readError: null, encryptionAvailable: true, plaintext: ' \n\t ' })).toEqual({ kind: 'notConfigured' })
  })

  it('reads an empty decrypted key as not configured', () => {
    expect(classifyLinearKey({ readError: null, encryptionAvailable: true, plaintext: '' })).toEqual({ kind: 'notConfigured' })
  })

  it('trims a readable key and keeps its case', () => {
    expect(classifyLinearKey({ readError: null, encryptionAvailable: true, plaintext: '  Lin_API_Stored\n' })).toEqual({
      kind: 'key',
      key: 'Lin_API_Stored',
    })
  })

  it('reads no stored file as not configured whatever the other fields say', () => {
    expect(classifyLinearKey({ readError: 'notFound', encryptionAvailable: true, plaintext: 'lin_api_stored' })).toEqual({
      kind: 'notConfigured',
    })
  })
})

describe('linearKeyStatusOf', () => {
  it('maps each read result to a status that carries no key', () => {
    expect(linearKeyStatusOf({ kind: 'key', key: 'lin_api_stored' })).toBe('configured')
    expect(linearKeyStatusOf({ kind: 'notConfigured' })).toBe('notConfigured')
    expect(linearKeyStatusOf({ kind: 'denied' })).toBe('denied')
  })
})
