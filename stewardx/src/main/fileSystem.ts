import { randomUUID } from 'node:crypto'
import { watch } from 'node:fs'
import { open, readdir, readFile, realpath, rename, stat, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { isWithin, relativeTo } from '../shared/filePath.ts'
import { DEFAULT_IGNORED_NAMES, extensionOf, MAX_EDITABLE_BYTES } from '../shared/fileTree.ts'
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
 * Hands back the resolved root rather than the path, which the caller already has: `listDirectory`
 * needs it to judge its entries, and resolving it twice would be the same syscall for nothing. The
 * path itself is never rewritten to its real spelling, because a directory symlink is browsed
 * *through the link*.
 */
async function contained(root: string, path: string): Promise<{ realRoot: string } | null> {
  if (!isWithin(path, root)) return null
  const realRoot = await realpath(root).catch(() => null)
  if (realRoot === null) return null
  const real = await resolveExistingPrefix(path)
  if (real === null || !isWithin(real, realRoot)) return null
  return { realRoot }
}

/** A file about to be created has no real path of its own, so its parent's stands in for it. */
async function resolveExistingPrefix(path: string): Promise<string | null> {
  const direct = await realpath(path).catch(() => null)
  if (direct !== null) return direct
  const parent = await realpath(dirname(path)).catch(() => null)
  return parent === null ? null : join(parent, basename(path))
}

/** The same containment boundary `listDirectory`/`readFileContents`/`writeFileContents` enforce, for callers that only need a yes/no (e.g. revealing a path in Finder). */
export async function isContained(root: string, path: string): Promise<boolean> {
  return (await contained(root, path)) !== null
}

/** What a path is right now, which is the only thing the viewer routes its top level on. */
export type PathKind = 'file' | 'directory' | 'missing'

/**
 * `FileViewerView.previewState`'s live stat (survey-viewer §1.4), on this side of the bridge
 * because the renderer has no `node:fs`. Symlinks are followed, as Steward follows them
 * deliberately — `.isDirectoryKey` "describes the link itself, not its target" — and the path is
 * never rewritten to its real spelling, so what the caller gets back describes the path it named.
 *
 * A path the boundary refuses is `missing` rather than a fourth case: the viewer's answer to a
 * refused path and to a vanished one is the same empty state, and a distinct kind would only be a
 * distinction the caller then has to collapse itself.
 */
export async function pathKind(root: string, path: string): Promise<PathKind> {
  if ((await contained(root, path)) === null) return 'missing'
  const info = await stat(path).catch(() => null)
  if (info === null) return 'missing'
  return info.isDirectory() ? 'directory' : 'file'
}

/**
 * Whether `path` is a directory that can actually be listed — contained, present, and a directory.
 * `listDirectory` deliberately can't answer this itself: an unreadable directory and a missing one
 * both read as `[]`, on purpose (survey §1 — Steward treats permission-denied as "an empty
 * expandable folder, not an error"), so nothing in its own return value says whether there was ever
 * a directory there at all. That distinction matters exactly once — telling a workspace root on a
 * dead mount apart from a workspace root that is genuinely empty — which is what this exists for.
 */
export async function isListableDirectory(root: string, path: string): Promise<boolean> {
  return (await pathKind(root, path)) === 'directory'
}

/**
 * The raw bytes of one file, for the image and PDF previews — which cannot take a `file://` URL and
 * so are handed a blob the renderer builds from these. Same containment boundary as every other
 * read; `null` covers a refused path, an unreadable one, and one over the editable cap alike, which
 * is all the caller can do anything with. The cap is not the preview's own rule so much as a bound
 * on what may cross the bridge at once: routing only asks for a file `readFileContents` already
 * classified below it.
 *
 * That leaves one known ceiling, kept on purpose: a 99 MB image is copied into the renderer and held
 * in a blob for as long as it is on screen, where Steward paid nothing because it handed the file to
 * QuickLook. A second, smaller preview cap would be a number nobody can justify and would turn files
 * the app can perfectly well draw into a "too large" notice. The editable cap is one number, applied
 * once, and it is the one that bounds the bridge; give the preview its own only when a real file has
 * actually hurt.
 */
export async function readFileBytes(root: string, filePath: string): Promise<Uint8Array | null> {
  if ((await contained(root, filePath)) === null) return null
  // Stat first, as `readFileContents` does and for its reason: reading a file to find out it is too
  // big allocates the whole thing to throw it away. The re-check after the read is the backstop for
  // a file that grew in between.
  const info = await stat(filePath).catch(() => null)
  if (info !== null && info.isFile() && info.size > MAX_EDITABLE_BYTES) return null
  const data = await readFile(filePath).catch(() => null)
  if (data === null || data.length > MAX_EDITABLE_BYTES) return null
  return data
}

export interface DirectoryEntry {
  readonly path: string
  readonly name: string
  readonly isDirectory: boolean
}

/**
 * What `files:list` actually hands the renderer — `listDirectory`'s bare array plus the one bit it
 * can't express: whether there was a listable directory there at all. `unavailable` covers a missing
 * path, a plain file, and a path outside the root alike; `ok` with zero entries covers both a
 * genuinely empty directory and one that exists but can't be read (the deliberate Task 4 rule).
 */
export type ListResult = { readonly kind: 'ok'; readonly entries: readonly DirectoryEntry[] } | { readonly kind: 'unavailable' }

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
  const inside = await contained(root, dirPath)
  if (inside === null) return []
  const dirents = await readdir(dirPath, { withFileTypes: true }).catch(() => null)
  if (dirents === null) return []

  const ancestors = await ancestorRealPaths(root, dirPath)
  const entries: DirectoryEntry[] = []
  for (const dirent of dirents) {
    const name = dirent.name
    if (IGNORED_NAMES.has(name)) continue
    const path = join(dirPath, name)
    entries.push({ path, name, isDirectory: await isExpandableDirectory(dirent, path, ancestors, inside.realRoot) })
  }
  return entries
}

/**
 * Whether this entry gets a disclosure triangle. Not simply "is it a directory": a symlink earns
 * one only if expanding it would list something. A link that closes a cycle would recurse for ever,
 * and a link out of the workspace lists empty because containment refuses it — a triangle over
 * either is a promise the listing cannot keep.
 */
async function isExpandableDirectory(
  dirent: { isSymbolicLink(): boolean; isDirectory(): boolean },
  path: string,
  ancestors: ReadonlySet<string>,
  realRoot: string,
): Promise<boolean> {
  if (!dirent.isSymbolicLink()) return dirent.isDirectory()
  const real = await realpath(path).catch(() => null)
  if (real === null) return false
  if (!isWithin(real, realRoot)) return false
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
  const nonText: FileContents = { kind: 'nonText', extension: extensionOf(basename(filePath)) }

  const info = await stat(filePath).catch(() => null)
  if (info !== null && info.isFile() && info.size > MAX_EDITABLE_BYTES) {
    return { kind: 'tooLarge', byteCount: info.size }
  }

  const data = await readFile(filePath).catch(() => null)
  if (data === null) return nonText
  if (data.length > MAX_EDITABLE_BYTES) return { kind: 'tooLarge', byteCount: data.length }
  if (data.subarray(0, SNIFF_BYTES).includes(0)) return nonText

  try {
    return { kind: 'text', text: utf8.decode(data) }
  } catch {
    return nonText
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
 *
 * Known and deliberate: a `filePath` that is a symlink is *replaced* by the rename, not written
 * through. Steward's `Data.write(options: .atomic)` does the same, so this is parity rather than a
 * regression, and the classification and mode above still follow the link — only the final rename
 * does not. Writing through would mean resolving the link and re-running containment on the target,
 * which buys nothing the boundary does not already have.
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

/**
 * One debounced batch, turned into what the renderer is told. Steward's three signals (survey §5),
 * minus the coarse counter that this shape makes redundant: an emission *is* "something changed".
 */
export interface WatchSignal {
  /**
   * Absolute paths of everything the batch touched, deduplicated — the signal Steward never
   * coalesces, because a document reload has to know whether *its* file was among them. `null` is
   * "something changed and the watcher cannot say what": re-check everything.
   */
  readonly paths: readonly string[] | null
  /** Whether the browser must re-list. */
  readonly treeChanged: boolean
}

/**
 * The whole batch-to-signal decision, pure so it can be tested without a clock. `null` means the
 * batch is nothing but object-store churn and earns no signal at all.
 *
 * An unknown filename — node's docs allow one, and it is the only thing FSEvents' bare-root report
 * becomes here — poisons the whole batch: the path set cannot be trusted, and the tree is assumed
 * changed. Failing safe costs one `readdir` per expanded folder; failing unsafe leaves the browser
 * showing a tree that no longer exists until something else happens to fire.
 */
export function batchSignal(root: string, batch: readonly (string | null)[]): WatchSignal | null {
  const surviving = batch.filter((path) => path === null || !isHighChurnGitInternal(path))
  if (surviving.length === 0) return null
  if (surviving.includes(null)) return { paths: null, treeChanged: true }

  const known = surviving.filter((path): path is string => path !== null)
  return {
    paths: [...new Set(known.map((path) => join(root, path)))],
    treeChanged: known.some((path) => affectsTree(root, path)),
  }
}

/** Just enough of `fs.FSWatcher` to run one, so a test can drive the parts a real one cannot reach. */
export interface WatchHandle {
  on(event: 'change', listener: (eventType: string, filename: string | null) => void): unknown
  on(event: 'error', listener: (error: unknown) => void): unknown
  close(): void
}

export type StartWatch = (root: string) => WatchHandle

interface Watch {
  readonly watcher: WatchHandle
  readonly root: string
  pending: (string | null)[]
  timer: NodeJS.Timeout | null
}

/**
 * One recursive `fs.watch` per workspace, debounced to 200 ms to match FSEvents' coalescing window.
 *
 * `treeChanged` is split out from the emission itself for Steward's reason (survey §5): otherwise
 * every change re-ran a `readdir` per expanded folder to rebuild an identical tree. A batch of
 * nothing but object-store churn reports neither.
 *
 * Start and stop only. Whoever opens and closes a workspace decides when to call them.
 */
export class FileWatchers {
  private readonly watches = new Map<string, Watch>()
  /** Which workspaces should be watched, which is not yet which ones are — see `start`. */
  private readonly wanted = new Set<string>()

  constructor(
    private readonly emit: (workspaceID: string, signal: WatchSignal) => void,
    private readonly startWatch: StartWatch = (root) => watch(root, { recursive: true }),
  ) {}

  /**
   * Idempotent. A root that cannot be watched leaves the workspace silently unwatched, as Steward's
   * does.
   *
   * `root` may still be resolving, because the caller looks it up from a workspace id. The intent is
   * recorded before that settles and re-checked after, so a `stop` arriving in between wins: without
   * it a workspace closed during the lookup would leave a recursive watch over its whole tree that
   * nothing ever stops, still broadcasting at a renderer that has moved on.
   */
  async start(workspaceID: string, root: string | Promise<string | null>): Promise<void> {
    this.wanted.add(workspaceID)
    const resolved = await root
    if (!this.wanted.has(workspaceID) || this.watches.has(workspaceID)) return
    if (resolved === null) {
      this.wanted.delete(workspaceID)
      return
    }

    let watcher: WatchHandle
    try {
      watcher = this.startWatch(resolved)
    } catch {
      this.wanted.delete(workspaceID)
      return
    }
    const entry: Watch = { watcher, root: resolved, pending: [], timer: null }
    this.watches.set(workspaceID, entry)
    watcher.on('change', (_type, filename) => {
      entry.pending.push(typeof filename === 'string' ? filename : null)
      if (entry.timer === null) entry.timer = setTimeout(() => this.flush(workspaceID), DEBOUNCE_MS)
    })
    watcher.on('error', () => this.stop(workspaceID))
  }

  stop(workspaceID: string): void {
    this.wanted.delete(workspaceID)
    const entry = this.watches.get(workspaceID)
    if (entry === undefined) return
    this.watches.delete(workspaceID)
    if (entry.timer !== null) clearTimeout(entry.timer)
    entry.watcher.close()
  }

  /** Whether `workspaceID` is being watched right now, which a pending `start` does not yet make true. */
  isWatching(workspaceID: string): boolean {
    return this.watches.has(workspaceID)
  }

  private flush(workspaceID: string): void {
    const entry = this.watches.get(workspaceID)
    if (entry === undefined) return
    entry.timer = null
    const batch = entry.pending
    entry.pending = []
    const signal = batchSignal(entry.root, batch)
    if (signal !== null) this.emit(workspaceID, signal)
  }
}
