import { isValid as isValidWorktreeName } from './worktreeName.ts'

/**
 * Port of `LinearWorktreeName.derive` (survey §7). Linear's suggested branch name carries a
 * `<user>/` prefix that must be stripped so the result is legal as both a git branch and a
 * single-component folder (`WorktreeName.isValid`, imported rather than reimplemented — §12 trap 7).
 *
 * Steps, in order: take the *last* `/`-segment unconditionally, even with no slash present (§12
 * trap 6 — the "last segment" of a slash-free string is the whole string). Empty segments (from a
 * leading/trailing/doubled `/`) are dropped, matching Swift's `split(separator:)` default. If that
 * segment is a valid worktree name, return it as-is — no further case change. Otherwise fall back to
 * the identifier, trimmed and **lower-cased** (§12 trap 11 — the id's own normalization upper-cases;
 * this is a separate rule, not shared).
 */
export function deriveLinearWorktreeName(branchName: string | null | undefined, identifier: string): string {
  if (branchName !== null && branchName !== undefined) {
    const segments = branchName.split('/').filter((segment) => segment !== '')
    const lastSegment = segments.length > 0 ? segments[segments.length - 1]! : ''
    if (isValidWorktreeName(lastSegment)) return lastSegment
  }
  return identifier.trim().toLowerCase()
}
