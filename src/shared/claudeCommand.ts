import { singleQuoted } from './shellQuoting.ts'

/** A shared-cwd "space" (a plain worktree, or the non-git parent it shares a folder with). */
export interface Space {
  /** The workspace id, used as STEWARDX_SPACE_ID. */
  id: string
  /** Session id from the sidecar, or null when absent/empty/corrupt. */
  liveSessionID: string | null
  /** Path of the hook settings file, or null when installing it failed. */
  settingsPath: string | null
}

/** Filesystem facts `resolveClaudeCommand` needs, so the module stays pure. */
export interface Resolution {
  /** True when a transcript exists for liveSessionID under the encoded cwd. */
  hasTranscript: boolean
  /** True when any transcript exists for this cwd (the --continue test). */
  hasStoredSession: boolean
  /** Used when liveSessionID is null. Injected so tests are deterministic. */
  freshSessionID: string
}

const RESUME_FLAGS = new Set(['--continue', '-c', '--resume', '-r', '--session-id'])

/**
 * The command the claude pane should launch. Ported from
 * `Steward/Terminal/ClaudeSessionStore.swift:114-141` (survey §3). Only ever augments a bare
 * `claude` invocation: the first token must be exactly `claude` and it must not already carry a
 * session/resume flag, so a user's own wrapper or pinned command is returned verbatim.
 *
 * A remote workspace's line would also be declined here, since it opens with the prefix rather than
 * `claude` — but do not read that as the rule. `claudeCommandLine` returns before this call for a
 * remote workspace, because the reason there is its own (`sessions.ts`), and this guard is about
 * wrappers.
 */
export function resolveClaudeCommand(base: string, space: Space | null, resolution: Resolution): string {
  const tokens = base.split(' ').filter((token) => token.length > 0)
  if (tokens[0] !== 'claude') return base
  if (tokens.some((token) => RESUME_FLAGS.has(token))) return base

  if (space === null) {
    return resolution.hasStoredSession ? `${base} --continue` : base
  }

  const idFlag =
    space.liveSessionID !== null
      ? resolution.hasTranscript
        ? `--resume ${singleQuoted(space.liveSessionID)}`
        : `--session-id ${singleQuoted(space.liveSessionID)}`
      : `--session-id ${singleQuoted(resolution.freshSessionID)}`
  const settings = space.settingsPath !== null ? ` --settings ${singleQuoted(space.settingsPath)}` : ''
  return `STEWARDX_SPACE_ID=${singleQuoted(space.id)} ${base}${settings} ${idFlag}`
}

/**
 * Claude Code's project-directory encoding: replace every character that isn't an ASCII letter
 * or digit with `-`, one character at a time, with no run collapsing
 * (`Steward/Terminal/ClaudeSessionStore.swift:31-33`). `/Users/adi/.claude` becomes
 * `-Users-adi--claude`.
 */
export function encodeProjectPath(path: string): string {
  return path.replace(/[^A-Za-z0-9]/gu, '-')
}
