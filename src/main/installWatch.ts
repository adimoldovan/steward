import { statSync } from 'node:fs'

/**
 * `npm run install:app` deletes the bundle and copies a new one in its place, so a file in it
 * keeps its path and gets a new inode. `path` must be a real file, not one inside an `.asar`,
 * whose stat Electron fakes. Returns a check that is true once the file at `path` is no
 * longer the one this process started from. A path that cannot be read, at the start or mid-copy,
 * reads as unchanged.
 */
export function installChanged(path: string): () => boolean {
  const stamp = (): string | null => {
    try {
      const { ino, mtimeMs } = statSync(path)
      return `${ino}:${mtimeMs}`
    } catch {
      return null
    }
  }
  const first = stamp()
  return () => {
    const now = stamp()
    return first !== null && now !== null && now !== first
  }
}
