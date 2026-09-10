/**
 * Pure path arithmetic for the file browser. Ported from `FilePathFormatter` (survey §5).
 * Paths are plain POSIX strings, not `URL`s, so there is no percent-encoding to decode.
 */

/** Splits into non-empty components, resolving `.` and `..` without touching the filesystem. */
function standardize(path: string): string[] {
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

/**
 * `path`'s components below `root`, joined with `/`. `null` when `path` is not strictly under
 * `root` — including when `path` equals `root` ("the root itself never appears as a row") and
 * the sibling-prefix case (`proj` is not a prefix-match for `project-x`, because comparison is
 * by component, not by string).
 */
export function relativeTo(path: string, root: string): string | null {
  const target = standardize(path)
  const base = standardize(root)
  if (target.length <= base.length) return null
  for (let i = 0; i < base.length; i++) {
    if (target[i] !== base[i]) return null
  }
  return target.slice(base.length).join('/')
}

/** True when `path` is `root` itself or lies strictly under it. */
export function isWithin(path: string, root: string): boolean {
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

/** Copy-path text: absolute returns `path` verbatim; relative falls back to it when not under `root`. */
export function copyText(path: string, root: string, absolute: boolean): string {
  if (absolute) return path
  return relativeTo(path, root) ?? path
}
