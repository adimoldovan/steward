/**
 * Port of `LinearKeychain.classify(status:data:)` (survey §9) over what the `safeStorage` store
 * observed instead of a Keychain status. Pure, so every row is testable without a real OS keychain.
 *
 * Only "nothing is stored" and "blank" are `notConfigured`. Every other failure is `denied`: a
 * denied read that looks like "no key set" sends the user to first-run setup for a key they still
 * have (§12 trap 9). A failure shape nobody listed yet falls through to `denied` too.
 */

export interface LinearKeyObservation {
  /** `null` when the file was read; `notFound` when there is no file; `failed` for any other read error. */
  readonly readError: 'notFound' | 'failed' | null
  readonly encryptionAvailable: boolean
  /** The decrypted text, or `null` when decryption was not attempted or threw. */
  readonly plaintext: string | null
}

export type LinearKeyReadResult =
  | { readonly kind: 'key'; readonly key: string }
  | { readonly kind: 'notConfigured' }
  | { readonly kind: 'denied' }

/** What the UI may know about the key. It never holds the key itself. */
export type LinearKeyStatus = 'configured' | 'notConfigured' | 'denied'

const NOT_CONFIGURED: LinearKeyReadResult = { kind: 'notConfigured' }
const DENIED: LinearKeyReadResult = { kind: 'denied' }

export function classifyLinearKey(observation: LinearKeyObservation): LinearKeyReadResult {
  if (observation.readError === 'notFound') return NOT_CONFIGURED
  if (observation.readError !== null) return DENIED
  if (!observation.encryptionAvailable) return DENIED
  if (observation.plaintext === null) return DENIED
  const key = observation.plaintext.trim()
  if (key === '') return NOT_CONFIGURED
  return { kind: 'key', key }
}

export function linearKeyStatusOf(result: LinearKeyReadResult): LinearKeyStatus {
  return result.kind === 'key' ? 'configured' : result.kind
}
