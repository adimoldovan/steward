/**
 * The Claude commands Steward types and submits by itself: `issue` and `pullRequest` in a worktree
 * that an "Implement" or "Review" menu item creates, `handover` in a worktree an agent handed over.
 * App-wide, set in Steward Settings, kept in `start-commands.json`.
 */
export interface StartCommands {
  readonly issue: string
  readonly pullRequest: string
  readonly handover: string
}

export const DEFAULT_START_COMMANDS: StartCommands = {
  issue: '/implement',
  pullRequest: '/code-review',
  handover: '/handover-pickup',
}

/** What the handover field holds when a handed-over worktree's Claude is to be sent nothing. */
export const HANDOVER_OFF = 'off'

/** Trimmed, with a missing or non-string field read as blank — which `startCommand` reads as the default. */
export function decodeStartCommands(value: unknown): StartCommands {
  const field = (key: keyof StartCommands): string => {
    const raw = typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined
    return typeof raw === 'string' ? raw.trim() : ''
  }
  return { issue: field('issue'), pullRequest: field('pullRequest'), handover: field('handover') }
}

/** The command to send: the stored one, or its default when blank. */
export function startCommand(commands: StartCommands, key: keyof StartCommands): string {
  return commands[key] === '' ? DEFAULT_START_COMMANDS[key] : commands[key]
}

/** The command a handed-over worktree's Claude gets, or `null` when the setting turns the pickup off. */
export function handoverCommand(commands: StartCommands): string | null {
  return commands.handover.toLowerCase() === HANDOVER_OFF ? null : startCommand(commands, 'handover')
}

/**
 * The issue id the command gets, in the `g-` / `f-` / `s-` form the issue skills read: `issue-gh-34`
 * is `g-34`, `card-fz-113` is `f-113`, and a Steward task's `task-s-12` is `s-12`. Any other name
 * answers `null`. The id is built from the name, not
 * taken from the renderer, because it is typed into Claude and submitted.
 */
export function issueIDForWorktree(worktreeName: string): string | null {
  const match = /^(issue-gh|card-fz|task-s)-(\d+)$/.exec(worktreeName)
  if (match === null) return null
  return `${{ 'issue-gh': 'g', 'card-fz': 'f', 'task-s': 's' }[match[1]!]}-${match[2]}`
}
