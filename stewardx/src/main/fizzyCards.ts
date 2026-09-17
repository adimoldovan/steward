import { decodeFizzyCardsResult, fizzyCardListCommand } from '../shared/fizzyCard.ts'
import type { FizzyReadResult } from '../shared/fizzyCard.ts'
import { CLI_TIMEOUT_MS, runCli } from './cli.ts'
import type { RunCliOptions } from './cli.ts'
import { workspaceCommandLine } from '../shared/worktreePullRequest.ts'

/**
 * The thin reader half of `FizzyCardsReader` (survey §1) — `fizzyCardListCommand`/
 * `decodeFizzyCardsResult` do the real work in `src/shared/fizzyCard.ts`; this just spawns
 * `fizzy card list --board <id>` and hands the result to the parser. `cwd` is required (P7-R35):
 * a per-project `.fizzy.yaml` account context is honoured from it. A remote workspace's prefix runs
 * the call in its VM, rooted at `cwd`'s VM path.
 */
export async function readFizzyCards(
  boardId: string,
  cwd: string,
  fizzy = 'fizzy',
  options: RunCliOptions = {},
  remoteCommand: string | null = null,
): Promise<FizzyReadResult> {
  const result = await runCli(workspaceCommandLine(fizzyCardListCommand(boardId, fizzy), remoteCommand, cwd), cwd, options)
  return decodeFizzyCardsResult(result, options.timeoutMs ?? CLI_TIMEOUT_MS)
}
