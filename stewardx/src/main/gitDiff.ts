import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { gitFailureMessage, runGit } from './git.ts'
import { MAX_EDITABLE_BYTES } from '../shared/fileTree.ts'
import type { GitDiffResult } from '../shared/gitDiff.ts'
import type { GitFileStatus } from '../shared/gitStatus.ts'

/**
 * Builds the two full texts Task 7's Monaco diff editor is handed for one changed-files row, per the
 * table in Ruling P4-R1. Runs entirely in the repository root, never the workspace root (the same
 * asymmetry `git:stage`/`git:unstage`/`git:discard` already follow) — a caller passing a workspace
 * root here would read the wrong file whenever the workspace is a subdirectory of a larger repo.
 *
 * Takes the same `(status, staged, repo)` shape as `gitWrite.ts`'s `discard`, for the same reason:
 * `status.originalPath` is the only source of a rename's original path (git status pathspec-scoped
 * to just the new name loses it — verified on this machine, `git status -- b.txt` on a renamed
 * `a.txt` reports a plain `A`, not `R`), so there is no way to rebuild the case from `path` and
 * `staged` alone.
 */
export async function buildDiff(status: GitFileStatus, staged: boolean, repo: string): Promise<GitDiffResult> {
  const plan = planFor(status, staged)

  const numstat = await runGit(plan.numstatArgs, repo)
  const noIndex = plan.numstatArgs.includes('--no-index')
  // `--no-index` reports 1 (not 0) whenever the two sides differ, which is the common case here —
  // only 2+ is a real failure. Every other numstat invocation below is an ordinary `git diff`, which
  // exits 0 regardless of whether it found differences.
  const numstatOk = noIndex ? numstat.status === 0 || numstat.status === 1 : numstat.status === 0
  if (!numstatOk) {
    return { kind: 'error', message: gitFailureMessage(numstat, 'Could not read diff') ?? 'Could not read diff.' }
  }
  if (numstat.stdout.toString('utf8').startsWith('-\t-')) return { kind: 'binary' }

  const [original, modified] = await Promise.all([readSide(plan.original, repo), readSide(plan.modified, repo)])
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

/** Where one side's content comes from, and the label Task 7's editor shows for it. */
type SideRead =
  | { readonly kind: 'empty'; readonly title: string }
  | { readonly kind: 'blob'; readonly rev: 'HEAD' | 'index'; readonly path: string; readonly title: string }
  | { readonly kind: 'worktree'; readonly path: string; readonly title: string }

interface DiffPlan {
  readonly numstatArgs: readonly string[]
  readonly original: SideRead
  readonly modified: SideRead
}

/**
 * One branch per row of Ruling P4-R1's table. The rename row is the one case that can't reuse a
 * pathspec-restricted `git diff`: without `-M`/`--find-renames` a bare `-- <path>` only shows the new
 * path as a fresh addition (verified above), and whether that flag is even on by default depends on
 * the machine's `diff.renames` config (this one has it `true`, nothing guarantees another does) — so
 * the rename's numstat instead diffs the two known blobs directly (`HEAD:./<originalPath>` against
 * `:./<path>`), which needs no rename detection at all.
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
    return {
      numstatArgs: ['diff', '--numstat', '--', path],
      original: { kind: 'blob', rev: 'index', path, title: 'index' },
      modified: status.kind === 'deleted' ? { kind: 'empty', title: 'worktree' } : { kind: 'worktree', path, title: 'worktree' },
    }
  }

  if (status.originalPath !== null) {
    return {
      numstatArgs: ['diff', '--numstat', `HEAD:./${status.originalPath}`, `:./${path}`],
      original: { kind: 'blob', rev: 'HEAD', path: status.originalPath, title: status.originalPath },
      modified: { kind: 'blob', rev: 'index', path, title: 'index' },
    }
  }
  return {
    numstatArgs: ['diff', '--cached', '--numstat', '--', path],
    original: status.kind === 'added' ? { kind: 'empty', title: 'HEAD' } : { kind: 'blob', rev: 'HEAD', path, title: 'HEAD' },
    modified: status.kind === 'deleted' ? { kind: 'empty', title: 'index' } : { kind: 'blob', rev: 'index', path, title: 'index' },
  }
}

type SideBytes =
  | { readonly kind: 'bytes'; readonly data: Uint8Array }
  | { readonly kind: 'tooLarge' }
  | { readonly kind: 'error'; readonly message: string }

function readSide(side: SideRead, repo: string): Promise<SideBytes> {
  switch (side.kind) {
    case 'empty':
      return Promise.resolve({ kind: 'bytes', data: new Uint8Array(0) })
    case 'blob':
      return readGitBlob(side.rev, side.path, repo)
    case 'worktree':
      return readWorktreeFile(repo, side.path)
  }
}

/** `rev:./path` — the `./` prefix, not a `--` guard (there is none for this syntax), is what keeps a path beginning with `-` literal. */
async function readGitBlob(rev: 'HEAD' | 'index', path: string, repo: string): Promise<SideBytes> {
  const prefix = rev === 'HEAD' ? 'HEAD:./' : ':./'
  const result = await runGit(['show', `${prefix}${path}`], repo)
  // A path missing on this side (deleted, or not yet existing) exits 128 — the table's "empty", not
  // a failure to report.
  if (result.status === 128) return { kind: 'bytes', data: new Uint8Array(0) }
  const message = gitFailureMessage(result, 'Could not read diff')
  if (message !== null) return { kind: 'error', message }
  if (result.stdout.length > MAX_EDITABLE_BYTES) return { kind: 'tooLarge' }
  return { kind: 'bytes', data: result.stdout }
}

/** Stat first (as `fileSystem.ts`'s `readFileContents` does) so an oversized file is never fully read just to be discarded. */
async function readWorktreeFile(repo: string, path: string): Promise<SideBytes> {
  const full = join(repo, path)
  const info = await stat(full).catch(() => null)
  if (info === null) return { kind: 'bytes', data: new Uint8Array(0) }
  if (info.size > MAX_EDITABLE_BYTES) return { kind: 'tooLarge' }
  const data = await readFile(full).catch(() => null)
  if (data === null) return { kind: 'bytes', data: new Uint8Array(0) }
  if (data.length > MAX_EDITABLE_BYTES) return { kind: 'tooLarge' }
  return { kind: 'bytes', data }
}

const lossyUtf8 = new TextDecoder('utf-8', { fatal: false })

function toText(side: SideBytes): string {
  return side.kind === 'bytes' ? lossyUtf8.decode(side.data) : ''
}
