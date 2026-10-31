export interface WorktreeLabelsInput {
  pullRequestNumber?: number | null
  pullRequestTitle?: string | null
  pullRequestAuthor?: string | null
  branch: string | null
  directory: string
}

export interface WorktreeLabels {
  pullRequest: string | null
  pullRequestTitle: string | null
  primary: string
  secondary: string | null
  pullRequestAuthor: string | null
}

/** A trimmed non-empty string, or null. */
function cleaned(text: string | null | undefined): string | null {
  const trimmed = text?.trim() ?? ''
  return trimmed === '' ? null : trimmed
}

/** Ported from `WorktreeLabels`. */
export function worktreeLabels(input: WorktreeLabelsInput): WorktreeLabels {
  const pullRequestNumber = input.pullRequestNumber ?? null
  const pullRequest = pullRequestNumber === null ? null : `#${pullRequestNumber}`
  const pullRequestTitle = pullRequestNumber === null ? null : cleaned(input.pullRequestTitle)
  const primary = input.branch ?? input.directory
  const secondary =
    input.branch !== null && input.branch !== input.directory ? input.directory : null

  const pullRequestAuthor = pullRequestNumber === null ? null : cleaned(input.pullRequestAuthor)

  return { pullRequest, pullRequestTitle, primary, secondary, pullRequestAuthor }
}
