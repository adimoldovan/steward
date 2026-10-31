import { randomUUID } from 'node:crypto'
import { watch } from 'node:fs'
import { open, readdir, readFile, realpath, rename, stat, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { isWithin, relativeTo } from '../shared/filePath.ts'
import type { DirectoryEntry, FileContents, PathKind, WatchSignal, WriteResult } from '../shared/fileSystem.ts'
import { DEFAULT_IGNORED_NAMES, extensionOf, MAX_EDITABLE_BYTES } from '../shared/fileTree.ts'
/** `data.prefix(8192).contains(0)`. */
const SNIFF_BYTES = 8192
/** `FileSystemWatcher.latency`. */
const DEBOUNCE_MS = 200
/** The wait before the first restart of a watch that errored. It doubles for each later error. */
const RESTART_MS = 1000
/** Restarts before the next error leaves a workspace unwatched, until it is selected again or `rescan` runs. */
const MAX_RESTARTS = 5
/** A batch the watcher cannot describe: re-list, re-read and re-status everything. */
const EVERYTHING: WatchSignal = { paths: null, treeChanged: true, statusChanged: true, refsChanged: true }
/** `highChurnGitSubdirs`. */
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

/**
 * `FileViewerView.previewState`'s live stat, on this side of the bridge
 * because the renderer has no `node:fs`. Symlinks are followed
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
 * both read as `[]`, on purpose — permission-denied is "an empty expandable folder, not an
 * error" — so nothing in its own return value says whether there was ever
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
 * One known ceiling, kept on purpose: a 99 MB image is copied into the renderer and held in a blob
 * for as long as it is on screen. A second, smaller preview cap would be a number nobody can
 * justify and would turn files the app can perfectly well draw into a "too large" notice. The
 * editable cap is one number, applied once, and it is the one that bounds the bridge; give the
 * preview its own only when a real file has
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

/**
 * The real paths of `root`, of `dirPath`, and of every directory between them — the ancestor set a
 * cycle-closing symlink is tested against. `FileNode` threads this down the tree as it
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
    const isDirectory = await isExpandableDirectory(dirent, path, ancestors, inside.realRoot)
    entries.push(dirent.isSymbolicLink() ? { path, name, isDirectory, isSymlink: true } : { path, name, isDirectory })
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

/**
 * `ignoreBOM: true` means "hand the BOM back as U+FEFF", which is what `String(data:encoding:.utf8)`
 * does. `fatal: true` is the whole point: an invalid byte must fail the decode, never be replaced,
 * because a lossy decode is a file the editor would silently corrupt on save.
 */
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/**
 * The classification order, whose precedence is load-bearing: the size test runs before a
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

export interface WriteOptions {
  /** The text the buffer was last known to match on disk. `null` when there is no baseline yet. */
  readonly baseline: string | null
  /** Skips the conflict check — the "Overwrite" answer to the conflict alert. */
  readonly force: boolean
}

/**
 * `FileDocument.isConflict` verbatim: a conflict only when the disk agrees with neither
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
 * Whether Foundation's atomic write keeps the replaced file's permissions was never pinned down,
 * so this pins it rather than inheriting the doubt: the temp file is `fchmod`-ed to the original's
 * mode before the rename. A file that did not exist keeps whatever the umask gives it.
 *
 * Known and deliberate: a `filePath` that is a symlink is *replaced* by the rename, not written
 * through. The classification and mode above still follow the link — only the final rename does
 * not. Writing through would mean resolving the link and re-running containment on the target,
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
  const temp = join(dirname(filePath), `.steward-${randomUUID()}.tmp`)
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
 * status` produces by the hundred. The rule: find the *first* `.git` component and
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
 * `fs.watch` reports a path *relative* to the root — nested and `/`-separated (`a/b/c/deep.txt`),
 * never absolute. The path is joined onto the root and passed to `relativeTo`, which rejects the
 * empty, `.` and `..`-escaping spellings in one test, so a batch of pure `.git/` churn cannot
 * rebuild the tree by naming the root alone (f-207).
 *
 * Known ceiling: a cold-start batch may report the root under its own basename, which is
 * indistinguishable from a real top-level entry of that name. That costs at most one redundant
 * rebuild on the first batch after a watch starts — node reports only the leaf once the watch is
 * warm — and whether it happens is FSEvents' choice, which is why the ceiling is pinned over
 * `batchSignal` rather than over a live watch.
 */
export function affectsTree(root: string, relativePath: string): boolean {
  const relative = relativeTo(join(root, relativePath), root)
  if (relative === null) return false
  return !relative.split('/').some((component) => IGNORED_NAMES.has(component))
}

/**
 * Names a repository almost never commits, and that a tool at work writes many files a second under.
 * A subset of `IGNORED_NAMES`: `target`, `Pods` and `Carthage` are hidden from the browser, but a
 * repository often tracks them.
 */
const NEVER_TRACKED_NAMES = new Set([
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.mypy_cache',
  '.pytest_cache',
  '.gradle',
  'DerivedData',
  '.build',
  '.DS_Store',
])

/**
 * Whether one reported path could change what `git status` prints.
 *
 * ponytail: goes by name, not by the repo's ignore rules, so a repository that does track a
 * `node_modules/` will not see a change inside it until some other write. Ask `git check-ignore` if
 * one ever does.
 */
export function affectsStatus(root: string, relativePath: string): boolean {
  const relative = relativeTo(join(root, relativePath), root)
  if (relative === null) return true
  return !relative.split('/').some((component) => NEVER_TRACKED_NAMES.has(component))
}

/**
 * Whether one reported path could change what the commit history reads: a ref, `HEAD`,
 * `packed-refs`, or the repository's `config`, which holds each branch's upstream.
 */
export function movesRef(relativePath: string): boolean {
  const components = relativePath.split('/')
  const index = components.indexOf('.git')
  if (index < 0) return false
  const below = components.slice(index + 1)
  const base = below.at(-1)
  return base === 'HEAD' || base === 'packed-refs' || below.includes('refs') || below.join('/') === 'config'
}

/**
 * The whole batch-to-signal decision, pure so it can be tested without a clock. `null` means the
 * batch is nothing but object-store churn and earns no signal at all.
 *
 * `refsVisible` is whether the root holds its repository's `.git` directory. When it does not — a
 * workspace in a repo's subfolder, or one whose `.git` is a file — a ref moves outside the watch,
 * so every status change is reported as a possible ref change too.
 *
 * An unknown filename — node's docs allow one, and it is the only thing FSEvents' bare-root report
 * becomes here — poisons the whole batch: the path set cannot be trusted, and the tree is assumed
 * changed. Failing safe costs one `readdir` per expanded folder; failing unsafe leaves the browser
 * showing a tree that no longer exists until something else happens to fire.
 */
export function batchSignal(root: string, batch: readonly (string | null)[], refsVisible = true): WatchSignal | null {
  const surviving = batch.filter((path) => path === null || !isHighChurnGitInternal(path))
  if (surviving.length === 0) return null
  if (surviving.includes(null)) return { paths: null, treeChanged: true, statusChanged: true, refsChanged: true }

  const known = surviving.filter((path): path is string => path !== null)
  const statusChanged = known.some((path) => affectsStatus(root, path))
  return {
    paths: [...new Set(known.map((path) => join(root, path)))],
    treeChanged: known.some((path) => affectsTree(root, path)),
    statusChanged,
    refsChanged: refsVisible ? known.some(movesRef) : statusChanged,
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
  readonly refsVisible: boolean
  pending: (string | null)[]
  timer: NodeJS.Timeout | null
}

/**
 * One recursive `fs.watch` per workspace, debounced to 200 ms to match FSEvents' coalescing window.
 *
 * `treeChanged` is split out from the emission itself: otherwise every change re-ran a `readdir`
 * per expanded folder to rebuild an identical tree. A batch of nothing but object-store churn
 * reports neither.
 *
 * Whoever opens and closes a workspace calls `start` and `stop`. A watch that errors is restarted
 * here, with a doubling delay, and given up on at the error after its `MAX_RESTARTS`th restart.
 */
export class FileWatchers {
  private readonly watches = new Map<string, Watch>()
  /** Which workspaces should be watched, which is not yet which ones are — see `start`. */
  private readonly wanted = new Set<string>()
  private readonly restarts = new Map<string, NodeJS.Timeout>()
  /**
   * Errors since the caller started the workspace, or since `rescan` revived it. A delivered event
   * does not clear it: a restart makes the renderer run `git status`, whose own writes would then
   * reset the count every time.
   */
  private readonly failures = new Map<string, number>()
  /** Workspaces past `MAX_RESTARTS`, kept so `rescan` can give them a fresh set of tries. */
  private readonly givenUp = new Map<string, { root: string; refsWatchedElsewhere: boolean | Promise<boolean> }>()

  constructor(
    private readonly emit: (workspaceID: string, signal: WatchSignal) => void,
    private readonly startWatch: StartWatch = (root) => watch(root, { recursive: true }),
  ) {}

  /**
   * Idempotent. A root that cannot be watched leaves the workspace unwatched.
   *
   * `root` may still be resolving, because the caller looks it up from a workspace id. The intent is
   * recorded before that settles and re-checked after, so a `stop` arriving in between wins: without
   * it a workspace closed during the lookup would leave a recursive watch over its whole tree that
   * nothing ever stops, still broadcasting at a renderer that has moved on.
   *
   * `refsWatchedElsewhere` is for a workspace whose refs another watcher already reports — a git
   * worktree's live in its parent's `.git` — so a root without a `.git` directory need not treat
   * every status change as a ref change. It is read once, here: if that other watch fails later,
   * the commit history goes stale until the pane's Refresh button, a workspace switch, or `rescan`.
   */
  async start(
    workspaceID: string,
    root: string | Promise<string | null>,
    refsWatchedElsewhere: boolean | Promise<boolean> = false,
  ): Promise<void> {
    this.wanted.add(workspaceID)
    this.givenUp.delete(workspaceID)
    this.cancelRestart(workspaceID)
    const resolved = await root
    if (this.watches.has(workspaceID)) return
    const refsVisible =
      resolved !== null &&
      ((await refsWatchedElsewhere) || (await stat(join(resolved, '.git')).then((s) => s.isDirectory(), () => false)))
    if (!this.wanted.has(workspaceID) || this.watches.has(workspaceID)) return
    if (resolved === null) {
      this.wanted.delete(workspaceID)
      return
    }

    let watcher: WatchHandle
    try {
      watcher = this.startWatch(resolved)
    } catch {
      // A restart keeps its retries: `fs.watch` throws at once when it is out of handles.
      if (this.failures.has(workspaceID)) this.scheduleRestart(workspaceID, resolved, refsWatchedElsewhere)
      else this.wanted.delete(workspaceID)
      return
    }
    const entry: Watch = { watcher, root: resolved, refsVisible, pending: [], timer: null }
    this.watches.set(workspaceID, entry)
    watcher.on('change', (_type, filename) => {
      entry.pending.push(typeof filename === 'string' ? filename : null)
      if (entry.timer === null) entry.timer = setTimeout(() => this.flush(workspaceID), DEBOUNCE_MS)
    })
    watcher.on('error', () => {
      if (this.watches.get(workspaceID) !== entry) return
      this.close(workspaceID)
      this.scheduleRestart(workspaceID, resolved, refsWatchedElsewhere)
    })
  }

  stop(workspaceID: string): void {
    this.wanted.delete(workspaceID)
    this.failures.delete(workspaceID)
    this.givenUp.delete(workspaceID)
    this.cancelRestart(workspaceID)
    this.close(workspaceID)
  }

  /** Events are lost while the watch is down, so a restart reports everything as changed. */
  private scheduleRestart(workspaceID: string, root: string, refsWatchedElsewhere: boolean | Promise<boolean>): void {
    const failures = (this.failures.get(workspaceID) ?? 0) + 1
    this.failures.set(workspaceID, failures)
    if (failures > MAX_RESTARTS) {
      // One last re-read, since the batch the closed watch held was dropped with it.
      this.wanted.delete(workspaceID)
      this.givenUp.set(workspaceID, { root, refsWatchedElsewhere })
      this.emit(workspaceID, EVERYTHING)
      return
    }
    const timer = setTimeout(() => {
      this.restarts.delete(workspaceID)
      this.restart(workspaceID, root, refsWatchedElsewhere)
    }, RESTART_MS * 2 ** (failures - 1))
    this.restarts.set(workspaceID, timer)
  }

  private restart(workspaceID: string, root: string, refsWatchedElsewhere: boolean | Promise<boolean>): void {
    void this.start(workspaceID, root, refsWatchedElsewhere).then(() => {
      if (this.watches.has(workspaceID)) this.emit(workspaceID, EVERYTHING)
    })
  }

  private cancelRestart(workspaceID: string): void {
    clearTimeout(this.restarts.get(workspaceID))
    this.restarts.delete(workspaceID)
  }

  /**
   * Tells every watched workspace that anything may have changed. For the app's return to the
   * foreground: FSEvents can drop an event, and a dropped one leaves the browser wrong until the
   * next change happens to land in the same folder. A workspace whose watch was given up on gets
   * a fresh set of restarts instead.
   */
  rescan(): void {
    for (const workspaceID of this.watches.keys()) this.emit(workspaceID, EVERYTHING)
    for (const [workspaceID, { root, refsWatchedElsewhere }] of [...this.givenUp]) {
      this.failures.set(workspaceID, 0)
      this.restart(workspaceID, root, refsWatchedElsewhere)
    }
  }

  private close(workspaceID: string): void {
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
    const signal = batchSignal(entry.root, batch, entry.refsVisible)
    if (signal !== null) this.emit(workspaceID, signal)
  }
}
