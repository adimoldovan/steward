import type { DiffSide } from './gitDiff.ts'
import { isCommitHash } from './gitLog.ts'

/**
 * A diff tab's url. `FileTabs` keys every tab by a string, so the path and the side (or, for a
 * commit diff, the commit) ride in the string: a file's staged, unstaged and commit diffs, and the file itself, are distinct tabs.
 *
 * Only the path and the side. A serialized `GitFileStatus` would go stale the moment
 * the reader stages or unstages, and a stale `originalPath` reads the wrong blob — so a staged or
 * unstaged tab looks its status up again from a fresh `git status` on every load. A commit tab has no
 * status to look up; its files come from `diff-tree`.
 */
const PREFIX = 'stewardx-diff:'

export type DiffTabRef =
  | {
      /** Repo-root-relative, exactly as `git status` reports it — the destination path for a rename. */
      readonly path: string
      readonly side: DiffSide
    }
  | { readonly path: string; readonly side: 'commit'; readonly commit: string }

const SIDES: readonly DiffSide[] = ['staged', 'unstaged']

export function diffTabURL(path: string, side: DiffSide): string {
  return `${PREFIX}${side}:${path}`
}

/** One file in one commit. The hash is a full object name, so the first `:` after it ends it. */
export function commitDiffTabURL(commit: string, path: string): string {
  return `${PREFIX}commit:${commit}:${path}`
}

/** The key a diff's Monaco models are filed under: the side, or `commit-<hash>`. */
export function diffSourceKey(ref: DiffTabRef): string {
  return ref.side === 'commit' ? `commit-${ref.commit}` : ref.side
}

/** A file tab's url is an absolute path, so no file can be mistaken for a diff. */
export function isDiffTab(url: string): boolean {
  return url.startsWith(PREFIX)
}

/** `null` for anything that is not a diff url, a diff url naming no known side, or one with no path. */
export function parseDiffTab(url: string): DiffTabRef | null {
  if (!isDiffTab(url)) return null
  const rest = url.slice(PREFIX.length)
  if (rest.startsWith('commit:')) {
    const body = rest.slice('commit:'.length)
    const split = body.indexOf(':')
    const commit = body.slice(0, split)
    const path = body.slice(split + 1)
    return split > 0 && isCommitHash(commit) && path !== '' ? { path, side: 'commit', commit } : null
  }
  for (const side of SIDES) {
    const marker = `${side}:`
    if (!rest.startsWith(marker)) continue
    const path = rest.slice(marker.length)
    return path === '' ? null : { path, side }
  }
  return null
}
