import type { DiffSide } from './gitDiff.ts'

/**
 * A diff tab's url. `FileTabs` keys every tab by a string, so the path and the side ride in the
 * string: a file's staged, unstaged and branch diffs, and the file itself, are four distinct tabs.
 *
 * Only the path and the side. A serialized `GitFileStatus` would go stale the moment
 * the reader stages or unstages, and a stale `originalPath` reads the wrong blob — so the status is
 * looked up again from a fresh `git status` on every load.
 */
const PREFIX = 'stewardx-diff:'

export interface DiffTabRef {
  /** Repo-root-relative, exactly as `git status` reports it — the destination path for a rename. */
  readonly path: string
  readonly side: DiffSide
}

const SIDES: readonly DiffSide[] = ['staged', 'unstaged', 'committed']

export function diffTabURL(path: string, side: DiffSide): string {
  return `${PREFIX}${side}:${path}`
}

/** A file tab's url is an absolute path, so no file can be mistaken for a diff. */
export function isDiffTab(url: string): boolean {
  return url.startsWith(PREFIX)
}

/** `null` for anything that is not a diff url, a diff url naming no known side, or one with no path. */
export function parseDiffTab(url: string): DiffTabRef | null {
  if (!isDiffTab(url)) return null
  const rest = url.slice(PREFIX.length)
  for (const side of SIDES) {
    const marker = `${side}:`
    if (!rest.startsWith(marker)) continue
    const path = rest.slice(marker.length)
    return path === '' ? null : { path, side }
  }
  return null
}
