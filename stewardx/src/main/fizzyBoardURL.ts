import { fizzyBoardShowCommand, parseFizzyBoardURL } from '../shared/fizzyBoardURL.ts'
import { runCli } from './cli.ts'
import type { RunCliOptions } from './cli.ts'
import { workspaceCommandLine } from '../shared/worktreePullRequest.ts'

/**
 * The thin reader half of `FizzyBoardURL.read` (survey §1, §3) — `fizzyBoardShowCommand`/
 * `parseFizzyBoardURL` do the real work in `src/shared/fizzyBoardURL.ts`; this just spawns
 * `fizzy board show <id>` and hands stdout to the parser, which collapses `success: false` and
 * malformed bytes to `null`.
 *
 * A launch failure lands on `null` anyway, since stdout is empty — but a timed-out
 * run can have captured a complete, valid envelope on stdout before the kill, and the parser alone
 * can't tell that apart from a clean run. Survey §3: any non-completed run is `nil`, whatever bytes
 * it produced, so timeout/launch-failure is checked here, before the parse, not left to the parser.
 */
export async function readFizzyBoardURL(
  boardId: string,
  cwd: string,
  fizzy = 'fizzy',
  options: RunCliOptions = {},
  remoteCommand: string | null = null,
): Promise<string | null> {
  const result = await runCli(workspaceCommandLine(fizzyBoardShowCommand(boardId, fizzy), remoteCommand, cwd), cwd, options)
  if (result.timedOut || result.status === null) return null
  return parseFizzyBoardURL(result.stdout)
}
