/**
 * Pure half of the file browser's create/rename/trash actions. Ported from `FileOperations.swift`'s
 * `nameValidationError` and its two outcome enums (survey §6e) — everything here is disk-free so it
 * can run in either process and in a test with no filesystem at all.
 */

export type CreateOutcome = { readonly kind: 'created'; readonly path: string } | { readonly kind: 'failed'; readonly message: string }

/**
 * No `unchanged` case: "creating always either makes the entry or fails" (`FileOperations.swift:22-23`).
 */
export type RenameOutcome =
  | { readonly kind: 'renamed'; readonly path: string }
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'failed'; readonly message: string }

/**
 * A move always changes the parent directory, so — unlike `RenameOutcome` — there is no
 * case-only exception to make room for; `unchanged` covers only a drop back onto the entry's own
 * current folder.
 */
export type MoveOutcome =
  | { readonly kind: 'moved'; readonly path: string }
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'failed'; readonly message: string }

/**
 * Trims, then checks in order: empty, contains `/`, is `.` or `..`. Deliberately does **not**
 * reject `:`, a NUL byte, or a leading `.` — hidden files are allowed, and only a single path
 * component is refused (a rename can't relocate the file).
 */
export function nameValidationError(name: string): string | null {
  const trimmed = name.trim()
  if (trimmed === '') return 'Enter a name.'
  if (trimmed.includes('/')) return 'A name can’t contain “/”.'
  if (trimmed === '.' || trimmed === '..') return `“${trimmed}” isn’t a valid name.`
  return null
}
