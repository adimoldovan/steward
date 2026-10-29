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
  readonly pushed: boolean
}

export interface GitLog {
  readonly commits: readonly GitCommit[]
  readonly hasMore: boolean
  /** Short name (`origin/main`) and hash of the upstream tip, only when that tip is one of `commits`' history. */
  readonly upstream: { readonly name: string; readonly hash: string } | null
}

export const EMPTY_LOG: GitLog = { commits: [], hasMore: false, upstream: null }

/** The `git log -z` format `parseGitLog` reads: fields split by %x1f, records ended by NUL, which a message cannot contain. */
export const LOG_FORMAT = '%H%x1f%an%x1f%aI%x1f%B'

export function parseGitLog(output: Uint8Array): Omit<GitCommit, 'pushed'>[] {
  const text = new TextDecoder().decode(output)
  const commits: Omit<GitCommit, 'pushed'>[] = []
  for (const record of text.split('\0')) {
    if (record === '') continue
    const [hash = '', author = '', date = '', ...rest] = record.split('\x1f')
    const message = rest.join('\x1f').replace(/\n+$/, '')
    commits.push({ hash, subject: message.split('\n')[0] ?? '', message, author, date })
  }
  return commits
}

export function isCommitHash(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(value)
}
