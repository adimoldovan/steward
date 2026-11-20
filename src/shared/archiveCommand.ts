import { singleQuoted } from './shellQuoting.ts'
import { workspaceCommandLine } from './worktreePullRequest.ts'

/** Long enough for a container stack to stop. */
export const ARCHIVE_COMMAND_TIMEOUT_MS = 120_000

/**
 * The line that runs a worktree's archive command where its panes run: on the Mac, or in the VM.
 * The remote line ends in `exec <command>`, which would run only the first simple command of a
 * compound one such as `a && b`. A shell of its own keeps the whole line, and inside the VM.
 */
export function archiveCommandLine(command: string, remote: string | null, expandedPath: string): string {
  return remote === null ? command : workspaceCommandLine(`sh -c ${singleQuoted(command)}`, remote, expandedPath)
}

/** The run's outcome as `runCli` reports it. */
export interface ArchiveCommandOutcome {
  readonly status: number | null
  readonly timedOut: boolean
  readonly stderr: string
  readonly stdout: string
}

/** `null` for a clean exit, else the message to report, with the last lines of output. */
export function archiveFailureMessage(worktreeName: string, outcome: ArchiveCommandOutcome): string | null {
  if (outcome.status === 0) return null
  const reason = outcome.timedOut
    ? `still running after ${ARCHIVE_COMMAND_TIMEOUT_MS / 1000} seconds`
    : outcome.status === null
      ? "didn't start"
      : `exit ${outcome.status}`
  const detail = (outcome.stderr.trim() || outcome.stdout.trim()).split('\n').slice(-3).join('\n')
  const message = `The archive command for ${worktreeName} failed (${reason}).`
  return detail === '' ? message : `${message}\n${detail}`
}
