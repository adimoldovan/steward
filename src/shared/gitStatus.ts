import { displayName as lastPathComponent, standardize } from './filePath.ts'

/**
 * Pure parser for `git --no-optional-locks status --porcelain=v1 -z --branch --untracked-files=all`
 * output. Ported from `GitStatusParser.swift`/`GitFileStatus.swift`. `src/main/gitStatus.ts`
 * runs that command and hands this module the raw stdout bytes; this module spawns nothing and
 * touches no filesystem.
 *
 * One entry point: the two file groups and the branch/ahead/behind badges all come from one pass
 * over one read.
 *
 * `isOpenable`, `isDiffViewable`, `displayName`, `directory` and `url` are plain functions over
 * the model rather than methods, so `GitFileStatus` stays data-only for the structured clone.
 */

/** One half of a git `XY` status code, mapped the way `GitStatusParser.kind(for:)` does. */
export type GitFileKind =
  | 'modified'
  | 'added'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'typeChanged'
  | 'untracked'
  | 'conflicted'

/**
 * One row in the changed-files pane. `path` is repo-root-relative; for a rename/copy it is the
 * destination, and `originalPath` the source. `pathIsValid` is false when `path` is a lossy
 * (U+FFFD-substituted) rendering of bytes that were not valid UTF-8 — plain data, not a class
 * instance, so it survives Electron's structured clone to the renderer unchanged.
 */
export interface GitFileStatus {
  readonly kind: GitFileKind
  readonly path: string
  readonly originalPath: string | null
  readonly pathIsValid: boolean
}

/** Ported from `GitBranchStatus` (Swift enum) as a plain discriminated union. */
export type GitBranchStatus =
  | { readonly type: 'unknown' }
  | { readonly type: 'detached' }
  | { readonly type: 'named'; readonly name: string }

export interface GitStatusResult {
  readonly staged: readonly GitFileStatus[]
  readonly unstaged: readonly GitFileStatus[]
  readonly branch: GitBranchStatus
  readonly aheadCount: number
  readonly behindCount: number
}

/**
 * `GitStatusReader.read`'s return value (`GitStatusReader.swift`).
 * `GitStatusResult` plus the two fields only a live git read can add: which repository this is, and
 * whether the read itself failed. Lives here, not in `src/main/gitStatus.ts` (which runs the read),
 * because the pane is drawn in the renderer and needs this type and `paneState` below — and
 * `src/main/` pulls in `node:child_process` through `git.ts`, which a sandboxed renderer can't import.
 */
export interface WorkspaceGitStatus extends GitStatusResult {
  /** The repository's top-level directory, or `null` when the workspace isn't inside a git repo. */
  readonly repositoryRoot: string | null
  /**
   * Set when the workspace *is* a repository but `git status` itself failed, so the change set is
   * genuinely unknown rather than empty (`GitStatusReader.swift:42-48`). A consumer must check this
   * before treating empty `staged`/`unstaged` as a clean tree — both are empty in this state too.
   */
  readonly statusUnreadable: boolean
  /**
   * What this branch has committed since it left `baseRef` (`git diff <baseRef>...HEAD`) — the
   * files a pull request would show, readable before there is one. Empty when there is no base or
   * the read failed; a failure here never marks the whole status unreadable.
   */
  readonly committed: readonly GitFileStatus[]
  /** The default branch `committed` is measured against (`origin/main`, say), or `null` when none was found. */
  readonly baseRef: string | null
}

/** The result for a workspace that isn't inside any git repository (`GitStatusResult.notARepository`). */
export const notARepositoryStatus: WorkspaceGitStatus = {
  repositoryRoot: null,
  branch: { type: 'unknown' },
  aheadCount: 0,
  behindCount: 0,
  staged: [],
  unstaged: [],
  statusUnreadable: false,
  committed: [],
  baseRef: null,
}

const strictUtf8 = new TextDecoder('utf-8', { fatal: true })
const lossyUtf8 = new TextDecoder('utf-8', { fatal: false })

/** Strict UTF-8 first; on failure, a lossy (U+FFFD-substituted) fallback with `isValid: false`. */
function decode(bytes: Uint8Array): { text: string; isValid: boolean } {
  try {
    return { text: strictUtf8.decode(bytes), isValid: true }
  } catch {
    return { text: lossyUtf8.decode(bytes), isValid: false }
  }
}

/** A record's first two bytes are always ASCII status codes; missing ones can't match any code. */
function codeAt(record: Uint8Array, index: number): string {
  const byte = record[index]
  return byte === undefined ? '' : String.fromCharCode(byte)
}

/** Splits on NUL bytes, dropping empty subsequences — the trailing empty token after the final NUL included. */
function splitOnNul(bytes: Uint8Array): Uint8Array[] {
  const tokens: Uint8Array[] = []
  let start = 0
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0) {
      if (i > start) tokens.push(bytes.subarray(start, i))
      start = i + 1
    }
  }
  if (start < bytes.length) tokens.push(bytes.subarray(start))
  return tokens
}

function isHeaderRecord(record: Uint8Array): boolean {
  return record.length >= 2 && codeAt(record, 0) === '#' && codeAt(record, 1) === '#'
}

function kindFor(code: string): GitFileKind {
  switch (code) {
    case 'M':
      return 'modified'
    case 'A':
      return 'added'
    case 'D':
      return 'deleted'
    case 'R':
      return 'renamed'
    case 'C':
      return 'copied'
    case 'T':
      return 'typeChanged'
    case '?':
      return 'untracked'
    default:
      return 'modified'
  }
}

function isUnmerged(x: string, y: string): boolean {
  return x === 'U' || y === 'U' || (x === 'D' && y === 'D') || (x === 'A' && y === 'A')
}

/** Digits immediately after `marker`'s first occurrence in `text`; `0` if `marker` is absent. */
function digitsAfter(text: string, marker: string): number {
  const at = text.indexOf(marker)
  if (at === -1) return 0
  const rest = text.slice(at + marker.length)
  const match = /^\d+/.exec(rest)
  return match === null ? 0 : Number(match[0])
}

/**
 * The `--branch` header record (`## <info>`), decoded lossily: a malformed branch header degrades
 * to `.unknown`/`0`, it never throws.
 */
function parseHeader(record: Uint8Array): { branch: GitBranchStatus; ahead: number; behind: number } {
  const text = lossyUtf8.decode(record)
  if (!text.startsWith('## ')) return { branch: { type: 'unknown' }, ahead: 0, behind: 0 }
  let info = text.slice(3)

  let branch: GitBranchStatus
  if (info === 'HEAD (no branch)') {
    branch = { type: 'detached' }
  } else {
    const unbornPrefix = 'No commits yet on '
    if (info.startsWith(unbornPrefix)) info = info.slice(unbornPrefix.length)
    const upstream = info.indexOf('...')
    branch = { type: 'named', name: upstream === -1 ? info : info.slice(0, upstream) }
  }

  // Ahead is anchored on the bracketed `[ahead ` marker (not bare `ahead `) so a branch/upstream
  // literally named "ahead" can't fake it. Behind is searched only inside the bracketed group,
  // found via the summary's opening `[`, so a ref named "behind" can't fake that one either.
  const ahead = digitsAfter(text, '[ahead ')
  const bracketAt = text.indexOf('[')
  const behind = bracketAt === -1 ? 0 : digitsAfter(text.slice(bracketAt), 'behind ')

  return { branch, ahead, behind }
}

/** Parse one `-z` porcelain v1 stream, with `--branch`, into the pane's model. Git's own record order is preserved — no sort. */
export function parseGitStatus(output: Uint8Array): GitStatusResult {
  const tokens = splitOnNul(output)

  let branch: GitBranchStatus = { type: 'unknown' }
  let aheadCount = 0
  let behindCount = 0
  const staged: GitFileStatus[] = []
  const unstaged: GitFileStatus[] = []

  let index = 0
  while (index < tokens.length) {
    const isFirstToken = index === 0
    const record = tokens[index]
    index += 1
    if (record === undefined) continue

    if (isHeaderRecord(record)) {
      // Only the real header (token 0) is parsed for branch/ahead/behind; a stray later record
      // that happens to start with `##` is still dropped as non-file.
      if (isFirstToken) {
        const header = parseHeader(record)
        branch = header.branch
        aheadCount = header.ahead
        behindCount = header.behind
      }
      continue
    }

    // `XY<space>P`: two status bytes, a separator, at least one path byte.
    if (record.length < 4) continue

    const x = codeAt(record, 0)
    const y = codeAt(record, 1)
    const { text: path, isValid: pathIsValid } = decode(record.subarray(3))

    let originalPath: string | null = null
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const source = tokens[index]
      if (source !== undefined) {
        originalPath = decode(source).text
        index += 1
      }
    }

    if (isUnmerged(x, y)) {
      unstaged.push({ kind: 'conflicted', path, originalPath, pathIsValid })
      continue
    }

    if (x !== ' ' && x !== '?') {
      staged.push({ kind: kindFor(x), path, originalPath, pathIsValid })
    }
    if (y !== ' ') {
      unstaged.push({ kind: kindFor(y), path, originalPath, pathIsValid })
    }
  }

  return { staged, unstaged, branch, aheadCount, behindCount }
}

/**
 * Pure parser for `git diff --name-status -z -M` output: a status token (`M`, `A`, `D`, `R100`, …)
 * then one path, or two for a rename or copy — the source first, the destination second.
 */
export function parseNameStatus(output: Uint8Array): GitFileStatus[] {
  const tokens = splitOnNul(output)
  const files: GitFileStatus[] = []
  let index = 0
  while (index < tokens.length) {
    const record = tokens[index]
    index += 1
    if (record === undefined || record.length === 0) continue
    const code = codeAt(record, 0)
    let originalPath: string | null = null
    if (code === 'R' || code === 'C') {
      const source = tokens[index]
      index += 1
      if (source === undefined) break
      originalPath = decode(source).text
    }
    const target = tokens[index]
    index += 1
    if (target === undefined) break
    const { text: path, isValid: pathIsValid } = decode(target)
    files.push({ kind: kindFor(code), path, originalPath, pathIsValid })
  }
  return files
}

/** `path` with any trailing slash (an untracked-directory entry) dropped — shared by `displayName` and `directory`. */
function trimTrailingSlash(path: string): string {
  return path.endsWith('/') ? path.slice(0, -1) : path
}

/**
 * Whether this entry's diff can be shown (`GitFileStatus.isDiffViewable`, f-175). False for a
 * non-UTF-8 path (can't resolve to the real on-disk file) or an untracked-directory entry (a
 * trailing-slash row git can't diff as a single file) — true otherwise, deleted files included,
 * since `git diff` renders a deletion fine.
 */
export function isDiffViewable(status: GitFileStatus): boolean {
  return status.pathIsValid && !status.path.endsWith('/')
}

/**
 * Whether this entry's own file can be opened (`GitFileStatus.isOpenable`). Narrower than
 * `isDiffViewable`: a deleted file has no on-disk source to open, even though its diff still
 * does (f-175).
 */
export function isOpenable(status: GitFileStatus): boolean {
  return isDiffViewable(status) && status.kind !== 'deleted'
}

/**
 * The name to show in a row (`GitFileStatus.displayName`) — the last path component, with an
 * untracked-directory's trailing slash trimmed first so the directory's own name shows rather
 * than an empty component.
 */
export function displayName(status: GitFileStatus): string {
  return lastPathComponent(trimTrailingSlash(status.path))
}

/**
 * The containing directory of `path` (`GitFileStatus.directory`), or `null` at the repo root.
 * Trailing slash trimmed like `displayName`.
 */
export function directory(status: GitFileStatus): string | null {
  const components = standardize(trimTrailingSlash(status.path))
  components.pop()
  return components.length === 0 ? null : components.join('/')
}

/**
 * The absolute path of this entry's file, resolved against the repository root
 * (`GitFileStatus.url(under:)`). `standardize` (from `filePath.ts`) normalizes the root rather
 * than a hand-rolled join.
 */
export function absolutePath(status: GitFileStatus, repositoryRoot: string): string {
  return `/${standardize(repositoryRoot).join('/')}/${status.path}`
}

/** The four states the changed-files pane renders. */
export type GitStatusPaneState = 'notARepository' | 'statusUnreadable' | 'empty' | 'populated'

/**
 * Which of the four states `result` is in. `statusUnreadable` is checked **before** an empty-groups
 * check so a failed read can never render as a clean tree — a status failure
 * returns empty `staged`/`unstaged` alongside `statusUnreadable: true`, so the two are
 * indistinguishable by the groups alone; only this ordering tells them apart.
 */
export function paneState(result: WorkspaceGitStatus): GitStatusPaneState {
  if (result.repositoryRoot === null) return 'notARepository'
  if (result.statusUnreadable) return 'statusUnreadable'
  if (result.staged.length === 0 && result.unstaged.length === 0 && result.committed.length === 0) return 'empty'
  return 'populated'
}
