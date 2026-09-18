/**
 * Pure path arithmetic for the file browser. Ported from `FilePathFormatter` (survey §5).
 * Paths are plain POSIX strings, not `URL`s, so there is no percent-encoding to decode.
 */

/**
 * Splits into non-empty components, resolving `.` and `..` without touching the filesystem.
 * Exported so callers that need to rebuild a normalized path (not just compare or split off a
 * suffix) — `fileTree.ancestorsToReveal` — standardize a root the same way `relativeTo` does.
 */
export function standardize(path: string): string[] {
  const out: string[] = []
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      out.pop()
      continue
    }
    out.push(part)
  }
  return out
}

function isAbsolute(path: string): boolean {
  return path.startsWith('/')
}

/**
 * `path`'s components below `root`, joined with `/`. `null` when `path` is not strictly under
 * `root` — including when `path` equals `root` ("the root itself never appears as a row"), the
 * sibling-prefix case (`proj` is not a prefix-match for `project-x`, because comparison is by
 * component, not by string), and a relative `path` or `root` (this module only compares
 * standardized *absolute* paths; a relative input can't be located under `root` at all).
 */
export function relativeTo(path: string, root: string): string | null {
  if (!isAbsolute(path) || !isAbsolute(root)) return null
  const target = standardize(path)
  const base = standardize(root)
  if (target.length <= base.length) return null
  for (let i = 0; i < base.length; i++) {
    if (target[i] !== base[i]) return null
  }
  return target.slice(base.length).join('/')
}

/** True when `path` is `root` itself or lies strictly under it. Relative inputs are never within an absolute root. */
export function isWithin(path: string, root: string): boolean {
  if (!isAbsolute(path) || !isAbsolute(root)) return false
  const target = standardize(path)
  const base = standardize(root)
  if (target.length < base.length) return false
  for (let i = 0; i < base.length; i++) {
    if (target[i] !== base[i]) return false
  }
  return true
}

/** The last path component, for row labels. */
export function displayName(path: string): string {
  const components = standardize(path)
  return components[components.length - 1] ?? '/'
}

/** POSIX dirname for an absolute workspace path — used wherever a row needs its parent directory
 * without a filesystem stat: a create target, a drop target. */
export function parentOf(path: string): string {
  const index = path.lastIndexOf('/')
  return index <= 0 ? '/' : path.slice(0, index)
}

/** Copy-path text: absolute returns `path` verbatim; relative falls back to it when not under `root`. */
export function copyText(path: string, root: string, absolute: boolean): string {
  if (absolute) return path
  return relativeTo(path, root) ?? path
}
