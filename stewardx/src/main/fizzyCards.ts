import { decodeFizzyCardsResult, fizzyCardListCommand } from '../shared/fizzyCard.ts'
import type { FizzyReadResult } from '../shared/fizzyCard.ts'
import { CLI_TIMEOUT_MS, runCli } from './cli.ts'
import type { RunCliOptions } from './cli.ts'

/**
 * The thin reader half of `FizzyCardsReader` (survey §1) — `fizzyCardListCommand`/
 * `decodeFizzyCardsResult` do the real work in `src/shared/fizzyCard.ts`; this just spawns
 * `fizzy card list --board <id>` and hands the result to the parser. `cwd` is required (P7-R30):
 * a per-project `.fizzy.yaml` account context is honoured from it.
 */
export async function readFizzyCards(
  boardId: string,
  cwd: string,
  fizzy = 'fizzy',
  options: RunCliOptions = {},
): Promise<FizzyReadResult> {
  const result = await runCli(fizzyCardListCommand(boardId, fizzy), cwd, options)
  return decodeFizzyCardsResult(result, options.timeoutMs ?? CLI_TIMEOUT_MS)
}
