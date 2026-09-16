import { workspaceCommandLine } from '../shared/worktreePullRequest.ts'
import { ciViewCommand, classifyCIPoll, type CIPollItem, type WorktreeCIPoll } from '../shared/worktreeCIStatus.ts'
import { runCli } from './cli.ts'
import type { RunCliOptions } from './cli.ts'

export async function readCIPoll(item: CIPollItem, options: RunCliOptions = {}): Promise<WorktreeCIPoll | null> {
  const line = workspaceCommandLine(ciViewCommand(item.number, item.gh), item.remoteCommand, item.path)
  return classifyCIPoll(await runCli(line, item.path, options))
}
