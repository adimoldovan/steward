import { singleQuoted } from './shellQuoting.ts'

/** A shared-cwd "space" (a plain worktree, or the non-git parent it shares a folder with). */
export interface Space {
  /** The workspace id, used as STEWARD_SPACE_ID. */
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
  /** The `--continue` test: a transcript exists for this cwd — or, for a wrapped or remote command
   * whose store cannot be read from here, the reader has typed into a claude pane of this workspace
   * that ran the line. */
  hasStoredSession: boolean
  /** A plain worktree, or a workspace one shares its folder with — coarser than the name, since a
   * plain worktree rooted at a sub-folder shares its cwd with nobody. Only read for a wrapped
   * command, which cannot be pinned: `--continue` in a shared folder would resume whichever pane
   * there ran last. */
  sharedCwd: boolean
  /** Used when liveSessionID is null. Injected so tests are deterministic. */
  freshSessionID: string
}

/** What a workspace with no command of its own runs, unless the app-wide setting names something else. */
export const DEFAULT_CLAUDE_COMMAND = 'claude'

const RESUME_FLAGS = new Set(['--continue', '-c', '--resume', '-r', '--session-id'])
/** `FOO=bar claude` runs claude itself; `sv claude` runs it under a wrapper. */
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u

/** The command's words, with any leading `NAME=value` assignments dropped. */
function words(base: string): string[] {
  const tokens = base.split(' ').filter((token) => token.length > 0)
  let start = 0
  while (start < tokens.length && ENV_ASSIGNMENT.test(tokens[start]!)) start += 1
  return tokens.slice(start)
}

/**
 * Whether the command runs Claude itself, as this account: its first word, after any `NAME=value`, is
 * `claude` or a path to it. Fail-closed where `isWrapped` is not: a wrapper that names Claude by path
 * (`sv /opt/homebrew/bin/claude`) or not at all reads `false` here.
 */
export function runsClaudeDirectly(base: string): boolean {
  return words(base)[0]?.split('/').pop() === 'claude'
}

/**
 * Whether `claude` runs under a wrapper — `sv claude`, and anything else that takes it as an
 * argument. A wrapper is the sandbox case: Claude runs as another account, whose transcript store
 * and config directory this process cannot read, so nothing that needs them (the pin, the hook,
 * `--settings`) can work. Only `--continue` is offered, and it goes after `--`.
 *
 * That separator is what limits which wrappers this serves: one that forwards what follows `--` to
 * the command it runs (`sv claude -- --continue`). An exec-style wrapper that does not eat the
 * separator — `nice claude`, `env claude` — hands `--continue` to Claude as a *prompt*, which
 * starts a fresh conversation and sends it that text instead of failing. Writing such a command out
 * on the workspace is no escape, since it resolves through this same function: the only way to opt
 * out is a resume flag written by hand (`nice claude --continue`).
 */
export function isWrapped(base: string): boolean {
  const tokens = words(base)
  return tokens[0] !== 'claude' && tokens.includes('claude')
}

/**
 * The command the claude pane should launch. Ported from
 * `Steward/Terminal/ClaudeSessionStore.swift:114-141`. A command that names no `claude` at all, or
 * that already carries a session/resume flag, is returned verbatim — the user's own line wins.
 *
 * A remote workspace passes only the body that runs in the VM, never the prefixed line: its
 * bridge-less fallback (`orb -m dev-vm claude`) reads here as an ordinary wrapped command.
 */
export function resolveClaudeCommand(base: string, space: Space | null, resolution: Resolution): string {
  const tokens = words(base)
  const claudeAt = tokens.indexOf('claude')
  if (claudeAt === -1) return base
  // From the `claude` token on, never before it: `-c` and `-r` are the wrapper's own flags there
  // (`sv -r claude` rebuilds the sandbox), and reading one as a resume flag would leave that
  // workspace never continuing, with nothing said.
  if (tokens.slice(claudeAt).some((token) => RESUME_FLAGS.has(token))) return base

  if (isWrapped(base)) {
    if (resolution.sharedCwd || !resolution.hasStoredSession) return base
    return tokens.includes('--') ? `${base} --continue` : `${base} -- --continue`
  }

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
  return `STEWARD_SPACE_ID=${singleQuoted(space.id)} ${base}${settings} ${idFlag}`
}

/**
 * Claude Code's project-directory encoding: replace every character that isn't an ASCII letter
 * or digit with `-`, one character at a time, with no run collapsing
 * (`Steward/Terminal/ClaudeSessionStore.swift:31-33`). `/Users/me/.claude` becomes
 * `-Users-me--claude`.
 */
export function encodeProjectPath(path: string): string {
  return path.replace(/[^A-Za-z0-9]/gu, '-')
}
