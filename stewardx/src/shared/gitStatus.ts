/**
 * Pure parser for `git --no-optional-locks status --porcelain=v1 -z --branch --untracked-files=all`
 * output. Ported from `GitStatusParser.swift`/`GitFileStatus.swift` (survey-status.md §3). Task 3
 * (`src/main/gitStatus.ts`) runs that command and hands this module the raw stdout bytes; this
 * module spawns nothing and touches no filesystem.
 *
 * One entry point (`parseGitStatus`) rather than Swift's four separate static functions: Task 3
 * only has one read to hand over, and Task 4 (the two file groups) and Task 8 (branch + ahead/
 * behind badges) both need results from that same read, so one pass produces all of it.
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
 * The `--branch` header record (`## <info>`), decoded lossily like Swift's
 * `String(decoding:as:)` — a malformed branch header degrades to `.unknown`/`0`, it never throws.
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
      // that happens to start with `##` is still dropped as non-file, matching the Swift parser.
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
