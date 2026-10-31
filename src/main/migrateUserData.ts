import { existsSync, renameSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

/**
 * Moves the Chromium profile the app kept under its old name, StewardX, to the folder the current
 * name resolves to. It must run before `ready`, while nothing holds the profile open. A failure
 * leaves the old folder where it was and the app starts on a fresh profile.
 *
 * Cookies and `safeStorage` secrets do not come across in a readable form: Chromium encrypts them
 * with a keychain item named after the app, and the new name has a new item.
 */
export function migrateUserData(userData: string): void {
  const oldName = basename(userData).replace(/^Steward\b/, 'StewardX')
  const old = join(dirname(userData), oldName)
  if (old === userData || !existsSync(old)) return
  try {
    // `getPath` has already made an empty folder here; rename replaces an empty one and fails on a used one.
    renameSync(old, userData)
    const partitions = join(userData, 'Partitions')
    if (existsSync(join(partitions, 'stewardx-browser'))) {
      renameSync(join(partitions, 'stewardx-browser'), join(partitions, 'steward-browser'))
    }
  } catch {
    // A fresh profile is the fallback.
  }
}
