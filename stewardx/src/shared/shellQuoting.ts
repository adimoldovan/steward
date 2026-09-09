/**
 * Wrap `value` in single quotes for safe use as one shell word, escaping any embedded single
 * quote as `'\''` (close-quote, escaped quote, reopen-quote) — the standard POSIX idiom. Ported
 * from `Steward/Services/ShellQuoting.swift:11-13`.
 */
export function singleQuoted(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'"
}
