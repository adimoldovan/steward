import { accessSync, constants as fsConstants, statSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { isUtf8 } from 'node:buffer'
import { type ChildProcess, spawn } from 'node:child_process'
import { isAbsolute, join } from 'node:path'
import type { PaletteFileMatch } from '../shared/commandPalette.ts'
import { displayName, relativeTo } from '../shared/filePath.ts'
import { DEFAULT_IGNORED_NAMES } from '../shared/fileTree.ts'
import { DEFAULT_TIMEOUT_MS, FSMONITOR_OFF, GIT } from './git.ts'

/**
 * Flattens a workspace's file tree into the palette's file matches (port of
 * `WorkspaceFileEnumerator.swift`, #87/#92). The list comes from the first of three scanners that
 * succeeds, each cheaper in fidelity: `rg --files` (respects `.gitignore`, fastest), then
 * `git ls-files --cached --others --exclude-standard` (same fidelity, no extra dependency), then a
 * native walk that falls back to `NATIVE_WALK_IGNORED_NAMES`. A non-git tree with no `rg` still
 * works via tier 3. Sourcing ignores from `.gitignore` lets a tracked `build/` stay searchable while
 * spending `limit` on real source elsewhere — the file *browser* keeps its own static, conservative
 * set (`DEFAULT_IGNORED_NAMES`) by design, since over-hiding there has no un-ignore affordance.
 */

/** The most files a single enumeration returns (`WorkspaceFileEnumerator.swift:39`). */
export const DEFAULT_LIMIT = 50_000

/**
 * Hard backstop on total entries *visited* by the native walk, independent of `limit` — a tree
 * that's mostly empty directories could otherwise walk indefinitely even though `limit` bounds only
 * files (`WorkspaceFileEnumerator.swift:48`). The subprocess tiers don't need it: they stop at
 * `limit` paths read and terminate the tool.
 */
export const MAX_ENTRIES_SCANNED = 200_000

/**
 * The native walk's fallback ignore set: everything the browser hides, plus generated build/tooling
 * output the browser keeps visible. These bare names can collide with a directory a developer wrote
 * on purpose, which is why they're only the fallback used when neither ripgrep nor git can prune
 * from `.gitignore` instead (`WorkspaceFileEnumerator.swift:58-62`).
 */
export const NATIVE_WALK_IGNORED_NAMES: ReadonlySet<string> = new Set([
  ...DEFAULT_IGNORED_NAMES,
  'vendor',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.nuxt',
  '.turbo',
  '.parcel-cache',
])

const FALLBACK_BIN_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', '/opt/local/bin', '/usr/bin']

/**
 * First executable named `name` on `PATH`, then in the common Homebrew/MacPorts/system locations —
 * a GUI app launched from Finder gets the stock `/usr/bin:/bin:/usr/sbin:/sbin` PATH, which doesn't
 * include Homebrew (`WorkspaceFileEnumerator.swift:75-92`).
 */
export function findExecutable(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const directories = [...(env.PATH ?? '').split(':'), ...FALLBACK_BIN_DIRS]
  for (const directory of directories) {
    // A relative entry such as `.` would resolve inside the workspace, where a cloned repository chooses the files.
    if (!isAbsolute(directory)) continue
    const candidate = join(directory, name)
    const stats = statSync(candidate, { throwIfNoEntry: false })
    if (stats === undefined || !stats.isFile()) continue
    try {
      accessSync(candidate, fsConstants.X_OK)
    } catch {
      continue
    }
    return candidate
  }
  return null
}

let ripgrepExecutable: string | null | undefined
/** Discovered once per app run — the PATH doesn't change mid-run. */
function discoveredRipgrep(): string | null {
  if (ripgrepExecutable === undefined) ripgrepExecutable = findExecutable('rg')
  return ripgrepExecutable
}

/**
 * The palette's file matches under `root`. `ignoredNames` applies only to the native fallback tier;
 * the ripgrep/git tiers prune from `.gitignore` instead.
 */
export async function enumerateWorkspaceFiles(
  root: string,
  ignoredNames: ReadonlySet<string> = NATIVE_WALK_IGNORED_NAMES,
  limit = DEFAULT_LIMIT,
): Promise<PaletteFileMatch[]> {
  // The git tier always uses the same `/usr/bin/git` shim as the rest of the app (`GIT` in
  // `git.ts`), not a PATH search — one source of truth for "how Steward runs git".
  return scan(root, { ripgrep: discoveredRipgrep(), git: GIT, ignoredNames, limit })
}

export interface ScanTools {
  /** `null` skips the tier entirely — how tests exercise "ripgrep not installed" without depending on the machine. */
  readonly ripgrep: string | null
  readonly git: string | null
  readonly ignoredNames: ReadonlySet<string>
  readonly limit: number
  /** Overall bound on each subprocess tier (`nulSeparatedOutput`'s reason below). Defaults to `runGit`'s own timeout. */
  readonly timeoutMs?: number
}

/**
 * The tier chain, with the tools injectable so tests can pin a tier instead of depending on what's
 * installed on the machine. A tier returning `null` means "not applicable here" and falls through;
 * an *empty array* is a real answer (an empty tree).
 */
export async function scan(root: string, tools: ScanTools): Promise<PaletteFileMatch[]> {
  const { ripgrep, git, ignoredNames, limit, timeoutMs = DEFAULT_TIMEOUT_MS } = tools
  if (limit <= 0) return []
  if (ripgrep !== null) {
    const matches = await ripgrepMatches(root, ripgrep, limit, timeoutMs)
    if (matches !== null) return matches
  }
  if (git !== null) {
    const matches = await gitMatches(root, git, limit, timeoutMs)
    if (matches !== null) return matches
  }
  return nativeMatches(root, ignoredNames, limit)
}

/**
 * `rg --files` under `root`, or `null` when the tool fails (unreadable root, missing binary,
 * nonzero exit — including rg's "no files found" exit 1, where falling through gives the same empty
 * answer).
 */
async function ripgrepMatches(
  root: string,
  executable: string,
  limit: number,
  timeoutMs: number,
): Promise<PaletteFileMatch[] | null> {
  const args = [
    '--files',
    // Dotfiles like `.gitignore`/`.env` are wanted (same policy as the browser), but `--hidden`
    // would also surface VCS internals, which no `.gitignore` covers — excluded here by glob instead.
    '--hidden',
    '--glob',
    '!.git',
    '--glob',
    '!.svn',
    '--glob',
    '!.hg',
    // Deterministic behavior: don't let a user-level ripgrep config file alter the walk.
    '--no-config',
    // Honor `.gitignore` even when the workspace isn't a git repository — "adapts per project"
    // shouldn't require git.
    '--no-require-git',
    '--null',
  ]
  const paths = await nulSeparatedOutput(executable, args, root, limit, timeoutMs)
  return paths === null ? null : fileMatches(root, paths)
}

/**
 * `git ls-files --cached --others --exclude-standard` under `root`, or `null` when git fails — most
 * commonly exit 128 for "not a git repository", which is exactly the fall-through signal. Run from a
 * repo subdirectory it lists only files under it, relative to it, so a workspace rooted inside a
 * larger repo works. `--deduplicate` collapses the per-index-stage repeats `--cached` emits for a
 * conflicted file mid-merge.
 */
async function gitMatches(
  root: string,
  executable: string,
  limit: number,
  timeoutMs: number,
): Promise<PaletteFileMatch[] | null> {
  const args = [...FSMONITOR_OFF, 'ls-files', '--cached', '--others', '--exclude-standard', '--deduplicate', '-z']
  const paths = await nulSeparatedOutput(executable, args, root, limit, timeoutMs)
  return paths === null ? null : fileMatches(root, paths)
}

/** Wraps tool-emitted `root`-relative paths into palette matches without re-deriving the relative path. */
function fileMatches(root: string, relativePaths: readonly string[]): PaletteFileMatch[] {
  return relativePaths.map((path) => ({ path: join(root, path), relativePath: path }))
}

/**
 * The `fs` fallback: a recursive walk mapped to matches with their `root`-relative display paths.
 * Never fails — an unreadable or nonexistent root yields `[]`.
 */
async function nativeMatches(root: string, ignoredNames: ReadonlySet<string>, limit: number): Promise<PaletteFileMatch[]> {
  return (await nativeWalk(root, ignoredNames, limit)).map((path) => ({
    path,
    relativePath: relativeTo(path, root) ?? displayName(path),
  }))
}

/**
 * The walk itself, iterative (an explicit directory stack, not recursion) so a pathologically deep
 * tree can't blow the call stack. A symlink — to a file *or* a directory — is returned as a leaf and
 * never descended into: `readdir`'s dirents report the link itself (not its target), matching the
 * file browser's symlink-as-leaf treatment and sidestepping symlink cycles. Every other file is
 * collected until `limit` files or `maxEntriesScanned` entries are visited. An unreadable directory
 * (including the root) is simply skipped rather than thrown — an absent tree is an empty search
 * source, not an error.
 *
 * `maxEntriesScanned` defaults to the real backstop and is only ever overridden by a test, which
 * would otherwise need to create 200,000 real directory entries to exercise it.
 */
export async function nativeWalk(
  root: string,
  ignoredNames: ReadonlySet<string>,
  limit: number,
  maxEntriesScanned = MAX_ENTRIES_SCANNED,
): Promise<string[]> {
  if (limit <= 0) return []
  const files: string[] = []
  const directories = [root]
  let scanned = 0

  while (directories.length > 0) {
    const directory = directories.pop() as string
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => null)
    if (entries === null) continue

    for (const entry of entries) {
      scanned += 1
      if (scanned > maxEntriesScanned) return files
      if (ignoredNames.has(entry.name)) continue

      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        directories.push(path)
        continue
      }
      files.push(path)
      if (files.length >= limit) return files
    }
  }
  return files
}

/** The most bytes buffered while waiting for a NUL separator before a tier is judged not to be speaking the protocol. */
const MAX_PENDING_ENTRY_BYTES = 1 << 20

/**
 * Runs `executable` with `arguments` in `root` and collects its NUL-separated stdout as up to
 * `limit` strings, terminating the tool once `limit` paths have arrived so a huge tree costs `limit`
 * paths of pipe I/O, not a full listing. Returns `null` when the tool can't run, exits nonzero
 * without having been cut off at `limit`, streams `MAX_PENDING_ENTRY_BYTES` without a separator, or
 * runs past `timeoutMs` — each the caller's signal to fall through to the next tier. stderr is
 * discarded: a tier failing is expected ("not a git repository"), not noise worth logging on every
 * palette open. A non-UTF-8 entry is skipped, and so is a trailing entry with no closing NUL at EOF
 * (the tool died mid-write — a fragment, not a path).
 *
 * Resolves the moment `limit` is reached, without waiting for the process to exit: a tool whose
 * output survives it — a wrapper script, a shell function, anything that leaves a descendant holding
 * the pipe open — would otherwise never fire `close` (which waits on every stdio stream, not just the
 * process) once SIGTERM'd, hanging this promise forever with `limit` perfectly good paths already in
 * hand. That is also why the exit status plays no part in the truncated case: there is no exit status
 * to have yet. `timeoutMs` is the backstop for every other way a tool can fail to finish — including
 * a non-truncated run whose wrapper outlives its own child — the same shape as `runGit`'s timeout;
 * on expiry the tier counts as failed even if some paths had already arrived, since a scan that never
 * got to look at the rest of the tree is not a trustworthy answer to hand back as-is.
 */
function nulSeparatedOutput(
  executable: string,
  args: readonly string[],
  root: string,
  limit: number,
  timeoutMs: number,
): Promise<string[] | null> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (result: string[] | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }

    let child: ChildProcess
    try {
      child = spawn(executable, [...args], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] })
    } catch {
      finish(null)
      return
    }
    child.on('error', () => finish(null))

    const timer = setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGTERM')
      finish(null)
    }, timeoutMs)

    let buffer = Buffer.alloc(0)
    const paths: string[] = []

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return // Already resolved (truncated or timed out); ignore stragglers.
      buffer = Buffer.concat([buffer, chunk])

      let cursor = 0
      while (paths.length < limit) {
        const nulIndex = buffer.indexOf(0, cursor)
        if (nulIndex === -1) break
        const entry = buffer.subarray(cursor, nulIndex)
        cursor = nulIndex + 1
        if (entry.length > 0 && isUtf8(entry)) paths.push(entry.toString('utf8'))
      }
      buffer = buffer.subarray(cursor)

      if (paths.length >= limit) {
        if (child.exitCode === null) child.kill('SIGTERM')
        finish(paths)
        return
      }
      if (buffer.length > MAX_PENDING_ENTRY_BYTES) {
        if (child.exitCode === null) child.kill('SIGTERM')
        finish(null)
      }
    })

    child.on('close', (code) => finish(code === 0 ? paths : null))
  })
}
