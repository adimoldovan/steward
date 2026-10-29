/**
 * Renderer-facing shapes for `src/main/fileSystem.ts` — split out to `src/shared/` because the
 * renderer imports them directly, through the preload bridge.
 */

/** What a path is right now, which is the only thing the viewer routes its top level on. */
export type PathKind = 'file' | 'directory' | 'missing'

export interface DirectoryEntry {
  readonly path: string
  readonly name: string
  readonly isDirectory: boolean
  /**
   * Present (and `true`) only for a symlink; omitted for a plain entry. `isDirectory` alone can't
   * tell a real folder from a browsable symlink to one, and the trash confirmation needs that
   * distinction — trashing a symlink removes the link, not the target's contents.
   */
  readonly isSymlink?: boolean
}

/**
 * What `files:list` actually hands the renderer — `listDirectory`'s bare array plus the one bit it
 * can't express: whether there was a listable directory there at all. `unavailable` covers a missing
 * path, a plain file, and a path outside the root alike; `ok` with zero entries covers both a
 * genuinely empty directory and one that exists but can't be read.
 */
export type ListResult = { readonly kind: 'ok'; readonly entries: readonly DirectoryEntry[] } | { readonly kind: 'unavailable' }

export type FileContents =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'nonText'; readonly extension: string }
  | { readonly kind: 'tooLarge'; readonly byteCount: number }
  | { readonly kind: 'denied' }

export type WriteResult =
  | { readonly outcome: 'written' | 'conflict' | 'denied' }
  | { readonly outcome: 'failed'; readonly message: string }

/**
 * One debounced batch, turned into what the renderer is told. There is no coarse counter: an
 * emission *is* "something changed".
 */
export interface WatchSignal {
  /**
   * Absolute paths of everything the batch touched, deduplicated and never coalesced, because a
   * document reload has to know whether *its* file was among them. `null` is
   * "something changed and the watcher cannot say what": re-check everything.
   */
  readonly paths: readonly string[] | null
  /** Whether the browser must re-list. */
  readonly treeChanged: boolean
  /** Whether `git status` could read differently, which a batch under only `node_modules` and the like cannot. */
  readonly statusChanged: boolean
  /** Whether the commit history could read differently: a ref, `HEAD` or an upstream may have moved. */
  readonly refsChanged: boolean
}
