import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { DEFAULT_CLAUDE_COMMAND } from '../shared/claudeCommand.ts'
import { parseConfig, serializeConfig, type ConfigDocument } from '../shared/configFile.ts'
import type { ColumnRatios, ReadResult } from '../shared/configStore.ts'
import type { Tab, TabsSnapshot } from '../shared/fileTabs.ts'
import { decodeIdleEviction, DISABLED, type IdleEvictionConfig } from '../shared/idleEviction.ts'
import { clampSidebarWidth, SIDEBAR_DEFAULT_PX } from '../shared/sidebarWidth.ts'
import type { MutateOutcome, MutationResult } from '../shared/workspaceMutate.ts'
import type { Workspace } from '../shared/workspace.ts'
import { expandTilde, isArchived } from '../shared/workspace.ts'
import { standardize } from '../shared/filePath.ts'
import { decodeStartCommands, handoverCommand, type StartCommands } from '../shared/startCommands.ts'
import { configDir } from './paths.ts'
import { SerialQueue } from './serialQueue.ts'

const WORKSPACES_FILE = 'workspaces.json'
const SIDEBAR_STATE_FILE = 'sidebar-state.json'
const FOLDED_WORKTREES_FILE = 'folded-worktrees.json'
const OPEN_ON_HOLD_FILE = 'open-on-hold.json'
const SPLIT_RATIO_FILE = 'split-ratio.json'
const MARKDOWN_PREVIEW_RATIO_FILE = 'markdown-preview-ratio.json'
const TASKS_RATIO_FILE = 'tasks-ratio.json'
const SIDEBAR_WIDTH_FILE = 'sidebar-width.json'
const EVEN_SPLIT = 0.5
const WORD_WRAP_FILE = 'word-wrap.json'
/** `@AppStorage("editorWrapLines")`, whose default is `false`. */
const DEFAULT_WORD_WRAP = false
const FILE_TREE_VISIBLE_FILE = 'file-tree-visible.json'
const SIDEBAR_VISIBLE_FILE = 'sidebar-visible.json'
const WORKTREES_FOLDER_FILE = 'worktrees-folder.json'
const CLAUDE_COMMAND_FILE = 'claude-command.json'
const START_COMMANDS_FILE = 'start-commands.json'
const TASKS_FOLDER_FILE = 'tasks-folder.json'
const LAYOUT_FILE = 'layout.json'
const OPEN_FILES_FILE = 'open-files.json'

async function isGitRepo(expandedPath: string): Promise<boolean> {
  try {
    await stat(join(expandedPath, '.git'))
    return true
  } catch {
    return false
  }
}

/** Reads `workspaces.json` out of the config directory (`paths.ts`). */
export async function readWorkspaces(): Promise<ReadResult> {
  const path = join(configDir(), WORKSPACES_FILE)
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ok: true, workspaces: [] }
    }
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }

  const result = parseConfig(text, path)
  if (!result.ok) return result
  return { ok: true, workspaces: [...result.document.workspaces] }
}

/** The `idleEviction` block of Steward's `workspaces.json`. A file that is missing or does not parse reads as disabled. */
export async function readIdleEviction(): Promise<IdleEvictionConfig> {
  const path = join(configDir(), WORKSPACES_FILE)
  try {
    const result = parseConfig(await readFile(path, 'utf8'), path)
    return result.ok ? decodeIdleEviction(result.document.raw.idleEviction) : DISABLED
  } catch {
    return DISABLED
  }
}

/**
 * Every write of `workspaces.json` runs here, one at a time. Two mutations that overlap would each
 * read the same list and the second write would discard the first — a lost update with nothing to
 * report it. `gitQueue` exists for the same reason one level over, at `.git/index.lock`.
 */
const configQueue = new SerialQueue()

const changeListeners = new Set<() => void>()

/** `ipc.ts` forwards this to the renderer as `config:changed`. Returns its own disposer. */
export function onConfigChanged(listener: () => void): () => void {
  changeListeners.add(listener)
  return () => changeListeners.delete(listener)
}

function notifyConfigChanged(): void {
  for (const listener of changeListeners) {
    try {
      listener()
    } catch {
      // A broken subscriber is its own problem.
    }
  }
}

/**
 * Auxiliary-file-then-rename, matching Foundation's `Data.write(options: .atomic)`
 * — the temp file lives beside the target so the rename stays on one
 * filesystem. A failed write leaves the target untouched and cleans up its own temp file.
 *
 * Every write of `workspaces.json` lands here, so the change notification lives on its success path
 * rather than at the caller, which is where the IPC broadcast lives too.
 */
async function atomicWriteWorkspacesFile(
  contents: string | Buffer,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const dir = configDir()
  const path = join(dir, WORKSPACES_FILE)
  const tempPath = join(dir, `.${WORKSPACES_FILE}.${process.pid}.${randomUUID()}.tmp`)
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(tempPath, contents)
    await rename(tempPath, path)
  } catch (error) {
    await rm(tempPath, { force: true })
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
  // Outside the try: the file is already replaced, so nothing the listeners do may be reported as
  // a failed write. `notifyConfigChanged` guards each listener too, but that is its choice, not a
  // property this function should depend on.
  notifyConfigChanged()
  return { ok: true }
}

/**
 * Read, mutate, write, as one turn of the queue — the sequence lives here rather than in the IPC
 * handler so that no caller can read a list, be overtaken, and write its stale copy back. `apply`
 * returns `null` to refuse (`workspaceMutations.ts`'s convention), which writes nothing at all and
 * is reported as `refused`, distinguishable from a write that changed nothing. A thin wrapper over
 * `mutateWorkspacesDetailed` — same relationship as `applyMutation` over `applyMutationDetailed`
 * (`src/shared/workspaceMutate.ts`) — so the queued sequence itself exists in exactly one place.
 */
export function mutateWorkspaces(
  apply: (list: readonly Workspace[]) => Workspace[] | null,
): Promise<MutateOutcome> {
  return mutateWorkspacesDetailed((list) => {
    const next = apply(list)
    return next === null ? null : { list: next }
  })
}

/**
 * Like `mutateWorkspaces`, but for `applyMutationDetailed`: on a written outcome it also carries the
 * mutated `list` and `changedIDs` through, so `ipc.ts`'s `workspaces:mutate` handler can evict the
 * sessions of a `setWorkspaceSettings` mutation's changed ids (`sessions.ts`'s `evictWorkspace`) and
 * — for whichever of those ids is the foreground workspace — reopen it from the same in-memory list,
 * without a second disk read or a second read-mutate-write path. Neither field is part of
 * the `workspaces:mutate` reply the renderer sees; `ipc.ts` reads them and replies with plain
 * `MutateOutcome`.
 */
export function mutateWorkspacesDetailed(
  apply: (list: readonly Workspace[]) => MutationResult | null,
): Promise<MutateOutcome & { changedIDs?: string[]; pullRequestIDs?: string[]; removedIDs?: string[]; list?: Workspace[] }> {
  return configQueue.run(async () => {
    const current = await readWorkspaces()
    if (!current.ok) return { outcome: 'failed', error: current.error }
    const mutated = apply(current.workspaces)
    if (mutated === null) return { outcome: 'refused' }
    const written = await writeWorkspacesUnqueued(mutated.list)
    return written.ok
      ? {
          outcome: 'written',
          changedIDs: mutated.changedIDs,
          pullRequestIDs: mutated.pullRequestIDs,
          removedIDs: mutated.removedIDs,
          list: mutated.list,
        }
      : { outcome: 'failed', error: written.error }
  })
}

/**
 * No cached document, no `loadError` field — every write re-reads and re-parses, and
 * that parse is `canMutate`. A parse failure writes nothing and reports the error.
 */
async function writeWorkspacesUnqueued(
  workspaces: readonly Workspace[],
): Promise<{ ok: true } | { ok: false; error: string }> {
  const path = join(configDir(), WORKSPACES_FILE)
  let document: ConfigDocument
  try {
    const text = await readFile(path, 'utf8')
    const result = parseConfig(text, path)
    if (!result.ok) return { ok: false, error: result.error }
    document = result.document
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    document = { raw: {}, workspaces: [] }
  }

  return atomicWriteWorkspacesFile(serializeConfig(document, workspaces))
}

/** Off the critical path: a workspace path on a dead mount stats slowly or hangs, and must not gate the sidebar. */
export async function readGitRepoIDs(): Promise<string[]> {
  const result = await readWorkspaces()
  if (!result.ok) return []

  const home = homedir()
  const active = result.workspaces.filter((workspace) => !isArchived(workspace))
  const gitFlags = await Promise.all(active.map((workspace) => isGitRepo(expandTilde(workspace.path, home))))
  return active.filter((_workspace, index) => gitFlags[index]).map((workspace) => workspace.id)
}

/** A broken or missing UI-state file must never stop the app from starting. */
async function readStringList(file: string): Promise<string[]> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(configDir(), file), 'utf8'))
    if (!Array.isArray(parsed) || !parsed.every((entry) => typeof entry === 'string')) return []
    return parsed
  } catch {
    return []
  }
}

async function writeStringList(file: string, entries: string[]): Promise<void> {
  const dir = configDir()
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, file), JSON.stringify(entries), 'utf8')
}

export async function readCollapsedGroups(): Promise<string[]> {
  return readStringList(SIDEBAR_STATE_FILE)
}

export async function writeCollapsedGroups(names: string[]): Promise<void> {
  await writeStringList(SIDEBAR_STATE_FILE, names)
}

/** The workspace ids whose worktree rows are folded away. Same rule as the groups above: a broken
 *  or missing file reads as nothing folded. */
export async function readFoldedWorktrees(): Promise<string[]> {
  return readStringList(FOLDED_WORKTREES_FILE)
}

export async function writeFoldedWorktrees(ids: string[]): Promise<void> {
  await writeStringList(FOLDED_WORKTREES_FILE, ids)
}

/** The workspace ids whose On Hold group is open. */
export async function readOpenOnHold(): Promise<string[]> {
  return readStringList(OPEN_ON_HOLD_FILE)
}

export async function writeOpenOnHold(ids: string[]): Promise<void> {
  await writeStringList(OPEN_ON_HOLD_FILE, ids)
}

function isRatio(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 1
}

async function readRatio(file: string): Promise<number> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(configDir(), file), 'utf8'))
    return isRatio(parsed) ? parsed : EVEN_SPLIT
  } catch {
    return EVEN_SPLIT
  }
}

/** Writes land in the order they were asked for: two concurrent `writeFile`s on one file can finish either way round. */
const ratioQueue = new SerialQueue()

async function writeRatio(file: string, ratio: number): Promise<void> {
  if (!isRatio(ratio)) return
  await ratioQueue.run(async () => {
    const dir = configDir()
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, file), JSON.stringify(ratio), 'utf8')
  })
}

/** One global number, not one per workspace: two terminal panes only ever want one remembered ratio. */
export const readSplitRatio = (): Promise<number> => readRatio(SPLIT_RATIO_FILE)
export const writeSplitRatio = (ratio: number): Promise<void> => writeRatio(SPLIT_RATIO_FILE, ratio)

/** The sidebar's width in px, clamped on the way in as `readRatio` validates its own file. */
export async function readSidebarWidth(): Promise<number> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(configDir(), SIDEBAR_WIDTH_FILE), 'utf8'))
    return clampSidebarWidth(parsed)
  } catch {
    return SIDEBAR_DEFAULT_PX
  }
}

/** Shares `ratioQueue`: the same one-writer-at-a-time rule applies. */
export async function writeSidebarWidth(px: number): Promise<void> {
  await ratioQueue.run(async () => {
    const dir = configDir()
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, SIDEBAR_WIDTH_FILE), JSON.stringify(clampSidebarWidth(px)), 'utf8')
  })
}

/** The editor's share beside the markdown preview: app-wide, like the Swift app's. */
export const readMarkdownPreviewRatio = (): Promise<number> => readRatio(MARKDOWN_PREVIEW_RATIO_FILE)
export const writeMarkdownPreviewRatio = (ratio: number): Promise<void> => writeRatio(MARKDOWN_PREVIEW_RATIO_FILE, ratio)
/** The Tasks page's list/detail split, app-wide. */
export const readTasksRatio = (): Promise<number> => readRatio(TASKS_RATIO_FILE)
export const writeTasksRatio = (ratio: number): Promise<void> => writeRatio(TASKS_RATIO_FILE, ratio)

/** Every View-menu checkbox is one boolean in one file, and a broken file reads as the default. */
async function readFlag(file: string, fallback: boolean): Promise<boolean> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(configDir(), file), 'utf8'))
    return typeof parsed === 'boolean' ? parsed : fallback
  } catch {
    return fallback
  }
}

/** Serialized for the same reason `writeRatio` is: the sidebar flag has two writers — the menu item
    and the title bar's button — and two overlapping `writeFile`s on one file can interleave. */
const flagQueue = new SerialQueue()

async function writeFlag(file: string, value: boolean): Promise<void> {
  await flagQueue.run(async () => {
    const dir = configDir()
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, file), JSON.stringify(value), 'utf8')
  })
}

/** App-wide, like the Swift app's: one setting for the editor, not one per workspace or per file. */
export const readWordWrap = (): Promise<boolean> => readFlag(WORD_WRAP_FILE, DEFAULT_WORD_WRAP)
export const writeWordWrap = (wrap: boolean): Promise<void> => writeFlag(WORD_WRAP_FILE, wrap)

/** The left column's visibility: app-wide, not per workspace, and shown until it is hidden. */
export const readFileTreeVisible = (): Promise<boolean> => readFlag(FILE_TREE_VISIBLE_FILE, true)
export const writeFileTreeVisible = (visible: boolean): Promise<void> => writeFlag(FILE_TREE_VISIBLE_FILE, visible)

/** The workspace list's visibility, on the same terms. Its width is remembered separately, so a
    sidebar that comes back comes back the size it was. */
export const readSidebarVisible = (): Promise<boolean> => readFlag(SIDEBAR_VISIBLE_FILE, true)
export const writeSidebarVisible = (visible: boolean): Promise<void> => writeFlag(SIDEBAR_VISIBLE_FILE, visible)

/** Where new git worktrees go, as `<folder>/<repo>/<name>`. `null` — no file, a broken one, or a
    path that is relative or the root — is the sibling `<repo>-worktrees/` default. */
export async function readWorktreesFolder(): Promise<string | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(configDir(), WORKTREES_FOLDER_FILE), 'utf8'))
    if (typeof parsed !== 'string') return null
    const folder = expandTilde(parsed, homedir())
    if (!folder.startsWith('/')) return null
    const normalized = '/' + standardize(folder).join('/')
    return normalized === '/' ? null : normalized
  } catch {
    return null
  }
}

/**
 * The claude command every workspace that sets none of its own runs — `sv claude` for a machine
 * whose repositories are sandboxed, so the per-workspace field is an override rather than the only
 * place to say it. Read synchronously, because the spawn path that needs it is synchronous, and on
 * every spawn, so an edit applies to the next pane rather than the next launch.
 */
export function readDefaultClaudeCommand(): string {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(configDir(), CLAUDE_COMMAND_FILE), 'utf8'))
    const command = typeof parsed === 'string' ? parsed.trim() : ''
    return command === '' ? DEFAULT_CLAUDE_COMMAND : command
  } catch {
    return DEFAULT_CLAUDE_COMMAND
  }
}

/**
 * An empty command clears the setting, which reads back as `claude`. Temp file then rename, like
 * `writeWorktreesFolder` and for a sharper reason: the reader above is synchronous and on the spawn
 * path, so a truncated file caught mid-write would launch the plain `claude` this setting exists to
 * replace — unsandboxed, on the machine whose repositories the wrapper sandboxes.
 */
export async function writeDefaultClaudeCommand(command: string): Promise<void> {
  await flagQueue.run(async () => {
    const dir = configDir()
    const tempPath = join(dir, `.${CLAUDE_COMMAND_FILE}.${process.pid}.${randomUUID()}.tmp`)
    await mkdir(dir, { recursive: true })
    try {
      await writeFile(tempPath, JSON.stringify(command.trim()), 'utf8')
      await rename(tempPath, join(dir, CLAUDE_COMMAND_FILE))
    } finally {
      await rm(tempPath, { force: true })
    }
  })
}

/** The Tasks Folder setting as it was typed: blank when unset. A missing or broken file reads as blank. */
export function readTasksFolderSetting(): string {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(configDir(), TASKS_FOLDER_FILE), 'utf8'))
    return typeof parsed === 'string' ? parsed.trim() : ''
  } catch {
    return ''
  }
}

/**
 * The folder that holds `tasks.db` and the `steward` tool: the setting, or the config directory when
 * it is blank. Read on every call, synchronously like the store it serves, so a change applies at once.
 */
export function tasksFolder(): string {
  const setting = readTasksFolderSetting()
  return setting === '' ? configDir() : resolve(expandTilde(setting, homedir()))
}

/** Blank clears the setting. Temp file then rename, on `flagQueue`, like the other one-value files. */
export async function writeTasksFolder(folder: string): Promise<void> {
  await flagQueue.run(async () => {
    const dir = configDir()
    const tempPath = join(dir, `.${TASKS_FOLDER_FILE}.${process.pid}.${randomUUID()}.tmp`)
    await mkdir(dir, { recursive: true })
    try {
      await writeFile(tempPath, JSON.stringify(folder.trim()), 'utf8')
      await rename(tempPath, join(dir, TASKS_FOLDER_FILE))
    } finally {
      await rm(tempPath, { force: true })
    }
  })
}

/** The commands an Implement or Review menu item or a handover sends, blank where unset; a missing or broken file reads as all blank. */
export async function readStartCommands(): Promise<StartCommands> {
  try {
    return decodeStartCommands(JSON.parse(await readFile(join(configDir(), START_COMMANDS_FILE), 'utf8')))
  } catch {
    return decodeStartCommands(null)
  }
}

/** The command a handed-over worktree's Claude is sent, or `null` when the setting is `off`. */
export async function readHandoverCommand(): Promise<string | null> {
  return handoverCommand(await readStartCommands())
}

export async function writeStartCommands(commands: StartCommands): Promise<void> {
  await flagQueue.run(async () => {
    const dir = configDir()
    const tempPath = join(dir, `.${START_COMMANDS_FILE}.${process.pid}.${randomUUID()}.tmp`)
    await mkdir(dir, { recursive: true })
    try {
      await writeFile(tempPath, JSON.stringify({ issue: commands.issue.trim(), pullRequest: commands.pullRequest.trim(), handover: commands.handover.trim() }), 'utf8')
      await rename(tempPath, join(dir, START_COMMANDS_FILE))
    } finally {
      await rm(tempPath, { force: true })
    }
  })
}

/** Temp file then rename, on `flagQueue`: a torn write would read as the default and move new
    worktrees back beside their repos with nothing said. */
export async function writeWorktreesFolder(folder: string | null): Promise<void> {
  await flagQueue.run(async () => {
    const dir = configDir()
    const tempPath = join(dir, `.${WORKTREES_FOLDER_FILE}.${process.pid}.${randomUUID()}.tmp`)
    await mkdir(dir, { recursive: true })
    try {
      await writeFile(tempPath, JSON.stringify(folder), 'utf8')
      await rename(tempPath, join(dir, WORKTREES_FOLDER_FILE))
    } finally {
      await rm(tempPath, { force: true })
    }
  })
}

/**
 * A record keyed by workspace id.
 *
 * The debounce leads rather than trails: the first change of a burst is written straight away and
 * anything arriving in the next 250 ms is coalesced into one more write when the window closes. A
 * purely trailing debounce would need a flush at quit, and the app must register no quit handler
 * at all (`test/main/quit.test.ts`) — so the last drag before a ⌘Q is kept
 * safe by writing early instead of by writing late.
 *
 * Each write re-reads the file first, so a workspace this process never touched keeps its entry.
 */
const WRITE_DEBOUNCE_MS = 250

class DebouncedRecordFile<T> {
  private readonly pending = new Map<string, T>()
  private timer: NodeJS.Timeout | null = null

  constructor(private readonly name: string) {}

  read(): Record<string, unknown> {
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(configDir(), this.name), 'utf8'))
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
      return parsed as Record<string, unknown>
    } catch {
      return {}
    }
  }

  /** The pending value wins over what is on disk, so a read between the set and the flush is current. */
  entry(id: string): unknown {
    const pending = this.pending.get(id)
    return pending === undefined ? this.read()[id] : pending
  }

  set(id: string, value: T): void {
    this.pending.set(id, value)
    if (this.timer !== null) return
    this.write()
    this.timer = setTimeout(() => {
      this.timer = null
      if (this.pending.size > 0) this.write()
    }, WRITE_DEBOUNCE_MS)
  }

  /** Drop `id`'s entry immediately — a permanent delete's reclaim, never debounced: the id must
   *  not resurface from a pending write racing behind it. */
  delete(id: string): void {
    this.pending.delete(id)
    const remaining = this.read()
    if (!(id in remaining)) return
    delete remaining[id]
    this.writeMerged(remaining)
  }

  private write(): void {
    if (this.pending.size === 0) return
    const merged = { ...this.read(), ...Object.fromEntries(this.pending) }
    this.pending.clear()
    this.writeMerged(merged)
  }

  private writeMerged(merged: Record<string, unknown>): void {
    try {
      const dir = configDir()
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, this.name), JSON.stringify(merged), 'utf8')
    } catch {
      // Losing one write means the next change re-saves it; it never blocks the UI
      // (`WorkspaceFilesManager.persist`).
    }
  }
}

const layoutFile = new DebouncedRecordFile<ColumnRatios>(LAYOUT_FILE)
const openFilesFile = new DebouncedRecordFile<TabsSnapshot>(OPEN_FILES_FILE)

/** The permanent delete's reclaim of a worktree's persisted pane layout and open tabs — never
 *  called for an archive, which keeps its row and may come back. */
export function evictWorktreeState(workspaceID: string): void {
  layoutFile.delete(workspaceID)
  openFilesFile.delete(workspaceID)
}

function ratio(value: unknown): number | null {
  return isRatio(value) ? value : null
}

/** `null` for a workspace with nothing stored, and for a file that is missing, corrupt, or half-written. */
export function readColumnRatios(workspaceID: string): ColumnRatios | null {
  const entry = layoutFile.entry(workspaceID)
  if (typeof entry !== 'object' || entry === null) return null
  const tree = ratio('tree' in entry ? entry.tree : null)
  const viewer = ratio('viewer' in entry ? entry.viewer : null)
  if (tree === null || viewer === null) return null
  const changes = ratio('changes' in entry ? entry.changes : null)
  const remoteLists = ratio('remoteLists' in entry ? entry.remoteLists : null)
  return {
    tree,
    viewer,
    ...(changes === null ? {} : { changes }),
    ...(remoteLists === null ? {} : { remoteLists }),
  }
}

export function writeColumnRatios(workspaceID: string, ratios: ColumnRatios): void {
  const { tree, viewer, changes, remoteLists } = ratios
  if (!isRatio(tree) || !isRatio(viewer)) return
  if ((changes !== undefined && !isRatio(changes)) || (remoteLists !== undefined && !isRatio(remoteLists))) return
  layoutFile.set(workspaceID, {
    tree,
    viewer,
    ...(changes === undefined ? {} : { changes }),
    ...(remoteLists === undefined ? {} : { remoteLists }),
  })
}

function decodeTabs(entry: unknown): TabsSnapshot | null {
  if (typeof entry !== 'object' || entry === null) return null
  const openFiles = 'openFiles' in entry ? entry.openFiles : null
  if (!Array.isArray(openFiles)) return null
  const tabs: Tab[] = []
  for (const tab of openFiles as unknown[]) {
    if (typeof tab !== 'object' || tab === null) return null
    const url = 'url' in tab ? tab.url : null
    const isPreview = 'isPreview' in tab ? tab.isPreview : null
    if (typeof url !== 'string' || typeof isPreview !== 'boolean') return null
    tabs.push({ url, isPreview })
  }
  const active = 'activeURL' in entry ? entry.activeURL : null
  if (active !== null && typeof active !== 'string') return null
  return { openFiles: tabs, activeURL: active }
}

/**
 * The stored active tab, or — when its file has gone — the tab that slid into its place, clamped to
 * the last one. That is the rule `close` already uses for the tab that takes over from a closed
 * one, and it beats handing back nothing: open tabs with no active tab show an empty pane, and the
 * viewer's Cmd-W closes the window rather than a tab when nothing is active.
 */
function survivingActive(decoded: TabsSnapshot, openFiles: readonly Tab[]): string | null {
  const stored = decoded.activeURL
  if (stored === null || openFiles.some((tab) => tab.url === stored)) return stored
  const storedIndex = decoded.openFiles.findIndex((tab) => tab.url === stored)
  if (storedIndex === -1) return null
  const survivorsBefore = decoded.openFiles
    .slice(0, storedIndex)
    .filter((tab) => openFiles.some((survivor) => survivor.url === tab.url)).length
  return openFiles[Math.min(survivorsBefore, openFiles.length - 1)]?.url ?? null
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(expandTilde(path, homedir()))
    return true
  } catch {
    return false
  }
}

/**
 * The workspace's tabs as they were left, minus any whose file has since gone. `null` — restore
 * nothing — for a missing or corrupt file, and also when nothing survives the existence check, so a
 * workspace whose files all moved is left exactly as it was rather than opened empty
 * (`WorkspaceFilesSession.restore`).
 */
export async function readOpenFiles(workspaceID: string): Promise<TabsSnapshot | null> {
  const decoded = decodeTabs(openFilesFile.entry(workspaceID))
  if (decoded === null) return null
  const present = await Promise.all(decoded.openFiles.map((tab) => exists(tab.url)))
  const openFiles = decoded.openFiles.filter((_tab, index) => present[index])
  if (openFiles.length === 0) return null
  return { openFiles, activeURL: survivingActive(decoded, openFiles) }
}

/** Takes `unknown`: the payload arrives over IPC, so `decodeTabs` is the only thing that may vouch for it. */
export function writeOpenFiles(workspaceID: string, snapshot: unknown): void {
  const decoded = decodeTabs(snapshot)
  if (decoded !== null) openFilesFile.set(workspaceID, decoded)
}
