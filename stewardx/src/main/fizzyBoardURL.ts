import { fizzyBoardShowCommand, parseFizzyBoardURL } from '../shared/fizzyBoardURL.ts'
import { runCli } from './cli.ts'
import type { RunCliOptions } from './cli.ts'

/**
 * The thin reader half of `FizzyBoardURL.read` (survey §1, §3) — `fizzyBoardShowCommand`/
 * `parseFizzyBoardURL` do the real work in `src/shared/fizzyBoardURL.ts`; this just spawns
 * `fizzy board show <id>` and hands stdout to the parser, which already collapses every failure
 * (launch, timeout, `success: false`, malformed bytes) to `null`.
 */
export async function readFizzyBoardURL(boardId: string, cwd: string, fizzy = 'fizzy', options: RunCliOptions = {}): Promise<string | null> {
  const result = await runCli(fizzyBoardShowCommand(boardId, fizzy), cwd, options)
  return parseFizzyBoardURL(result.stdout)
}
