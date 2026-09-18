/**
 * A diff tab's url. `FileTabs` keys every tab by a string, and Steward's `FileTabs.Content` made a
 * diff a second case of that key so a file's staged diff, its unstaged diff, and the file itself
 * are three distinct tabs (survey-diff §8). StewardX has no enum in the key, so the two fields ride
 * in the string instead.
 *
 * Ruling P4-R14: only the path and the side. A serialized `GitFileStatus` would go stale the moment
 * the reader stages or unstages, and a stale `originalPath` reads the wrong blob — so the status is
 * looked up again from a fresh `git status` on every load.
 */
const PREFIX = 'stewardx-diff:'

export interface DiffTabRef {
  /** Repo-root-relative, exactly as `git status` reports it — the destination path for a rename. */
  readonly path: string
  readonly staged: boolean
}

export function diffTabURL(path: string, staged: boolean): string {
  return `${PREFIX}${staged ? 'staged' : 'unstaged'}:${path}`
}

/** A file tab's url is an absolute path, so no file can be mistaken for a diff. */
export function isDiffTab(url: string): boolean {
  return url.startsWith(PREFIX)
}

/** `null` for anything that is not a diff url, a diff url naming neither side, or one with no path. */
export function parseDiffTab(url: string): DiffTabRef | null {
  if (!isDiffTab(url)) return null
  const rest = url.slice(PREFIX.length)
  for (const staged of [true, false]) {
    const marker = staged ? 'staged:' : 'unstaged:'
    if (!rest.startsWith(marker)) continue
    const path = rest.slice(marker.length)
    return path === '' ? null : { path, staged }
  }
  return null
}
