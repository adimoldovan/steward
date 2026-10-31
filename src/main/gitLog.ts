import { attributedToOptions, runGit } from './git.ts'
import { EMPTY_LOG, LOG_FORMAT, isCommitHash, parseGitLog, type GitLog } from '../shared/gitLog.ts'
import { parseNameStatus, type GitFileStatus } from '../shared/gitStatus.ts'

/** Tried in this order when the clone recorded no `origin/HEAD`. */
const BASE_CANDIDATES = ['refs/remotes/origin/main', 'refs/remotes/origin/master', 'refs/heads/main', 'refs/heads/master']

function shortName(ref: string): string {
  return ref.replace(/^refs\/(remotes|heads)\//, '')
}

/**
 * The branch's history, newest first, each commit marked pushed or not and branch-only or not.
 * Every call here exits 0 on the normal paths (unborn branch, detached HEAD, no or deleted
 * upstream, no base branch), since each failed run is an error entry in the Activity log — hence `for-each-ref`,
 * which exits 0 when nothing matches, where `rev-parse` would not.
 */
export async function readGitLog(repo: string, workspaceRoot: string, limit: number): Promise<GitLog> {
  const options = attributedToOptions(repo, workspaceRoot)
  const run = async (args: string[]): Promise<string | null> => {
    const result = await runGit(args, repo, options)
    return result.status === 0 ? result.stdout.toString('utf8') : null
  }

  const branch = ((await run(['branch', '--show-current'])) ?? '').trim()
  const branchRef = branch === '' ? '' : `refs/heads/${branch}`
  // for-each-ref matches by prefix up to a `/` (an unborn `feat` also returns `feat/x`), so each
  // line is looked up by its exact refname.
  const listed = await run([
    'for-each-ref',
    '--format=%(refname)%00%(upstream)%00%(upstream:short)%00%(symref)%00%(objectname)',
    ...(branchRef === '' ? [] : [branchRef]),
    'refs/remotes/origin/HEAD',
    ...BASE_CANDIDATES,
  ])
  const refs = new Map<string, string[]>()
  for (const line of (listed ?? '').split('\n')) {
    const fields = line.split('\0')
    if (fields[0] !== undefined && fields[0] !== '') refs.set(fields[0], fields)
  }
  let upstreamRef = ''
  let upstreamName = ''
  if (branchRef !== '') {
    const fields = refs.get(branchRef)
    if (fields === undefined) return EMPTY_LOG
    ;[, upstreamRef = '', upstreamName = ''] = fields
  }
  const upstreamTip = upstreamRef.startsWith('refs/') ? ((await run(['for-each-ref', '--format=%(objectname)', upstreamRef])) ?? '').trim() : ''
  const upstreamExists = upstreamTip !== ''

  // The recorded target is taken whole even when it is none of the usual names. Only a target
  // under `refs/` is, so nothing written into `.git` by hand can put an option into later argv.
  const recorded = refs.get('refs/remotes/origin/HEAD')
  const recordedTarget = recorded?.[3] ?? ''
  const baseRef = recordedTarget.startsWith('refs/') ? recordedTarget : (BASE_CANDIDATES.find((ref) => refs.has(ref)) ?? '')
  const baseTip = baseRef === '' ? '' : ((recordedTarget === baseRef ? recorded?.[4] : refs.get(baseRef)?.[4]) ?? '')
  // On the base branch itself, or its local copy, nothing is branch-only. A feature branch that
  // merely tracks the base (`git switch -c feat origin/main`) still gets one.
  const onBase = baseRef === branchRef || shortName(baseRef) === `origin/${branch}`
  const base = baseTip !== '' && !onBase ? { name: shortName(baseRef), hash: baseTip } : null

  const logResult = await runGit(
    ['log', '-z', `--format=${LOG_FORMAT}`, '--decorate=short', '--decorate-refs=refs/tags/', '--no-show-signature', `--max-count=${limit + 1}`, 'HEAD', '--'],
    repo,
    options,
  )
  if (logResult.status !== 0) return EMPTY_LOG
  const parsed = parseGitLog(logResult.stdout).filter((c) => isCommitHash(c.hash))
  const hasMore = parsed.length > limit
  const page = parsed.slice(0, limit)

  const revList = async (not: string[]): Promise<Set<string>> => {
    const out = await run(['rev-list', `--max-count=${limit + 1}`, 'HEAD', '--not', ...not, '--'])
    return new Set((out ?? '').split('\n').filter((hash) => hash !== ''))
  }
  const unpushed = branch === '' ? new Set<string>() : await revList(upstreamExists ? [upstreamRef] : ['--remotes'])
  const branchOnly = base === null ? new Set<string>() : await revList([baseRef])

  const upstream = upstreamExists && page.some((c) => c.hash === upstreamTip) ? { name: upstreamName, hash: upstreamTip } : null
  return {
    commits: page.map((c) => ({ ...c, pushed: !unpushed.has(c.hash), branchOnly: branchOnly.has(c.hash) })),
    hasMore,
    upstream,
    base,
  }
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
