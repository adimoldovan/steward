import type { KeyEncryption } from '../../../src/main/linearKeyStore.ts'

/**
 * A stand-in for Electron `safeStorage` that really transforms the bytes — base64, reversed, behind a
 * per-instance prefix — so the plaintext never appears in the stored file, and one instance cannot
 * decrypt another's output, as two differently signed builds cannot.
 */
export function fakeSafeStorage(prefix = 'fake-enc:', available = true): KeyEncryption {
  return {
    isEncryptionAvailable: () => available,
    // Unavailable, it returns the plaintext as-is, like Chromium's Linux fallback: the worst case, so
    // only the store's own guard can keep the key off disk.
    encryptString: (plainText) => {
      if (!available) return Buffer.from(plainText, 'utf8')
      return Buffer.from(prefix + [...Buffer.from(plainText, 'utf8').toString('base64')].reverse().join(''), 'utf8')
    },
    decryptString: (encrypted) => {
      const text = encrypted.toString('utf8')
      if (!available || !text.startsWith(prefix)) throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.')
      return Buffer.from([...text.slice(prefix.length)].reverse().join(''), 'base64').toString('utf8')
    },
  }
}
