import { attributedToOptions, runGit } from './git.ts'
import { EMPTY_LOG, LOG_FORMAT, isCommitHash, parseGitLog, type GitLog } from '../shared/gitLog.ts'
import { parseNameStatus, type GitFileStatus } from '../shared/gitStatus.ts'

/**
 * The branch's history, newest first, each commit marked pushed or not. Every call here exits 0 on
 * the normal paths (unborn branch, detached HEAD, no or deleted upstream), since each failed run is
 * a red Activity row — hence `for-each-ref`, which exits 0 when nothing matches, where `rev-parse`
 * would not.
 */
export async function readGitLog(repo: string, workspaceRoot: string, limit: number): Promise<GitLog> {
  const options = attributedToOptions(repo, workspaceRoot)
  const run = async (args: string[]): Promise<string | null> => {
    const result = await runGit(args, repo, options)
    return result.status === 0 ? result.stdout.toString('utf8') : null
  }

  const branch = ((await run(['branch', '--show-current'])) ?? '').trim()
  let upstreamRef = ''
  let upstreamName = ''
  if (branch !== '') {
    const ref = await run(['for-each-ref', '--format=%(refname)%00%(upstream)%00%(upstream:short)', `refs/heads/${branch}`])
    // for-each-ref matches by prefix up to a `/`, so an unborn `feat` also returns `feat/x`.
    const line = (ref ?? '').split('\n').find((l) => l.split('\0')[0] === `refs/heads/${branch}`)
    if (line === undefined) return EMPTY_LOG
    ;[, upstreamRef = '', upstreamName = ''] = line.split('\0')
  }
  const upstreamTip = upstreamRef.startsWith('refs/') ? ((await run(['for-each-ref', '--format=%(objectname)', upstreamRef])) ?? '').trim() : ''
  const upstreamExists = upstreamTip !== ''

  const logResult = await runGit(['log', '-z', `--format=${LOG_FORMAT}`, '--no-show-signature', `--max-count=${limit + 1}`, 'HEAD', '--'], repo, options)
  if (logResult.status !== 0) return EMPTY_LOG
  const parsed = parseGitLog(logResult.stdout).filter((c) => isCommitHash(c.hash))
  const hasMore = parsed.length > limit
  const page = parsed.slice(0, limit)

  const unpushed = new Set<string>()
  if (branch !== '') {
    const range = upstreamExists ? ['--not', upstreamRef] : ['--not', '--remotes']
    const out = await run(['rev-list', `--max-count=${limit + 1}`, 'HEAD', ...range, '--'])
    for (const hash of (out ?? '').split('\n')) if (hash !== '') unpushed.add(hash)
  }

  let upstream: GitLog['upstream'] = null
  if (upstreamExists) {
    if (page.some((c) => c.hash === upstreamTip)) upstream = { name: upstreamName, hash: upstreamTip }
  }
  return { commits: page.map((c) => ({ ...c, pushed: !unpushed.has(c.hash) })), hasMore, upstream }
}

/** The files one commit changed (a merge against its first parent), or `null` when git fails. diff-tree is plumbing, so user config like `log.showRoot` cannot change it; it ignores `--first-parent` but honours `--diff-merges=first-parent`. */
export async function readCommitFiles(repo: string, workspaceRoot: string, commit: string): Promise<GitFileStatus[] | null> {
  if (!isCommitHash(commit)) return null
  const result = await runGit(
    ['diff-tree', '-r', '-z', '-M', '--name-status', '--no-commit-id', '--root', '--diff-merges=first-parent', commit, '--'],
    repo,
    attributedToOptions(repo, workspaceRoot),
  )
  return result.status === 0 ? parseNameStatus(result.stdout) : null
}
