import { randomUUID } from 'node:crypto'
import type { FSWatcher } from 'node:fs'
import { watch } from 'node:fs'
import { open, readdir, readFile, realpath, rename, stat, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { isWithin, relativeTo } from '../shared/filePath.ts'
import { DEFAULT_IGNORED_NAMES, extensionOf } from '../shared/fileTree.ts'

/** `FileDocument.maxEditableByteCount` (survey §1). */
const MAX_TEXT_BYTES = 100 * 1024 * 1024
/** `data.prefix(8192).contains(0)` (survey §1). */
const SNIFF_BYTES = 8192
/** `FileSystemWatcher.latency` (survey §5). */
const DEBOUNCE_MS = 200
/** `highChurnGitSubdirs` (survey §5). */
const HIGH_CHURN_GIT_SUBDIRS = new Set(['objects', 'subtree-cache'])

const IGNORED_NAMES = new Set(DEFAULT_IGNORED_NAMES)

/**
 * The containment boundary. Every path the renderer sends is hostile input, so it is checked here
 * and never there: first lexically, which resolves `..` and refuses a relative path outright, then
 * against the real paths of both sides, which is what catches an escape through a symlink.
 *
 * Both sides are resolved because only one of them being resolved is a bug: on macOS a workspace
 * under `/tmp` or `/var` has a root whose real path carries a `/private` prefix its own spelling
 * does not, so comparing a resolved target to an unresolved root refuses every path in it.
 *
 * Returns `path` unchanged, not its real path: a directory symlink is browsed *through the link*,
 * so the caller must keep the spelling it was given.
 */
async function contained(root: string, path: string): Promise<string | null> {
  if (!isWithin(path, root)) return null
  const realRoot = await realpath(root).catch(() => null)
  if (realRoot === null) return null
  const real = await resolveExistingPrefix(path)
  if (real === null || !isWithin(real, realRoot)) return null
  return path
}

/** A file about to be created has no real path of its own, so its parent's stands in for it. */
async function resolveExistingPrefix(path: string): Promise<string | null> {
  const direct = await realpath(path).catch(() => null)
  if (direct !== null) return direct
  const parent = await realpath(dirname(path)).catch(() => null)
  return parent === null ? null : join(parent, basename(path))
}

export interface DirectoryEntry {
  readonly path: string
  readonly name: string
  readonly isDirectory: boolean
}

/**
 * The real paths of `root`, of `dirPath`, and of every directory between them — the ancestor set a
 * cycle-closing symlink is tested against (survey §1). `FileNode` threads this down the tree as it
 * walks; one listing at a time has no tree to thread it through, so it is rebuilt from the path.
 */
async function ancestorRealPaths(root: string, dirPath: string): Promise<Set<string>> {
  const relative = relativeTo(dirPath, root)
  const segments = relative === null ? [] : relative.split('/')
  const paths = new Set<string>()
  let current = root
  for (;;) {
    const real = await realpath(current).catch(() => null)
    if (real !== null) paths.add(real)
    const next = segments.shift()
    if (next === undefined) break
    current = join(current, next)
  }
  return paths
}

/**
 * One level of `dirPath`, ignored names dropped. A directory symlink is browsable and listed under
 * the link path, except when it resolves to one of its own ancestors, which makes it a leaf and is
 * what stops `dirA/toB` ↔ `dirB/toA` recursing. Only directories are resolved; files are the bulk
 * of a listing and need no `realpath`.
 *
 * An unreadable directory, a missing one, and a path outside the workspace all list as empty.
 */
export async function listDirectory(root: string, dirPath: string): Promise<DirectoryEntry[]> {
  if ((await contained(root, dirPath)) === null) return []
  const dirents = await readdir(dirPath, { withFileTypes: true }).catch(() => null)
  if (dirents === null) return []

  const ancestors = await ancestorRealPaths(root, dirPath)
  const entries: DirectoryEntry[] = []
  for (const dirent of dirents) {
    const name = dirent.name
    if (IGNORED_NAMES.has(name)) continue
    const path = join(dirPath, name)
    entries.push({ path, name, isDirectory: await pointsToBrowsableDirectory(dirent, path, ancestors) })
  }
  return entries
}

async function pointsToBrowsableDirectory(
  dirent: { isSymbolicLink(): boolean; isDirectory(): boolean },
  path: string,
  ancestors: ReadonlySet<string>,
): Promise<boolean> {
  if (!dirent.isSymbolicLink()) return dirent.isDirectory()
  const real = await realpath(path).catch(() => null)
  if (real === null) return false
  if (ancestors.has(real)) return false
  const target = await stat(path).catch(() => null)
  return target !== null && target.isDirectory()
}

export type FileContents =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'nonText'; readonly extension: string }
  | { readonly kind: 'tooLarge'; readonly byteCount: number }
  | { readonly kind: 'denied' }

/**
 * `ignoreBOM: true` means "hand the BOM back as U+FEFF", which is what `String(data:encoding:.utf8)`
 * does. `fatal: true` is the whole point: an invalid byte must fail the decode, never be replaced,
 * because a lossy decode is a file the editor would silently corrupt on save.
 */
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/**
 * Survey §1's classification order, whose precedence is load-bearing: the size test runs before a
 * byte is read, so a file of nothing but zero bytes that is over the cap is `tooLarge` and not
 * `nonText`. A failed `stat` deliberately falls through to the read rather than returning early —
 * that is what makes a directory, or a file that cannot be opened, classify as `nonText`.
 */
export async function readFileContents(root: string, filePath: string): Promise<FileContents> {
  if ((await contained(root, filePath)) === null) return { kind: 'denied' }

  const info = await stat(filePath).catch(() => null)
  if (info !== null && info.isFile() && info.size > MAX_TEXT_BYTES) {
    return { kind: 'tooLarge', byteCount: info.size }
  }

  const data = await readFile(filePath).catch(() => null)
  if (data === null) return { kind: 'nonText', extension: extensionOf(basename(filePath)) }
  if (data.length > MAX_TEXT_BYTES) return { kind: 'tooLarge', byteCount: data.length }
  if (data.subarray(0, SNIFF_BYTES).includes(0)) return { kind: 'nonText', extension: extensionOf(basename(filePath)) }

  try {
    return { kind: 'text', text: utf8.decode(data) }
  } catch {
    return { kind: 'nonText', extension: extensionOf(basename(filePath)) }
  }
}

export type WriteResult =
  | { readonly outcome: 'written' | 'conflict' | 'denied' }
  | { readonly outcome: 'failed'; readonly message: string }

export interface WriteOptions {
  /** The text the buffer was last known to match on disk. `null` when there is no baseline yet. */
  readonly baseline: string | null
  /** Skips the conflict check — the "Overwrite" answer to the conflict alert. */
  readonly force: boolean
}

/**
 * `FileDocument.isConflict` verbatim (survey §1): a conflict only when the disk agrees with neither
 * side. Disk that could not be read as text — deleted, binary, over the cap, permission denied —
 * arrives as `null` and is never a conflict.
 */
export function isConflict(onDisk: string | null, baseline: string | null, pending: string): boolean {
  if (onDisk === null) return false
  return onDisk !== baseline && onDisk !== pending
}

/**
 * Writes `text` verbatim as UTF-8: no line-ending normalisation, no added trailing newline, no BOM,
 * no trimming. Temp file in the same directory then rename, so a reader sees the old file or the new
 * one and never a half-written one.
 *
 * The survey leaves it `UNVERIFIED` whether Foundation's atomic write keeps the replaced file's
 * permissions, so this pins it rather than inheriting the doubt: the temp file is `fchmod`-ed to the
 * original's mode before the rename. A file that did not exist keeps whatever the umask gives it.
 */
export async function writeFileContents(
  root: string,
  filePath: string,
  text: string,
  options: WriteOptions,
): Promise<WriteResult> {
  if ((await contained(root, filePath)) === null) return { outcome: 'denied' }

  if (!options.force) {
    const disk = await readFileContents(root, filePath)
    const onDisk = disk.kind === 'text' ? disk.text : null
    if (isConflict(onDisk, options.baseline, text)) return { outcome: 'conflict' }
  }

  const original = await stat(filePath).catch(() => null)
  const temp = join(dirname(filePath), `.stewardx-${randomUUID()}.tmp`)
  try {
    const handle = await open(temp, 'w')
    try {
      await handle.writeFile(text, 'utf8')
      if (original !== null) await handle.chmod(original.mode & 0o7777)
    } finally {
      await handle.close()
    }
    await rename(temp, filePath)
    return { outcome: 'written' }
  } catch (error) {
    await unlink(temp).catch(() => undefined)
    return { outcome: 'failed', message: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * True for `.git/objects/…` and `.git/subtree-cache/…` below the root — the churn a single `git
 * status` produces by the hundred. The rule is the survey's: find the *first* `.git` component and
 * look at the one after it, so a submodule's `.git/modules/dep/objects/…` is kept while a nested
 * repo's `sub/.git/objects/…` is dropped, matching VS Code's `.git/objects/**` glob.
 */
export function isHighChurnGitInternal(relativePath: string): boolean {
  const components = relativePath.split('/')
  const index = components.indexOf('.git')
  if (index < 0) return false
  const next = components[index + 1]
  return next !== undefined && HIGH_CHURN_GIT_SUBDIRS.has(next)
}

/**
 * Whether one reported path could have changed what the browser draws.
 *
 * Two rules are re-derived from FSEvents rather than transliterated, because `fs.watch` hands back
 * a different path shape — a path *relative* to the root, verified on macOS to be nested and
 * `/`-separated (`a/b/c/deep.txt`), never absolute:
 *
 * - "strictly beneath the root" survives, because the root still names itself: node's docs allow a
 *   `null` filename, and the first batch after a watch starts also reports the root under its own
 *   basename. Joining onto the root and asking `relativeTo` rejects the empty, `.` and `..`-escaping
 *   spellings in one test, so a batch of pure `.git/` churn cannot rebuild the tree by naming the
 *   root alone (f-207).
 *   The one spelling it cannot separate is the cold-start report of the root under its own
 *   basename, which is indistinguishable from a real top-level entry of that name. That costs one
 *   redundant rebuild on the first batch after a watch starts and nothing after it: node reports
 *   only the leaf path once the watch is warm.
 * - Stripping a leading `/private` does not survive: Foundation needed it because resolving a
 *   *deleted* leaf leaves the prefix on while a live one has it resolved away. These paths are
 *   relative and are joined onto the root exactly as the caller spelled it, so the two spellings
 *   never meet.
 */
export function affectsTree(root: string, relativePath: string): boolean {
  const relative = relativeTo(join(root, relativePath), root)
  if (relative === null) return false
  return !relative.split('/').some((component) => IGNORED_NAMES.has(component))
}

interface Watch {
  readonly watcher: FSWatcher
  readonly root: string
  /** `null` is node's "something changed, but not which file" — a coarse signal with no tree signal. */
  pending: (string | null)[]
  timer: NodeJS.Timeout | null
}

/**
 * One recursive `fs.watch` per workspace, debounced to 200 ms to match FSEvents' coalescing window.
 *
 * Two signals, for Steward's reason (survey §5): a batch that survives the high-churn git filter
 * always reports "something changed", which the viewer re-stats on, while "the tree changed" fires
 * only when a browsable path was touched — otherwise every `changeCount` re-ran a `readdir` per
 * expanded folder to rebuild an identical tree. A batch of nothing but object-store churn reports
 * neither.
 *
 * Start and stop only. Whoever opens and closes a workspace decides when to call them.
 */
export class FileWatchers {
  private readonly watches = new Map<string, Watch>()

  constructor(private readonly emit: (workspaceID: string, treeChanged: boolean) => void) {}

  /** Idempotent. A root that cannot be watched leaves the workspace silently unwatched, as Steward's does. */
  start(workspaceID: string, root: string): void {
    if (this.watches.has(workspaceID)) return
    let watcher: FSWatcher
    try {
      watcher = watch(root, { recursive: true })
    } catch {
      return
    }
    const entry: Watch = { watcher, root, pending: [], timer: null }
    this.watches.set(workspaceID, entry)
    watcher.on('change', (_type, filename) => {
      entry.pending.push(typeof filename === 'string' ? filename : null)
      if (entry.timer === null) entry.timer = setTimeout(() => this.flush(workspaceID), DEBOUNCE_MS)
    })
    watcher.on('error', () => this.stop(workspaceID))
  }

  stop(workspaceID: string): void {
    const entry = this.watches.get(workspaceID)
    if (entry === undefined) return
    this.watches.delete(workspaceID)
    if (entry.timer !== null) clearTimeout(entry.timer)
    entry.watcher.close()
  }

  private flush(workspaceID: string): void {
    const entry = this.watches.get(workspaceID)
    if (entry === undefined) return
    entry.timer = null
    const batch = entry.pending
    entry.pending = []
    const surviving = batch.filter((path) => path === null || !isHighChurnGitInternal(path))
    if (surviving.length === 0) return
    this.emit(
      workspaceID,
      surviving.some((path) => path !== null && affectsTree(entry.root, path)),
    )
  }
}
