import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { attributedToOptions, gitFailureMessage, runGit } from './git.ts'
import { readCommitFiles } from './gitLog.ts'
import { MAX_EDITABLE_BYTES } from '../shared/fileTree.ts'
import type { DiffSide, GitDiffResult } from '../shared/gitDiff.ts'
import type { GitFileStatus } from '../shared/gitStatus.ts'

/**
 * Builds the two full texts Monaco's diff editor is handed for one changed-files row. Runs
 * entirely in the repository root, never the workspace root (the same
 * asymmetry `git:stage`/`git:unstage`/`git:discard` already follow) — a caller passing a workspace
 * root here would read the wrong file whenever the workspace is a subdirectory of a larger repo.
 *
 * Takes the whole `status` rather than a path, as `gitWrite.ts`'s `discard` does, for the same reason:
 * `status.originalPath` is the only source of a rename's original path (git status pathspec-scoped
 * to just the new name loses it — verified on this machine, `git status -- b.txt` on a renamed
 * `a.txt` reports a plain `A`, not `R`), so there is no way to rebuild the case from `path` and
 * `side` alone.
 */
export async function buildDiff(
  status: GitFileStatus,
  side: DiffSide,
  repo: string,
  workspaceRoot: string = repo,
): Promise<GitDiffResult> {
  const plan = planFor(status, side === 'staged')

  const numstat = await runGit(plan.numstatArgs, repo, attributedToOptions(repo, workspaceRoot))
  // 128 (a rev:path side that doesn't resolve — e.g. a stale rename whose recorded originalPath no
  // longer exists in HEAD) is handed straight to the side reads below rather than treated as a
  // failure here, so it lands on the same "missing on a side is empty, not an error" rule every
  // `git show` 128 already follows. Binary detection only matters when both blobs actually exist,
  // so skipping it in this case loses nothing.
  if (numstat.status !== 128) {
    const noIndex = plan.numstatArgs.includes('--no-index')
    // `--no-index` reports 1 (not 0) whenever the two sides differ, which is the common case here —
    // only 2+ is a real failure. Every other numstat invocation below is an ordinary `git diff`,
    // which exits 0 regardless of whether it found differences.
    const numstatOk = noIndex ? numstat.status === 0 || numstat.status === 1 : numstat.status === 0
    if (!numstatOk) {
      return { kind: 'error', message: gitFailureMessage(numstat, 'Could not read diff') ?? 'Could not read diff.' }
    }
    if (numstat.stdout.toString('utf8').startsWith('-\t-')) return { kind: 'binary' }
  }

  const [original, modified] = await Promise.all([
    readSide(plan.original, repo, workspaceRoot),
    readSide(plan.modified, repo, workspaceRoot),
  ])
  for (const side of [original, modified]) {
    if (side.kind === 'error') return { kind: 'error', message: side.message }
    if (side.kind === 'tooLarge') return { kind: 'tooLarge' }
  }

  const originalText = toText(original)
  const modifiedText = toText(modified)
  if (originalText === modifiedText) return { kind: 'empty' }

  return {
    kind: 'diff',
    original: { title: plan.original.title, text: originalText },
    modified: { title: plan.modified.title, text: modifiedText },
  }
}

/**
 * The two texts for one file in one commit (a merge against its first parent). The numstat is
 * plumbing `diff-tree`, so user config such as `log.showRoot` cannot change it; the side that does not
 * exist (root commit or added file on the left, deleted file on the right) is never read, since `git show` would exit 128.
 */
export async function buildCommitDiff(
  commit: string,
  path: string,
  repo: string,
  workspaceRoot: string = repo,
): Promise<GitDiffResult> {
  const files = await readCommitFiles(repo, workspaceRoot, commit)
  if (files === null) return { kind: 'error', message: 'Could not read diff: git failed to list the commit\'s files.' }
  const entry = files.find((f) => f.path === path)
  if (entry === undefined) return { kind: 'empty' }

  const options = attributedToOptions(repo, workspaceRoot)
  const pathspec = entry.originalPath === null ? [path] : [entry.originalPath, path]
  const numstat = await runGit(
    ['diff-tree', '--numstat', '-r', '-M', '--no-commit-id', '--root', '--diff-merges=first-parent', commit, '--', ...pathspec],
    repo,
    options,
  )
  if (numstat.status !== 0) {
    return { kind: 'error', message: gitFailureMessage(numstat, 'Could not read diff') ?? 'Could not read diff.' }
  }
  if (numstat.stdout.toString('utf8').startsWith('-\t-')) return { kind: 'binary' }

  const short = commit.slice(0, 7)
  const originalPath = entry.originalPath ?? path
  const [original, modified] = await Promise.all([
    readSide(
      entry.kind === 'added' ? { kind: 'empty', title: `${short}^` } : { kind: 'blob', rev: `${commit}^`, path: originalPath, title: `${short}^` },
      repo,
      workspaceRoot,
    ),
    readSide(entry.kind === 'deleted' ? { kind: 'empty', title: short } : { kind: 'blob', rev: commit, path, title: short }, repo, workspaceRoot),
  ])
  for (const side of [original, modified]) {
    if (side.kind === 'error') return { kind: 'error', message: side.message }
    if (side.kind === 'tooLarge') return { kind: 'tooLarge' }
  }
  const originalText = toText(original)
  const modifiedText = toText(modified)
  if (originalText === modifiedText) return { kind: 'empty' }
  return {
    kind: 'diff',
    original: { title: `${short}^`, text: originalText },
    modified: { title: short, text: modifiedText },
  }
}

/** Where one side's content comes from, and the label the editor shows for it. */
type SideRead =
  | { readonly kind: 'empty'; readonly title: string }
  /** `rev` is what goes before `:./<path>` — `HEAD`, a commit, `:2` for "ours", or empty for the index. */
  | { readonly kind: 'blob'; readonly rev: string; readonly path: string; readonly title: string }
  | { readonly kind: 'worktree'; readonly path: string; readonly title: string }

interface DiffPlan {
  readonly numstatArgs: readonly string[]
  readonly original: SideRead
  readonly modified: SideRead
}

/**
 * One branch per diff case, plus `conflicted`: an unmerged path has no stage-0 index entry, so treating it like an ordinary unstaged file
 * (`git show :./<path>`) always exits 128 and renders the whole worktree
 * file, conflict markers included, as a fresh addition. Reading stage 2 ("ours", the current branch's
 * content going into the merge) as the original instead gives a real diff against the merge result.
 *
 * The rename row is the one case that can't reuse a pathspec-restricted `git diff`: without
 * `-M`/`--find-renames` a bare `-- <path>` only shows the new path as a fresh addition (verified
 * above), and whether that flag is even on by default depends on the machine's `diff.renames` config
 * (this one has it `true`, nothing guarantees another does) — so the rename's numstat instead diffs
 * the two known blobs directly (`HEAD:./<originalPath>` against `:./<path>`), which needs no rename
 * detection at all. That branch keys off `originalPath !== null` rather than `kind === 'renamed'`, so
 * a staged `copied` entry (which also carries `originalPath`, per `parseGitStatus`) gets the same
 * treatment for free.
 */
function planFor(status: GitFileStatus, staged: boolean): DiffPlan {
  const path = status.path

  if (!staged) {
    if (status.kind === 'untracked') {
      return {
        numstatArgs: ['diff', '--no-index', '--numstat', '--', '/dev/null', path],
        original: { kind: 'empty', title: 'HEAD' },
        modified: { kind: 'worktree', path, title: 'worktree' },
      }
    }
    if (status.kind === 'conflicted') {
      return {
        numstatArgs: ['diff', '--numstat', `:2:./${path}`, '--', path],
        original: { kind: 'blob', rev: ':2', path, title: 'index' },
        modified: { kind: 'worktree', path, title: 'worktree' },
      }
    }
    return {
      numstatArgs: ['diff', '--numstat', '--', path],
      original: { kind: 'blob', rev: '', path, title: 'index' },
      modified: status.kind === 'deleted' ? { kind: 'empty', title: 'worktree' } : { kind: 'worktree', path, title: 'worktree' },
    }
  }

  if (status.originalPath !== null) {
    return {
      numstatArgs: ['diff', '--numstat', `HEAD:./${status.originalPath}`, `:./${path}`],
      original: { kind: 'blob', rev: 'HEAD', path: status.originalPath, title: status.originalPath },
      modified: { kind: 'blob', rev: '', path, title: 'index' },
    }
  }
  return {
    numstatArgs: ['diff', '--cached', '--numstat', '--', path],
    original: status.kind === 'added' ? { kind: 'empty', title: 'HEAD' } : { kind: 'blob', rev: 'HEAD', path, title: 'HEAD' },
    modified: status.kind === 'deleted' ? { kind: 'empty', title: 'index' } : { kind: 'blob', rev: '', path, title: 'index' },
  }
}

type SideBytes =
  | { readonly kind: 'bytes'; readonly data: Uint8Array }
  | { readonly kind: 'tooLarge' }
  | { readonly kind: 'error'; readonly message: string }

function readSide(side: SideRead, repo: string, workspaceRoot: string): Promise<SideBytes> {
  switch (side.kind) {
    case 'empty':
      return Promise.resolve({ kind: 'bytes', data: new Uint8Array(0) })
    case 'blob':
      return readGitBlob(side.rev, side.path, repo, workspaceRoot)
    case 'worktree':
      return readWorktreeFile(repo, side.path)
  }
}

/**
 * `rev:./path`: the `./` resolves relative to the process's cwd, where a bare `rev:path` instead
 * resolves from the repository root — the two spellings return identical content only because every
 * call here runs with `cwd` already set to the repository root. `./` is kept for consistency, not
 * for any dash-safety it doesn't provide: a `-`-leading path after `HEAD:`/
 * `:` is never re-parsed as an option regardless of `./` (verified directly against real git).
 */
async function readGitBlob(rev: string, path: string, repo: string, workspaceRoot: string): Promise<SideBytes> {
  const result = await runGit(['show', `${rev}:./${path}`], repo, attributedToOptions(repo, workspaceRoot))
  // A path missing on this side (deleted, or not yet existing) exits 128 — the table's "empty", not
  // a failure to report.
  if (result.status === 128) return { kind: 'bytes', data: new Uint8Array(0) }
  const message = gitFailureMessage(result, 'Could not read diff')
  if (message !== null) return { kind: 'error', message }
  if (result.stdout.length > MAX_EDITABLE_BYTES) return { kind: 'tooLarge' }
  return { kind: 'bytes', data: result.stdout }
}

/** `null` for a genuinely missing path (ENOENT — the empty side); the error itself for anything else (permission denied, a path that is now a directory, ...), which must surface rather than read as "deleted". */
function missingOrThrown(error: unknown): null | Error {
  const code = error !== null && typeof error === 'object' && 'code' in error ? (error as NodeJS.ErrnoException).code : undefined
  if (code === 'ENOENT') return null
  return error instanceof Error ? error : new Error(String(error))
}

/** Stat first (as `fileSystem.ts`'s `readFileContents` does) so an oversized file is never fully read just to be discarded. */
async function readWorktreeFile(repo: string, path: string): Promise<SideBytes> {
  const full = join(repo, path)
  let info: Awaited<ReturnType<typeof stat>>
  try {
    info = await stat(full)
  } catch (error) {
    const thrown = missingOrThrown(error)
    if (thrown === null) return { kind: 'bytes', data: new Uint8Array(0) }
    return { kind: 'error', message: `Could not read diff: ${thrown.message}` }
  }
  if (info.size > MAX_EDITABLE_BYTES) return { kind: 'tooLarge' }

  let data: Awaited<ReturnType<typeof readFile>>
  try {
    data = await readFile(full)
  } catch (error) {
    const thrown = missingOrThrown(error)
    if (thrown === null) return { kind: 'bytes', data: new Uint8Array(0) }
    return { kind: 'error', message: `Could not read diff: ${thrown.message}` }
  }
  if (data.length > MAX_EDITABLE_BYTES) return { kind: 'tooLarge' }
  return { kind: 'bytes', data }
}

const lossyUtf8 = new TextDecoder('utf-8', { fatal: false })

function toText(side: SideBytes): string {
  return side.kind === 'bytes' ? lossyUtf8.decode(side.data) : ''
}
