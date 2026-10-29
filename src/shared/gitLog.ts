/** Pure types and parser for the commit-history list. `src/main/gitLog.ts` runs `git log`; this module spawns nothing. */

export const COMMIT_PAGE_SIZE = 50
/** The most commits one `git:log` call serves; the IPC handler refuses more. */
export const MAX_COMMIT_LIMIT = 10_000

export interface GitCommit {
  readonly hash: string
  readonly subject: string
  /** Full message, trailing newline trimmed. */
  readonly message: string
  readonly author: string
  /** ISO 8601 author date (`%aI`). */
  readonly date: string
  /** Tag names pointing at this commit. */
  readonly tags: readonly string[]
  readonly pushed: boolean
  /** Not reachable from `GitLog.base`: a commit this branch added. False for all when there is no base. */
  readonly branchOnly: boolean
}

export interface RefTip {
  /** Short name, e.g. `origin/main`. */
  readonly name: string
  readonly hash: string
}

export interface GitLog {
  readonly commits: readonly GitCommit[]
  readonly hasMore: boolean
  /** Short name (`origin/main`) and hash of the upstream tip, only when that tip is one of `commits`' history. */
  readonly upstream: RefTip | null
  /** The branch this one is measured against (`origin/HEAD`, else main or master), or null on that branch itself. */
  readonly base: RefTip | null
}

export const EMPTY_LOG: GitLog = { commits: [], hasMore: false, upstream: null, base: null }

/**
 * The `git log -z` format `parseGitLog` reads: fields split by %x1f, records ended by NUL, which a
 * message cannot contain. `%D` is read with `--decorate-refs=refs/tags/`, so it lists tags only.
 */
export const LOG_FORMAT = '%H%x1f%an%x1f%aI%x1f%D%x1f%B'

export type ParsedCommit = Omit<GitCommit, 'pushed' | 'branchOnly'>

export function parseGitLog(output: Uint8Array): ParsedCommit[] {
  const text = new TextDecoder().decode(output)
  const commits: ParsedCommit[] = []
  for (const record of text.split('\0')) {
    if (record === '') continue
    const [hash = '', author = '', date = '', decorations = '', ...rest] = record.split('\x1f')
    const message = rest.join('\x1f').replace(/\n+$/, '')
    // A tag name cannot hold a space, so ", " only ever separates entries. `--decorate-refs` does
    // not drop git's own markers, such as `grafted` at a shallow clone's edge.
    const tags = decorations.split(', ').filter((d) => d.startsWith('tag: ')).map((d) => d.slice('tag: '.length))
    commits.push({ hash, subject: message.split('\n')[0] ?? '', message, author, date, tags })
  }
  return commits
}

export function isCommitHash(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(value)
}
