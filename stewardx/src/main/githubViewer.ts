import { parseViewerLogin, viewerCommand } from '../shared/githubViewer.ts'
import { runCli } from './cli.ts'
import type { RunCliOptions } from './cli.ts'

/**
 * The thin reader half of `GitHubViewerReader` (survey §4) — `viewerCommand`/`parseViewerLogin` do
 * the real work in `src/shared/githubViewer.ts`; this just spawns `gh api user` and hands the result
 * to the parser. `cwd` is required (P7-R30): `gh` resolves the repo from it, and an omitted `cwd`
 * would silently ask about whatever repo the app happens to be sitting in.
 */
export async function readGitHubViewerLogin(cwd: string, gh = 'gh', options: RunCliOptions = {}): Promise<string | null> {
  const result = await runCli(viewerCommand(gh), cwd, options)
  return parseViewerLogin(result)
}
