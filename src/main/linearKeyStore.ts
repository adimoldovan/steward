import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { safeStorage } from 'electron'
import { classifyLinearKey, linearKeyStatusOf } from '../shared/linearKey.ts'
import type { LinearKeyObservation, LinearKeyReadResult, LinearKeyStatus } from '../shared/linearKey.ts'
import { configDir } from './paths.ts'

/**
 * Linear's API key, encrypted with Electron `safeStorage` (P7-R6). One global file holding only the
 * ciphertext — never `workspaces.json`, since the key is app-wide secret state, not workspace state
 * (§12 trap 12). There is never a plaintext fallback.
 *
 * `readLinearKey` has exactly one caller, `linearLookup.ts`; the settings UI gets `linearKeyStatus`,
 * `saveLinearKey` and `deleteLinearKey`. `test/main/linearKeyIsolation.test.ts` holds that.
 *
 * P7-R40: the Swift shared one Keychain item between Debug and Release builds. `safeStorage`
 * encrypts per app, so a key saved by the dev build fails to decrypt in the packaged one, and that
 * reads as `denied` — the user re-enters it for that build.
 */

export const LINEAR_KEY_FILE = 'linear-api-key'

/** The slice of Electron's `safeStorage` the store uses. */
export interface KeyEncryption {
  isEncryptionAvailable(): boolean
  encryptString(plainText: string): Buffer
  decryptString(encrypted: Buffer): string
}

export interface LinearKeyStoreOptions {
  readonly encryption?: KeyEncryption
  readonly directory?: string
}

function resolved(options: LinearKeyStoreOptions): { encryption: KeyEncryption; directory: string; path: string } {
  const directory = options.directory ?? configDir()
  return { encryption: options.encryption ?? safeStorage, directory, path: join(directory, LINEAR_KEY_FILE) }
}

function isNotFound(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'ENOENT'
}

async function observe(options: LinearKeyStoreOptions): Promise<LinearKeyObservation> {
  const { encryption, path } = resolved(options)
  let ciphertext: Buffer
  try {
    ciphertext = await readFile(path)
  } catch (error) {
    return { readError: isNotFound(error) ? 'notFound' : 'failed', encryptionAvailable: false, plaintext: null }
  }
  let encryptionAvailable = false
  try {
    encryptionAvailable = encryption.isEncryptionAvailable()
  } catch {
    // Unknown is not available.
  }
  if (!encryptionAvailable) return { readError: null, encryptionAvailable, plaintext: null }
  try {
    return { readError: null, encryptionAvailable, plaintext: encryption.decryptString(ciphertext) }
  } catch {
    return { readError: null, encryptionAvailable, plaintext: null }
  }
}

export async function readLinearKey(options: LinearKeyStoreOptions = {}): Promise<LinearKeyReadResult> {
  return classifyLinearKey(await observe(options))
}

export async function linearKeyStatus(options: LinearKeyStoreOptions = {}): Promise<LinearKeyStatus> {
  return linearKeyStatusOf(await readLinearKey(options))
}

/**
 * Whether the store now holds `key`, trimmed with no case change (§12 trap 11). A blank key deletes.
 * Every failure collapses to `false`, as the Swift does.
 */
export async function saveLinearKey(key: string, options: LinearKeyStoreOptions = {}): Promise<boolean> {
  const trimmed = key.trim()
  if (trimmed === '') return deleteLinearKey(options)

  const { encryption, directory, path } = resolved(options)
  let ciphertext: Buffer
  try {
    if (!encryption.isEncryptionAvailable()) return false
    ciphertext = encryption.encryptString(trimmed)
  } catch {
    return false
  }

  // Temp file beside the target, then rename, as `configStore.ts` writes `workspaces.json`.
  const tempPath = join(directory, `.${LINEAR_KEY_FILE}.${process.pid}.${randomUUID()}.tmp`)
  try {
    await mkdir(directory, { recursive: true })
    await writeFile(tempPath, ciphertext, { mode: 0o600 })
    await rename(tempPath, path)
    return true
  } catch {
    await rm(tempPath, { force: true }).catch(() => {})
    return false
  }
}

/** An already-absent key counts as deleted. */
export async function deleteLinearKey(options: LinearKeyStoreOptions = {}): Promise<boolean> {
  try {
    await rm(resolved(options).path)
    return true
  } catch (error) {
    return isNotFound(error)
  }
}
