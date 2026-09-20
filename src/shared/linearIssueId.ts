/**
 * Port of `LinearIssueID`. Pure grammar check, no I/O — gates the New Worktree sheet's
 * "Look Up"/"Create" buttons and, separately, is the id sent in the GraphQL request and echoed
 * into the "not found" message.
 */

/** `[0-9]`, not `\d` — Swift regex's `\d` is Unicode-aware and would accept e.g. Arabic-Indic digits. */
const LINEAR_ISSUE_ID_PATTERN = /^[A-Z0-9]+-[0-9]+$/

/** Trim + upper-case. Distinct from `linearWorktreeName`'s trim + lower-case fallback — no shared "normalize" helper. */
export function normalized(identifier: string): string {
  return identifier.trim().toUpperCase()
}

/** Whole-string match of one-or-more alphanumerics, a literal hyphen, one-or-more digits, against the normalized identifier. */
export function isValid(identifier: string): boolean {
  return LINEAR_ISSUE_ID_PATTERN.test(normalized(identifier))
}
