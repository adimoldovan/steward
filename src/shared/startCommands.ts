/**
 * The Claude commands sent to a worktree that an issue's or a pull request's "Implement" or "Review"
 * menu item creates. App-wide, set in StewardX Settings, kept in `start-commands.json`.
 */
export interface StartCommands {
  readonly issue: string
  readonly pullRequest: string
}

export const DEFAULT_START_COMMANDS: StartCommands = {
  issue: '/implement-and-review-fix-loop',
  pullRequest: '/read-only-review',
}

/** Trimmed, with a missing or non-string field read as blank — which `startCommand` reads as the default. */
export function decodeStartCommands(value: unknown): StartCommands {
  const field = (key: keyof StartCommands): string => {
    const raw = typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined
    return typeof raw === 'string' ? raw.trim() : ''
  }
  return { issue: field('issue'), pullRequest: field('pullRequest') }
}

/** The command to send: the stored one, or its default when blank. */
export function startCommand(commands: StartCommands, key: keyof StartCommands): string {
  return commands[key] === '' ? DEFAULT_START_COMMANDS[key] : commands[key]
}

/**
 * The issue id the command gets, in the `g-` / `f-` form the issue skills read: `issue-gh-34` is
 * `g-34`, `card-fz-113` is `f-113`. Any other name answers `null`. The id is built from the name, not
 * taken from the renderer, because it is typed into Claude and submitted.
 */
export function issueIDForWorktree(worktreeName: string): string | null {
  const match = /^(issue-gh|card-fz)-(\d+)$/.exec(worktreeName)
  if (match === null) return null
  return `${match[1] === 'issue-gh' ? 'g' : 'f'}-${match[2]}`
}
