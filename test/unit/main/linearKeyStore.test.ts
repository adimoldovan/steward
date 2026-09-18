import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deleteLinearKey, LINEAR_KEY_FILE, linearKeyStatus, readLinearKey, saveLinearKey } from '../../../src/main/linearKeyStore.ts'
import { fakeSafeStorage } from '../helpers/fakeSafeStorage.ts'

// Every test injects its own encryption; touching the real default fails the test.
vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => {
      throw new Error('the real safeStorage was used')
    },
  },
}))

let directory: string

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'stewardx-linear-key-'))
})

afterEach(async () => {
  await chmod(directory, 0o700).catch(() => {})
  await rm(directory, { recursive: true, force: true })
})

describe('linearKeyStore', () => {
  it('reads not configured when nothing is stored', async () => {
    const encryption = fakeSafeStorage()
    expect(await readLinearKey({ encryption, directory })).toEqual({ kind: 'notConfigured' })
    expect(await linearKeyStatus({ encryption, directory })).toBe('notConfigured')
  })

  it('saves a trimmed key as ciphertext only, and reads it back', async () => {
    const encryption = fakeSafeStorage()
    expect(await saveLinearKey('  Lin_API_Round_Trip \n', { encryption, directory })).toBe(true)

    const bytes = await readFile(join(directory, LINEAR_KEY_FILE))
    expect(bytes.toString('utf8')).not.toContain('Lin_API_Round_Trip')
    expect(encryption.decryptString(bytes)).toBe('Lin_API_Round_Trip')
    expect(await readLinearKey({ encryption, directory })).toEqual({ kind: 'key', key: 'Lin_API_Round_Trip' })
    expect(await linearKeyStatus({ encryption, directory })).toBe('configured')
  })

  it('writes the file with mode 0600 and leaves no temp file behind', async () => {
    const encryption = fakeSafeStorage()
    await saveLinearKey('lin_api_mode', { encryption, directory })
    expect((await stat(join(directory, LINEAR_KEY_FILE))).mode & 0o777).toBe(0o600)
    expect(await readdir(directory)).toEqual([LINEAR_KEY_FILE])
  })

  it('replaces an existing key', async () => {
    const encryption = fakeSafeStorage()
    await saveLinearKey('lin_api_first', { encryption, directory })
    await saveLinearKey('lin_api_second', { encryption, directory })
    expect(await readLinearKey({ encryption, directory })).toEqual({ kind: 'key', key: 'lin_api_second' })
  })

  it('creates the config directory when it does not exist yet', async () => {
    const nested = join(directory, 'config', 'stewardx')
    const encryption = fakeSafeStorage()
    expect(await saveLinearKey('lin_api_nested', { encryption, directory: nested })).toBe(true)
    expect(await readLinearKey({ encryption, directory: nested })).toEqual({ kind: 'key', key: 'lin_api_nested' })
  })

  it('deletes the stored key when saving a blank one', async () => {
    const encryption = fakeSafeStorage()
    await saveLinearKey('lin_api_to_clear', { encryption, directory })
    expect(await saveLinearKey(' \n ', { encryption, directory })).toBe(true)
    expect(await readdir(directory)).toEqual([])
    expect(await readLinearKey({ encryption, directory })).toEqual({ kind: 'notConfigured' })
  })

  it('refuses to save and writes nothing when encryption is not available', async () => {
    const encryption = fakeSafeStorage('fake-enc:', false)
    expect(await saveLinearKey('lin_api_no_plaintext', { encryption, directory })).toBe(false)
    expect(await readdir(directory)).toEqual([])
  })

  it('keeps the old key and returns false when encryptString throws', async () => {
    const encryption = fakeSafeStorage()
    await saveLinearKey('lin_api_kept', { encryption, directory })
    const throwing = { ...encryption, encryptString: () => { throw new Error('boom') } }
    expect(await saveLinearKey('lin_api_new', { encryption: throwing, directory })).toBe(false)
    expect(await readLinearKey({ encryption, directory })).toEqual({ kind: 'key', key: 'lin_api_kept' })
  })

  it('returns false and leaves no temp file when the write fails', async () => {
    const encryption = fakeSafeStorage()
    // The target name is a directory, so the rename fails after the temp file is written.
    await mkdir(join(directory, LINEAR_KEY_FILE, 'occupied'), { recursive: true })
    expect(await saveLinearKey('lin_api_write_fails', { encryption, directory })).toBe(false)
    expect(await readdir(directory)).toEqual([LINEAR_KEY_FILE])
  })

  it('reads denied, not not configured, when encryption is not available for a stored key', async () => {
    await saveLinearKey('lin_api_stored', { encryption: fakeSafeStorage(), directory })
    expect(await readLinearKey({ encryption: fakeSafeStorage('fake-enc:', false), directory })).toEqual({ kind: 'denied' })
  })

  it('does not decrypt a stored key while encryption reports unavailable', async () => {
    const encryption = fakeSafeStorage()
    await saveLinearKey('lin_api_stored', { encryption, directory })
    const decryptString = vi.fn(encryption.decryptString)
    const unavailable = { ...encryption, isEncryptionAvailable: () => false, decryptString }
    expect(await readLinearKey({ encryption: unavailable, directory })).toEqual({ kind: 'denied' })
    expect(decryptString).not.toHaveBeenCalled()
  })

  it('reads denied when isEncryptionAvailable throws for a stored key', async () => {
    const encryption = fakeSafeStorage()
    await saveLinearKey('lin_api_stored', { encryption, directory })
    const throwing = { ...encryption, isEncryptionAvailable: () => { throw new Error('boom') } }
    expect(await readLinearKey({ encryption: throwing, directory })).toEqual({ kind: 'denied' })
  })

  it('reads denied when the stored file cannot be read', async () => {
    await mkdir(join(directory, LINEAR_KEY_FILE))
    expect(await readLinearKey({ encryption: fakeSafeStorage(), directory })).toEqual({ kind: 'denied' })
    expect(await linearKeyStatus({ encryption: fakeSafeStorage(), directory })).toBe('denied')
  })

  it('reads not configured when the stored key decrypts to whitespace', async () => {
    const encryption = fakeSafeStorage()
    await writeFile(join(directory, LINEAR_KEY_FILE), encryption.encryptString('  \n'))
    expect(await readLinearKey({ encryption, directory })).toEqual({ kind: 'notConfigured' })
  })

  // P7-R40: a key saved by one build fails to decrypt in another, and must not look like "no key set".
  it('reads denied when the key was encrypted by a different build', async () => {
    await saveLinearKey('lin_api_dev_build', { encryption: fakeSafeStorage('dev-build:'), directory })
    expect(await readLinearKey({ encryption: fakeSafeStorage('packaged-build:'), directory })).toEqual({ kind: 'denied' })
    expect(await linearKeyStatus({ encryption: fakeSafeStorage('packaged-build:'), directory })).toBe('denied')
  })

  it('deletes a stored key, and treats an absent one as deleted', async () => {
    const encryption = fakeSafeStorage()
    await saveLinearKey('lin_api_delete', { encryption, directory })
    expect(await deleteLinearKey({ encryption, directory })).toBe(true)
    expect(await readdir(directory)).toEqual([])
    expect(await deleteLinearKey({ encryption, directory })).toBe(true)
  })

  it('reports a delete that fails', async () => {
    await mkdir(join(directory, LINEAR_KEY_FILE))
    expect(await deleteLinearKey({ encryption: fakeSafeStorage(), directory })).toBe(false)
  })
})
