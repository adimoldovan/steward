import { app, BrowserWindow, dialog, ipcMain, Menu, shell } from 'electron'
import { realpathSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import { toReferenceDate } from '../shared/configFile.ts'
import { notARepositoryStatus } from '../shared/gitStatus.ts'
import type { GitFileStatus, WorkspaceGitStatus } from '../shared/gitStatus.ts'
import { parseSessionKey } from '../shared/session.ts'
import type { CommandStatus, SessionKey } from '../shared/session.ts'
import { applyMutationDetailed, validateMutation } from '../shared/workspaceMutate.ts'
import { idsToRemove } from '../shared/workspaceMutations.ts'
import { confirmRemoveWorkspace } from './confirmRemoveWorkspace.ts'
import { FILE_TREE_MENU_ITEM_ID, SIDEBAR_MENU_ITEM_ID } from './menu.ts'
import type { MenuChannel } from '../shared/menu.ts'
import type { MutateOutcome } from '../shared/workspaceMutate.ts'
import { commandList, expandTilde, isArchived, isLiveGitWorktree, rootWorkspaces, type Workspace } from '../shared/workspace.ts'
import {
  evictWorktreeState,
  mutateWorkspacesDetailed,
  onConfigChanged,
  readCollapsedGroups,
  readFoldedWorktrees,
  readOpenOnHold,
  readColumnRatios,
  readDefaultClaudeCommand,
  readHandoverCommand,
  readStartCommands,
  readTasksFolderSetting,
  tasksFolder,
  writeTasksFolder,
  readFileTreeVisible,
  readSidebarVisible,
  readGitRepoIDs,
  readIdleEviction,
  readOpenFiles,
  readMarkdownPreviewRatio,
  readTasksRatio,
  readSidebarWidth,
  readSplitRatio,
  readWordWrap,
  readWorkspaces,
  writeCollapsedGroups,
  writeDefaultClaudeCommand,
  writeStartCommands,
  writeFoldedWorktrees,
  writeOpenOnHold,
  writeSidebarVisible,
  writeFileTreeVisible,
  writeColumnRatios,
  writeOpenFiles,
  writeMarkdownPreviewRatio,
  writeTasksRatio,
  writeSidebarWidth,
  writeSplitRatio,
  writeWordWrap,
} from './configStore.ts'
import type { ColumnRatios, ReadResult } from '../shared/configStore.ts'
import { projectRows, validNewTask, validTaskChanges } from '../shared/tasks.ts'
import { addTask, deleteTask, listTasks, prepareTasksFolder, updateTask } from './tasksStore.ts'
import type { PaletteFileMatch } from '../shared/commandPalette.ts'
import type { FileContents, ListResult, PathKind, WatchSignal, WriteResult } from '../shared/fileSystem.ts'
import type { WriteOptions } from './fileSystem.ts'
import {
  FileWatchers,
  isContained,
  isListableDirectory,
  listDirectory,
  pathKind,
  readFileBytes,
  readFileContents,
  writeFileContents,
} from './fileSystem.ts'
import { enumerateWorkspaceFiles } from './fileEnumerator.ts'
import { createEntry, moveEntry, renameEntry, trashEntry } from './fileOperations.ts'
import type { CreateKind, TrashItem } from './fileOperations.ts'
import type { CreateOutcome, MoveOutcome, RenameOutcome } from '../shared/fileOperations.ts'
import { activityKey, activityLogPath, readActivityLog } from './activityLog.ts'
import type { ActivityLogFile } from '../shared/activityLog.ts'
import { showExternalAppFailure } from './externalAppFailureDialog.ts'
import { openInITerm, openInVSCode, openWebURL } from './externalApps.ts'
import { buildCommitDiff, buildDiff } from './gitDiff.ts'
import { readCommitFiles, readGitLog } from './gitLog.ts'
import { gitQueue, repositoryRoot } from './git.ts'
import { readRepoWorkspaces, readWorkspaceLogos, repoURL } from './githubRemote.ts'
import { fetchBranch, pullBranch, pushBranch } from './gitNetwork.ts'
import { readGitStatus, RepositoryRootCache } from './gitStatus.ts'
import { discard, stage, unstage } from './gitWrite.ts'
import { overlapsRepository } from './gitWorktree.ts'
import type { DiffSide, GitDiffResult } from '../shared/gitDiff.ts'
import { EMPTY_LOG, MAX_COMMIT_LIMIT, isCommitHash } from '../shared/gitLog.ts'
import type { GitLog } from '../shared/gitLog.ts'
import type { GitNetworkOutcome, GitWriteOutcome } from '../shared/gitNetwork.ts'
import { defaultSpawn } from './pty.ts'
import type { SpawnPty } from './pty.ts'
import { showMessageBoxIn, showOpenDialogIn } from './dialog.ts'
import { clearLaunched, removeSpace } from './claudeSpaces.ts'
import { guardGate, RendererRequests, unsavedIn, type UnsavedDeps } from './quitGuard.ts'
import { RefreshOnActivation } from './refreshOnActivation.ts'
import { installChanged } from './installWatch.ts'
import { isLocalHandover, SessionManager } from './sessions.ts'
import { IdleSweep } from './idleSweep.ts'
import { AutoPullCoordinator } from './autoPull.ts'
import { WorktreeBranchWatcher } from './worktreeBranchWatcher.ts'
import { WorktreePullRequestDetector, wirePullRequestDetector } from './worktreePullRequestDetector.ts'
import { WorktreeCIStatusDetector, wireCIStatusDetector } from './worktreeCIStatusDetector.ts'
import { wirePullRequestActions } from './worktreePullRequestActions.ts'
import { wireRemoteLists } from './remoteLists.ts'
import { readGitHubIssues } from './githubIssues.ts'
import { readGitHubPullRequests, readMyPullRequests, searchGitHubPullRequests } from './githubPullRequests.ts'
import { decodeMyPullRequestsSections, decodeMyPullRequestsQuery } from '../shared/myPullRequests.ts'
import { wireLinear } from './linearIpc.ts'
import { readFizzyCards } from './fizzyCards.ts'
import { readFizzyBoardURL } from './fizzyBoardURL.ts'
import type { BranchMap } from '../shared/worktreeBranches.ts'
import { adoptNewWorktree, startAdoptedHandover, registerWorktreeHandlers, runArchivePurge } from './worktrees.ts'

/** `dialog:chooseTextFile`'s cap — comfortably past any prompt a person would type or paste, well
 *  short of what would stall the renderer shipping it across IPC into a `<textarea>`. */
export const MAX_CHOSEN_TEXT_FILE_BYTES = 1024 * 1024

/** Injectable so `npm test` never spawns a real `code`/`open` process. */
export interface ExternalLaunchers {
  readonly openInVSCode: (directory: string) => Promise<string | null>
  readonly openInITerm: (directory: string) => Promise<string | null>
}

/** What the UI-state writers accept off the renderer: a non-list is nothing, and a mixed list
 *  keeps only its strings. */
function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
}

function broadcast(channel: string, ...args: unknown[]): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(channel, ...args)
  }
}

function validKey(key: unknown): key is SessionKey {
  return typeof key === 'string' && parseSessionKey(key) !== null
}

const GIT_FILE_KINDS = new Set([
  'modified',
  'added',
  'deleted',
  'renamed',
  'copied',
  'typeChanged',
  'untracked',
  'conflicted',
])

/** The renderer's own `GitFileStatus` object, round-tripped through structured clone — validated, not trusted. */
function isGitFileStatus(value: unknown): value is GitFileStatus {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate.kind === 'string' &&
    GIT_FILE_KINDS.has(candidate.kind) &&
    typeof candidate.path === 'string' &&
    (candidate.originalPath === null || typeof candidate.originalPath === 'string') &&
    typeof candidate.pathIsValid === 'boolean'
  )
}

function isDiffSide(value: unknown): value is DiffSide {
  return value === 'staged' || value === 'unstaged'
}

/**
 * The workspace root every file operation is confined to, resolved here rather than accepted from
 * the renderer: a root the renderer could name is a boundary it could move.
 */
/** The one lookup; `workspaceRoot` below is the common case that doesn't need the name too. */
async function workspaceRootAndName(workspaceID: unknown): Promise<{ root: string; name: string } | null> {
  if (typeof workspaceID !== 'string') return null
  const result = await readWorkspaces()
  if (!result.ok) return null
  const workspace = result.workspaces.find((candidate) => candidate.id === workspaceID)
  return workspace === undefined ? null : { root: expandTilde(workspace.path, homedir()), name: workspace.name }
}

export async function workspaceRoot(workspaceID: unknown): Promise<string | null> {
  return (await workspaceRootAndName(workspaceID))?.root ?? null
}

/**
 * The renderer never expands `~` itself (it has no `homedir()`), so every path it sends across the
 * bridge needs the same treatment `workspaceRoot` already gives the root — otherwise a workspace
 * whose stored path carries a `~` renders as an empty tree the moment the renderer asks to list it.
 */
function resolveIncomingPath(path: string): string {
  return expandTilde(path, homedir())
}

/**
 * Workspaces cross the bridge with their paths already expanded. The stored spelling is
 * tilde-abbreviated (`~/code/project`), and the renderer, having no `homedir()`, cannot compare
 * it against the absolute paths every other file channel hands back — Copy Relative Path
 * silently returned an absolute path for all of them. `displayPath` keeps the stored spelling
 * alongside it, so the sidebar label needs no path arithmetic in the renderer.
 */
async function readWorkspacesForRenderer(): Promise<ReadResult> {
  const result = await readWorkspaces()
  if (!result.ok) return result
  const home = homedir()
  return {
    ok: true,
    workspaces: result.workspaces.map((workspace) => ({
      ...workspace,
      displayPath: workspace.path,
      path: expandTilde(workspace.path, home),
    })),
  }
}

function writeOptions(value: unknown): WriteOptions {
  if (typeof value !== 'object' || value === null) return { baseline: null, force: false }
  const baseline = 'baseline' in value ? value.baseline : null
  return {
    baseline: typeof baseline === 'string' ? baseline : null,
    force: 'force' in value && value.force === true,
  }
}

/** What a removal answers when the workspace grew or lost a worktree while its prompt was open. */
export const CASCADE_CHANGED =
  'The workspace’s worktrees changed while the confirmation was open. Nothing was removed — try again.'

function sameIDs(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every((id) => b.has(id))
}

let cliSource: string | null = null

function realPathOrSame(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** Where the built `steward` tool is. Unset under test, where nothing is installed. */
export function setCliSource(path: string | null): void {
  cliSource = path
}

/**
 * Installs the tool into the tasks folder and copies the project list into the database. Runs at
 * launch, after each change of the workspace list, and after a change of the folder. Returns the
 * failure as a message: a folder that cannot be written is the user's to correct.
 */
export async function prepareTasks(): Promise<string | null> {
  if (cliSource === null) return null
  const result = await readWorkspaces()
  // An unreadable list is not an empty one: the projects in the database stay.
  if (!result.ok) return null
  try {
    // The tool matches its working directory, which is always a real path, so a link in a workspace's path is resolved here.
    const rows = projectRows(result.workspaces, homedir()).map((row) => ({ ...row, path: realPathOrSame(row.path) }))
    prepareTasksFolder(tasksFolder(), cliSource, rows)
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

/**
 * Returns the session manager, which `main.ts` drains on quit. `requests` is the one
 * `main.ts` asks the renderer through for the quit guard. `spawn` and `trashItem` are
 * overridable only for tests — `trashItem` defaults to Electron's real `shell.trashItem` so a test
 * can prove that is the call `files:trash` makes, without moving anything to the real Trash.
 */
export function registerHandlers(
  spawn: SpawnPty = defaultSpawn,
  trashItem: TrashItem = (path) => shell.trashItem(path),
  launchers: ExternalLaunchers = { openInVSCode, openInITerm },
  requests: RendererRequests = new RendererRequests(ipcMain),
): SessionManager {
  const unsaved = (): UnsavedDeps =>
    unsavedIn(
      requests,
      BrowserWindow.getAllWindows()[0],
      async (parent, options) => (await showMessageBoxIn(dialog, parent, options)).response,
    )
  const sessions = new SessionManager(spawn, (state) => broadcast('terminals:state', state), isLocalHandover, readHandoverCommand)
  sessions.onData((key, data) => broadcast('terminals:data', key, data))
  sessions.onExit((key, exitCode) => broadcast('terminals:exit', key, exitCode))
  const idleSweep = new IdleSweep(sessions)
  const loadIdleEviction = (): void => void idleSweep.load(readIdleEviction)
  const keepsRunning = (workspace: Workspace): boolean => workspace.permanent && !isArchived(workspace)
  // Two reads can finish out of order; only the newest one is applied, as in `IdleSweep.load`.
  let permanentLoads = 0
  const loadPermanent = async (): Promise<Workspace[]> => {
    const load = ++permanentLoads
    const result = await readWorkspaces()
    const list = result.ok ? result.workspaces : []
    if (load === permanentLoads) idleSweep.setPermanent(new Set(list.filter((workspace) => workspace.permanent).map((workspace) => workspace.id)))
    return list
  }
  loadIdleEviction()
  onConfigChanged(loadIdleEviction)
  onConfigChanged(() => void loadPermanent())
  void loadPermanent().then((list) => {
    for (const workspace of list) {
      if (keepsRunning(workspace)) sessions.open(workspace, list)
    }
  })

  ipcMain.handle('workspaces:read', () => readWorkspacesForRenderer())
  ipcMain.handle('workspaces:gitRepos', () => readGitRepoIDs())
  ipcMain.handle('workspaces:logos', () => readWorkspaceLogos())

  // The New Worktree sheet's Folder row and Prompt tab: no folder/file picker was already exposed
  // to the renderer — `addWorkspace.ts`'s is main-process-only, for `File ▸ Add Workspace…`.
  ipcMain.handle('dialog:chooseFolder', async (_event, initialPath: unknown): Promise<string | null> => {
    const result = await showOpenDialogIn(dialog, BrowserWindow.getAllWindows()[0], {
      properties: ['openDirectory', 'createDirectory'],
      buttonLabel: 'Choose',
      message: 'Choose the folder to work in.',
      defaultPath: typeof initialPath === 'string' && initialPath !== '' ? initialPath : undefined,
    })
    if (result.canceled || result.filePaths.length !== 1) return null
    return result.filePaths[0]!
  })
  ipcMain.handle(
    'dialog:chooseTextFile',
    async (): Promise<{ fileName: string; contents: string } | 'unreadable' | null> => {
      const result = await showOpenDialogIn(dialog, BrowserWindow.getAllWindows()[0], {
        properties: ['openFile'],
        buttonLabel: 'Choose',
      })
      if (result.canceled || result.filePaths.length !== 1) return null
      const path = result.filePaths[0]!
      try {
        // A prompt file is text a person wrote or generated, comfortably under this — a picked
        // video, disk image, or multi-gigabyte log gets the same 'unreadable' the Prompt tab
        // already shows for a decode failure, rather than reading gigabytes into memory to ship
        // across IPC into a <textarea>. `stat` first so an oversized pick never reaches `readFile`.
        if ((await stat(path)).size > MAX_CHOSEN_TEXT_FILE_BYTES) return 'unreadable'
        return { fileName: basename(path), contents: await readFile(path, 'utf8') }
      } catch {
        return 'unreadable'
      }
    },
  )

  // The worktree branch cache: refreshed only at
  // explicit points, never inline per render. The watcher reads the list itself as each run starts,
  // so every trigger below can fire it with no state of its own to carry.
  const branchWatcher = new WorktreeBranchWatcher(async () => {
    const result = await readWorkspaces()
    return result.ok ? result.workspaces : null
  }, homedir())
  const refreshBranches = (): Promise<void> => branchWatcher.refresh()
  branchWatcher.onChange((map: BranchMap) => broadcast('branches:changed', map))
  // The workspaces' own watchers cannot see a commit made in a linked worktree, so the repo's
  // watcher asks every workspace of that repo to read its status again.
  branchWatcher.onRepoChange((parentID) => {
    void readWorkspaces().then((result) => {
      if (!result.ok) return
      for (const workspace of result.workspaces) {
        if (workspace.id !== parentID && workspace.parentID !== parentID) continue
        broadcast('files:changed', workspace.id, { paths: [], treeChanged: false, statusChanged: true, refsChanged: true })
      }
    })
  })
  ipcMain.handle('workspaces:branches', () => branchWatcher.branches)
  void refreshBranches()
  // Which PR each worktree's branch has. Its triggers and non-triggers live in the wiring.
  const readWorkspaceList = async (): Promise<Workspace[] | null> => {
    const result = await readWorkspaces()
    return result.ok ? result.workspaces : null
  }
  const pullRequestDetector = new WorktreePullRequestDetector(homedir())
  const pullRequests = wirePullRequestDetector({
    detector: pullRequestDetector,
    branchWatcher,
    readWorkspaces: readWorkspaceList,
    onConfigChanged,
    broadcast,
    handle: (channel, handler) => ipcMain.handle(channel, handler),
  })
  // The worktree flows' main-process half — the deps object, and the channels plus the push that
  // put it on the bus. Ships no UI; see `worktrees.ts`. Registered *above* the foreground refresher
  // below because that one purges through the handle this returns.
  const worktreeFlows = registerWorktreeHandlers(sessions, refreshBranches, broadcast, unsaved)
  // The launch half of the archive auto-purge; the foreground half rides the refresher below.
  void runArchivePurge(worktreeFlows)
  branchWatcher.onNewWorktree((parentID, path) => {
    const start = (adopted: string): void => {
      sessions.expectHandover(adopted)
      // The pane's own check refuses a tracked file; checking first keeps that row's panes closed.
      startAdoptedHandover(
        adopted,
        async () => sessions.isHandoverArmed(adopted) && (await isLocalHandover(adopted)),
        (workspace, all) => {
          if (sessions.isHandoverArmed(adopted)) sessions.open(workspace, all)
        },
      ).catch((error: unknown) => console.error('Could not start a handover', adopted, error))
    }
    adoptNewWorktree(worktreeFlows, start, parentID, path).catch((error: unknown) => {
      console.error('Could not adopt a new worktree', path, error)
    })
  })

  // Auto-pull on activate (f-103/f-171). The policy is `autoPull.ts`; what's bound here is the real
  // pull, the workspace lookup and the one git-repository predicate. Its two triggers are the
  // `workspaces:activated` send below and the foreground refresher that follows.
  const autoPull = new AutoPullCoordinator({
    home: homedir(),
    workspaces: async () => {
      const result = await readWorkspaces()
      return result.ok ? result.workspaces : []
    },
    gitRepoIDs: () => readGitRepoIDs(),
    defaultClaudeCommand: readDefaultClaudeCommand,
    overlapsRepository,
    // Queued like the manual `git:pull`: an unqueued pull would contend with a worktree add or a
    // stage on the same `.git/index.lock`.
    pull: (repo) => gitQueue.run(() => pullBranch(repo)),
    onDidPull: () => void refreshBranches(),
  })
  autoPull.onChange(() => broadcast('autoPull:state', autoPull.statuses))
  // A send, not an invoke: the renderer's selection callback wants no answer.
  ipcMain.on('workspaces:activated', (_event, id: unknown) => {
    if (typeof id === 'string') void autoPull.activate(id)
  })

  const watchers = new FileWatchers((workspaceID, signal: WatchSignal) =>
    broadcast('files:changed', workspaceID, signal),
  )
  // The app's return to the foreground, at the Activity pane's own 60s throttle (previously a
  // second, identical `RefreshOnActivation` in `main.ts`, merged here): `browser-window-focus`/
  // `-blur` fire per window; `RefreshOnActivation` turns that into one whole-app inactive→active
  // edge, and this is the one instance the branch cache, the Activity pane and the archive purge
  // all nudge off of. A third subscription to `browser-window-focus` would undo that merge, and the
  // 60s throttle is irrelevant against a 7-day retention.
  const foregroundRefresh = new RefreshOnActivation(60_000, () => {
    watchers.rescan()
    void refreshBranches()
    void pullRequests.refresh().catch(() => undefined)
    broadcast('activity:refresh')
    broadcast('remoteLists:refresh')
    void runArchivePurge(worktreeFlows)
    void autoPull.activateLast()
  })
  app.on('browser-window-focus', () => foregroundRefresh.windowFocused())
  app.on('browser-window-blur', () => foregroundRefresh.windowBlurred())
  // `install:app` ends with `open -a`: a foreground return, or `activate` when the install ran in
  // one of Steward's own panes and the app never left the front. A window that loads later asks
  // instead, since a push to a page still loading is dropped. Not `app.getAppPath()`: that is
  // `app.asar`, and Electron's `fs` gives a path in an asar a new made-up inode on every stat.
  const changed = app.isPackaged ? installChanged(process.execPath) : () => false
  ipcMain.handle('lifecycle:updateInstalled', () => changed())
  if (app.isPackaged) {
    const check = (): void => {
      if (changed()) broadcast('lifecycle:updateInstalled')
    }
    foregroundRefresh.onActiveChange((active) => {
      if (active) check()
    })
    app.on('activate', check)
  }
  // The CI poll for worktrees with an open PR. It starts inactive and goes active on the first
  // foreground edge; its triggers and non-triggers live in the wiring.
  const ciDetector = new WorktreeCIStatusDetector(homedir())
  wireCIStatusDetector({
    detector: ciDetector,
    pullRequestDetector,
    readWorkspaces: readWorkspaceList,
    onActiveChange: (listener) => foregroundRefresh.onActiveChange(listener),
    broadcast,
    handle: (channel, handler) => ipcMain.handle(channel, handler),
  })
  wirePullRequestActions({
    pullRequestDetector,
    ciDetector,
    branchWatcher,
    readWorkspaces: readWorkspaceList,
    clearWorkStatus: (id) =>
      mutateWorkspacesDetailed((list) =>
        applyMutationDetailed(list, { op: 'setWorkStatus', id, status: null }, toReferenceDate(Date.now())),
      ),
    openExternal: (url) => shell.openExternal(url),
    handle: (channel, handler) => ipcMain.handle(channel, (_event, ...args: unknown[]) => handler(...args)),
    on: (channel, listener) => ipcMain.on(channel, (_event, ...args: unknown[]) => listener(...args)),
  })
  wireRemoteLists({
    readWorkspaces: readWorkspaceList,
    home: homedir(),
    readGitHubIssues: (cwd, gh, remoteCommand) => readGitHubIssues(cwd, gh, {}, remoteCommand),
    readGitHubPullRequests: (cwd, filter, gh, remoteCommand) => readGitHubPullRequests(cwd, filter, gh, {}, remoteCommand),
    searchGitHubPullRequests: (cwd, query, gh, remoteCommand) => searchGitHubPullRequests(cwd, query, gh, {}, remoteCommand),
    readFizzyCards: (boardID, cwd, remoteCommand) => readFizzyCards(boardID, cwd, 'fizzy', {}, remoteCommand),
    readFizzyBoardURL: (boardID, cwd, remoteCommand) => readFizzyBoardURL(boardID, cwd, 'fizzy', {}, remoteCommand),
    repoURL,
    openExternal: (url) => shell.openExternal(url),
    handle: (channel, handler) => ipcMain.handle(channel, (_event, ...args: unknown[]) => handler(...args)),
    on: (channel, listener) => ipcMain.on(channel, (_event, ...args: unknown[]) => listener(...args)),
  })
  ipcMain.handle('myPullRequests:repoWorkspaces', () => readRepoWorkspaces())
  ipcMain.handle('myPullRequests:read', (_event, query: unknown, sections: unknown) =>
    readMyPullRequests(decodeMyPullRequestsQuery(query), decodeMyPullRequestsSections(sections), homedir()),
  )
  wireLinear({ handle: (channel, handler) => ipcMain.handle(channel, (_event, ...args: unknown[]) => handler(...args)) })

  ipcMain.handle('workspaces:mutate', async (_event, payload: unknown): Promise<MutateOutcome> => {
    const mutation = validateMutation(payload)
    if (mutation === null) return { outcome: 'failed', error: 'Invalid workspace mutation payload.' }
    // The read-mutate-write itself belongs to `configStore`, which serialises it: two mutations
    // landing together would otherwise both read the same list and the loser's write would vanish.
    const result = await mutateWorkspacesDetailed((list) =>
      applyMutationDetailed(list, mutation, toReferenceDate(Date.now())),
    )
    // Only `setWorkspaceSettings` ever sets `changedIDs` — the target when either resolved setting
    // changed, plus any cascaded worktree children whose resolved remote command changed
    // (f-243): a session already running under the old `claudeCommandLine`/
    // `shellCommandLine` is torn down so the next open rebuilds it. The PR detector gets a wider list:
    // those ids plus a target whose resolved `gh` command changed, which needs no session torn down.
    void pullRequests.settingsChanged(result.pullRequestIDs ?? [])
    const list = result.list ?? []
    for (const id of result.changedIDs ?? []) {
      sessions.evictWorkspace(id)
      clearLaunched(id)
      // The one id (if any) the renderer is currently looking at: left dead, its two panes would
      // show no exit notice and no restart affordance (`evictWorkspace`'s doc) — this is the
      // foreground case of the ordinary open-on-select path, run immediately rather than waiting
      // for a click away and back. A permanent workspace is reopened too: it never waits for a
      // select. `result.list` is the same in-memory list just written to disk.
      const workspace = list.find((candidate) => candidate.id === id)
      if (workspace !== undefined && (id === sessions.foregroundWorkspaceID || keepsRunning(workspace))) sessions.open(workspace, list)
    }
    // A workspace made permanent, or a permanent one unarchived, starts now rather than at the next launch.
    if (result.outcome === 'written' && (mutation.op === 'setPermanent' || mutation.op === 'unarchive')) {
      const workspace = list.find((candidate) => candidate.id === mutation.id)
      if (workspace !== undefined && keepsRunning(workspace)) sessions.open(workspace, list)
    }
    return result.outcome === 'failed' ? { outcome: 'failed', error: result.error } : { outcome: result.outcome }
  })
  /**
   * Everything a removed id leaves behind, in main's hands — the session, the persisted
   * layout and tabs, the Claude sidecar, and the renderer's own buffers, names and browser guests
   * (the push). Only ever called after a written outcome.
   */
  function evictRemoved(ids: readonly string[]): void {
    for (const id of ids) {
      sessions.evictWorkspace(id)
      sessions.forgetSeed(id)
      evictWorktreeState(id)
      removeSpace(id)
      broadcast('workspaces:evicted', id)
    }
  }

  /**
   * `Remove from Steward…`, confirmation and write in one call. Two channels
   * read the list twice, and a worktree created while the prompt was open joined the cascade
   * unasked: its buffers were never checked and its name was never in the sentence. So the cascade
   * is computed once, and the write refuses if the list no longer gives the same set. The prompt is
   * in main, not the renderer, which has no modal machinery. `guardGate` keeps this prompt and the
   * quit guard's — about the same buffers — from standing open together.
   */
  ipcMain.handle(
    'workspaces:remove',
    async (_event, id: unknown): Promise<MutateOutcome> =>
      guardGate.run(async () => {
        if (typeof id !== 'string') return { outcome: 'refused' }
        const current = await readWorkspaces()
        if (!current.ok) return { outcome: 'failed', error: current.error }
        const confirmed = idsToRemove(current.workspaces, id)
        if (!(await confirmRemoveWorkspace(unsaved(), current.workspaces, id))) return { outcome: 'refused' }
        let cascadeChanged = false
        const result = await mutateWorkspacesDetailed((list) => {
          if (!sameIDs(idsToRemove(list, id), confirmed)) {
            cascadeChanged = true
            return null
          }
          return applyMutationDetailed(list, { op: 'remove', ids: [id] }, toReferenceDate(Date.now()))
        })
        if (cascadeChanged) return { outcome: 'failed', error: CASCADE_CHANGED }
        if (result.outcome === 'written') evictRemoved(result.removedIDs ?? [])
        return result.outcome === 'failed' ? { outcome: 'failed', error: result.error } : { outcome: result.outcome }
      }, { outcome: 'refused' }),
  )
  // One broadcaster, wired at the write itself. A handler that forgets to broadcast is a
  // silent staleness bug, so this cannot live at each mutate call site.
  onConfigChanged(() => broadcast('config:changed'))
  onConfigChanged(() => {
    void readWorkspaces().then((result) => {
      if (result.ok) sessions.pruneCommands(result.workspaces)
    })
  })
  // The list loading or changing is one of the branch cache's three refresh points: a
  // worktree added or removed changes what `scanTargets` scans, and its own row's branch has to be
  // there the first time it renders, not after the next unrelated tick.
  onConfigChanged(() => void refreshBranches())
  // Auto-pull's two per-workspace maps, pruned on any list change rather than at the delete sites:
  // the throttle clock has no other way to lose a deleted workspace's entry.
  onConfigChanged(() => {
    void readWorkspaces().then((result) => {
      if (result.ok) autoPull.prune(new Set(result.workspaces.map((workspace) => workspace.id)))
    })
  })
  ipcMain.handle('uiState:collapsedGroups', () => readCollapsedGroups())
  ipcMain.handle('uiState:setCollapsedGroups', (_event, names: unknown) =>
    writeCollapsedGroups(stringList(names)),
  )
  ipcMain.handle('uiState:foldedWorktrees', () => readFoldedWorktrees())
  ipcMain.handle('uiState:setFoldedWorktrees', (_event, ids: unknown) => writeFoldedWorktrees(stringList(ids)))
  ipcMain.handle('uiState:openOnHold', () => readOpenOnHold())
  ipcMain.handle('uiState:setOpenOnHold', (_event, ids: unknown) => writeOpenOnHold(stringList(ids)))
  ipcMain.handle('uiState:splitRatio', () => readSplitRatio())
  ipcMain.handle('uiState:setSplitRatio', (_event, ratio: unknown) => {
    if (typeof ratio === 'number') return writeSplitRatio(ratio)
  })
  ipcMain.handle('uiState:sidebarWidth', () => readSidebarWidth())
  ipcMain.handle('uiState:setSidebarWidth', (_event, px: unknown) => {
    if (typeof px === 'number') return writeSidebarWidth(px)
  })
  ipcMain.handle('uiState:markdownPreviewRatio', () => readMarkdownPreviewRatio())
  ipcMain.handle('uiState:setMarkdownPreviewRatio', (_event, ratio: unknown) => {
    if (typeof ratio === 'number') return writeMarkdownPreviewRatio(ratio)
  })
  ipcMain.handle('uiState:tasksRatio', () => readTasksRatio())
  ipcMain.handle('uiState:setTasksRatio', (_event, ratio: unknown) => {
    if (typeof ratio === 'number') return writeTasksRatio(ratio)
  })
  ipcMain.handle('uiState:wordWrap', () => readWordWrap())
  ipcMain.handle('uiState:setWordWrap', (_event, wrap: unknown) => {
    if (typeof wrap === 'boolean') return writeWordWrap(wrap)
  })
  ipcMain.handle('uiState:defaultClaudeCommand', () => readDefaultClaudeCommand())
  ipcMain.handle('uiState:setDefaultClaudeCommand', (_event, command: unknown) => {
    if (typeof command === 'string') return writeDefaultClaudeCommand(command)
  })
  ipcMain.handle('uiState:startCommands', () => readStartCommands())
  ipcMain.handle('uiState:setStartCommands', (_event, commands: unknown) => {
    if (typeof commands !== 'object' || commands === null) return
    const { issue, pullRequest, handover } = commands as Record<string, unknown>
    if (typeof issue === 'string' && typeof pullRequest === 'string' && typeof handover === 'string') {
      return writeStartCommands({ issue, pullRequest, handover })
    }
  })
  void prepareTasks()
  onConfigChanged(() => void prepareTasks())
  ipcMain.handle('uiState:tasksFolder', () => readTasksFolderSetting())
  // Answers with the reason when the new folder cannot be used. A full path is kept either way,
  // so the field shows what was typed beside the reason.
  ipcMain.handle('uiState:setTasksFolder', async (_event, folder: unknown) => {
    if (typeof folder !== 'string') return null
    // A relative path would resolve against the app's working directory, which is not the user's.
    if (folder.trim() !== '' && !isAbsolute(expandTilde(folder.trim(), homedir()))) return 'Use a full path, such as /Users/Shared/steward.'
    await writeTasksFolder(folder)
    return prepareTasks()
  })
  ipcMain.handle('tasks:list', () => listTasks(tasksFolder()))
  // A task's project is a top-level workspace: the worktree actions and the command line tool both look it up there.
  const isProject = async (id: string): Promise<boolean> => {
    const result = await readWorkspaces()
    return result.ok && rootWorkspaces(result.workspaces).some((workspace) => workspace.id === id)
  }
  const isTaskID = (id: unknown): id is number => Number.isSafeInteger(id) && (id as number) > 0
  ipcMain.handle('tasks:add', async (_event, task: unknown) => {
    const valid = validNewTask(task)
    return valid === null || !(await isProject(valid.project)) ? null : addTask(tasksFolder(), valid)
  })
  ipcMain.handle('tasks:update', async (_event, id: unknown, changes: unknown) => {
    const valid = validTaskChanges(changes)
    if (!isTaskID(id) || valid === null) return null
    if (valid.project !== undefined && !(await isProject(valid.project))) return null
    return updateTask(tasksFolder(), id, valid)
  })
  ipcMain.handle('tasks:delete', (_event, id: unknown) => isTaskID(id) && deleteTask(tasksFolder(), id))
  ipcMain.handle('uiState:fileTreeVisible', () => readFileTreeVisible())
  ipcMain.handle('uiState:sidebarVisible', () => readSidebarVisible())
  // The title bar's toggle button, routed through main so the View-menu checkbox, the file on disk
  // and every window agree on one value — the menu item is the only one of the three that cannot be
  // read back from the renderer. Main echoes the change on the same channel the menu item sends, so
  // the renderer applies a click of either in exactly one place.
  // Tab ▸ Reveal in File Browser shows a hidden file tree the same way.
  const setViewToggle =
    (menuItemID: string, channel: MenuChannel, write: (visible: boolean) => Promise<void>) =>
    async (_event: unknown, visible: unknown): Promise<void> => {
      if (typeof visible !== 'boolean') return
      // The toggle applies whether or not the write lands: a read-only config directory should cost
      // the setting at the next launch, not the ability to hide the column in this one.
      const written = write(visible)
      const item = Menu.getApplicationMenu()?.getMenuItemById(menuItemID)
      if (item !== null && item !== undefined) item.checked = visible
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send(channel, visible)
      // Reported here rather than left to the renderer, which cannot tell a failed write from an
      // `invoke` that arrived before main registered the handler and so swallows both.
      await written.catch((error: unknown) => {
        dialog.showErrorBox('Update failed', error instanceof Error ? error.message : String(error))
      })
    }
  ipcMain.handle(
    'uiState:setSidebarVisible',
    setViewToggle(SIDEBAR_MENU_ITEM_ID, 'menu:toggleSidebar', writeSidebarVisible),
  )
  ipcMain.handle(
    'uiState:setFileTreeVisible',
    setViewToggle(FILE_TREE_MENU_ITEM_ID, 'menu:toggleFileTree', writeFileTreeVisible),
  )
  // Both of the per-workspace stores below validate their own payload, so a renderer that sends
  // nonsense writes nothing rather than putting nonsense in the file for the next launch to read.
  ipcMain.handle('uiState:columnRatios', (_event, workspaceID: unknown) =>
    typeof workspaceID === 'string' ? readColumnRatios(workspaceID) : null,
  )
  ipcMain.on('uiState:setColumnRatios', (_event, workspaceID: unknown, ratios: unknown) => {
    if (typeof workspaceID !== 'string' || typeof ratios !== 'object' || ratios === null) return
    // Unchecked on purpose: `writeColumnRatios` validates every field, the optional ones included.
    const { tree, viewer, changes, remoteLists } = ratios as Partial<Record<keyof ColumnRatios, unknown>>
    writeColumnRatios(workspaceID, { tree, viewer, changes, remoteLists } as ColumnRatios)
  })
  ipcMain.handle('uiState:openFiles', (_event, workspaceID: unknown) =>
    typeof workspaceID === 'string' ? readOpenFiles(workspaceID) : null,
  )
  ipcMain.on('uiState:setOpenFiles', (_event, workspaceID: unknown, snapshot: unknown) => {
    if (typeof workspaceID === 'string') writeOpenFiles(workspaceID, snapshot)
  })

  ipcMain.handle('terminals:open', async (_event, workspaceID: unknown) => {
    if (typeof workspaceID !== 'string') return
    // Every workspace click lands here and most of them are already warm, so the config read —
    // 35 KB, a parse and a full decode on a real config — is left to the one call that needs it. A
    // stopped session needs it too: `open` respawns it.
    if (sessions.hasLivePanes(workspaceID)) return
    const result = await readWorkspaces()
    if (!result.ok) return
    const workspace = result.workspaces.find((candidate) => candidate.id === workspaceID)
    if (workspace === undefined) return
    sessions.open(workspace, result.workspaces)
  })
  // The command text comes from the config, not the renderer, so an edit since the last show runs as edited.
  const runConfigCommand = async (workspaceID: string, name: string): Promise<CommandStatus> => {
    const result = await readWorkspaces()
    if (!result.ok) return 'idle'
    const workspace = result.workspaces.find((candidate) => candidate.id === workspaceID)
    const command = workspace === undefined ? undefined : commandList(workspace).find((c) => c.name === name)
    if (workspace === undefined || command === undefined) return 'idle'
    // Only a missing session: on a stopped one, this would respawn claude and the shell under views that show them exited.
    if (!sessions.isOpen(workspaceID)) sessions.open(workspace, result.workspaces)
    return sessions.runCommand(workspaceID, name, command.command)
  }
  ipcMain.handle('terminals:runCommand', (_event, workspaceID: unknown, name: unknown) =>
    typeof workspaceID === 'string' && typeof name === 'string' ? runConfigCommand(workspaceID, name) : 'idle',
  )
  ipcMain.handle('terminals:commandStatuses', (_event, workspaceID: unknown) =>
    typeof workspaceID === 'string' ? sessions.commandStatuses(workspaceID) : {},
  )
  // A state published before the renderer subscribed is otherwise lost.
  ipcMain.handle('terminals:state', () => sessions.state())
  ipcMain.handle('terminals:attach', (_event, key: unknown) =>
    validKey(key) ? sessions.attach(key) : { buffered: '', alive: false },
  )
  ipcMain.on('terminals:detach', (_event, key: unknown) => {
    if (validKey(key)) sessions.detach(key)
  })
  ipcMain.handle('terminals:restart', async (_event, key: unknown) => {
    if (!validKey(key)) return false
    const parsed = parseSessionKey(key)
    if (parsed !== null && 'command' in parsed) {
      return (await runConfigCommand(parsed.workspaceID, parsed.command)) === 'running'
    }
    return sessions.restart(key)
  })
  // The casts below are unchecked on purpose: SessionManager validates the payload and the
  // dimensions itself, so every caller is covered, not only this one.
  ipcMain.on('terminals:write', (_event, key: unknown, data: unknown) => {
    if (validKey(key)) sessions.write(key, data as string)
  })
  ipcMain.on('terminals:typed', (_event, key: unknown, data: unknown) => {
    if (validKey(key)) sessions.typed(key, typeof data === 'string' ? data : '')
  })
  ipcMain.on('terminals:writeBinary', (_event, key: unknown, data: unknown) => {
    if (validKey(key)) sessions.writeBinary(key, data as string)
  })
  ipcMain.on('terminals:resize', (_event, key: unknown, cols: unknown, rows: unknown) => {
    if (validKey(key)) sessions.resize(key, cols as number, rows as number)
  })
  ipcMain.on('terminals:setForeground', (_event, workspaceID: unknown) => {
    if (typeof workspaceID !== 'string' && workspaceID !== null) return
    sessions.setForeground(workspaceID)
    idleSweep.setForeground(workspaceID)
  })
  ipcMain.on('terminals:stop', (_event, workspaceID: unknown) => {
    if (typeof workspaceID === 'string') sessions.stop(workspaceID)
  })

  // The root is still resolving when this returns; `start` re-checks the intent once it has, so an
  // `unwatch` in the same tick wins.
  ipcMain.on('files:watch', (_event, workspaceID: unknown) => {
    if (typeof workspaceID !== 'string') return
    const workspaces = readWorkspaces().then((result) => (result.ok ? result.workspaces : []))
    const workspace = workspaces.then((all) => all.find((candidate) => candidate.id === workspaceID))
    // A live git worktree's refs are reported by `branchWatcher`'s watch over its parent's `.git`,
    // which watches no other kind of workspace, and sees refs only when that `.git` is a directory.
    const refsWatchedElsewhere = workspaces.then(async (all) => {
      const found = all.find((candidate) => candidate.id === workspaceID)
      if (found === undefined || !isLiveGitWorktree(found)) return false
      const parent = all.find((candidate) => candidate.id === found.parentID)
      if (parent === undefined) return false
      return stat(join(expandTilde(parent.path, homedir()), '.git')).then((s) => s.isDirectory(), () => false)
    })
    void watchers.start(
      workspaceID,
      workspace.then((found) => (found === undefined ? null : expandTilde(found.path, homedir()))),
      refsWatchedElsewhere,
    )
  })
  ipcMain.on('files:unwatch', (_event, workspaceID: unknown) => {
    if (typeof workspaceID === 'string') watchers.stop(workspaceID)
  })

  ipcMain.handle(
    'files:list',
    async (_event, workspaceID: unknown, dirPath: unknown): Promise<ListResult> => {
      const root = await workspaceRoot(workspaceID)
      if (root === null || typeof dirPath !== 'string') return { kind: 'unavailable' }
      const path = resolveIncomingPath(dirPath)
      if (!(await isListableDirectory(root, path))) return { kind: 'unavailable' }
      return { kind: 'ok', entries: await listDirectory(root, path) }
    },
  )
  ipcMain.handle(
    'files:read',
    async (_event, workspaceID: unknown, filePath: unknown): Promise<FileContents> => {
      const root = await workspaceRoot(workspaceID)
      if (root === null || typeof filePath !== 'string') return { kind: 'denied' }
      return readFileContents(root, resolveIncomingPath(filePath))
    },
  )
  // The viewer re-runs this on every selection change and every change batch, never caching it: a
  // file deleted while it is open has to fall to the empty state rather than keep drawing a preview
  // of what used to be there.
  ipcMain.handle(
    'files:pathKind',
    async (_event, workspaceID: unknown, filePath: unknown): Promise<PathKind> => {
      const root = await workspaceRoot(workspaceID)
      if (root === null || typeof filePath !== 'string') return 'missing'
      return pathKind(root, resolveIncomingPath(filePath))
    },
  )
  ipcMain.handle(
    'files:bytes',
    async (_event, workspaceID: unknown, filePath: unknown): Promise<Uint8Array | null> => {
      const root = await workspaceRoot(workspaceID)
      if (root === null || typeof filePath !== 'string') return null
      return readFileBytes(root, resolveIncomingPath(filePath))
    },
  )
  ipcMain.handle(
    'files:write',
    async (_event, workspaceID: unknown, filePath: unknown, text: unknown, options: unknown): Promise<WriteResult> => {
      const root = await workspaceRoot(workspaceID)
      if (root === null || typeof filePath !== 'string' || typeof text !== 'string') {
        return { outcome: 'denied' }
      }
      return writeFileContents(root, resolveIncomingPath(filePath), text, writeOptions(options))
    },
  )
  // Create/rename/trash/move. Never recorded in the Activity log: these run through
  // `node:fs`/`shell.trashItem`, not `runGit`, so there is nothing to attribute.
  ipcMain.handle(
    'files:create',
    async (_event, workspaceID: unknown, directory: unknown, kind: unknown, name: unknown): Promise<CreateOutcome> => {
      if (
        typeof workspaceID !== 'string' ||
        typeof directory !== 'string' ||
        (kind !== 'file' && kind !== 'folder') ||
        typeof name !== 'string'
      ) {
        return { kind: 'failed', message: 'Invalid request.' }
      }
      const root = await workspaceRoot(workspaceID)
      if (root === null) return { kind: 'failed', message: 'Invalid request.' }
      return createEntry(root, resolveIncomingPath(directory), kind as CreateKind, name)
    },
  )
  ipcMain.handle(
    'files:rename',
    async (_event, workspaceID: unknown, filePath: unknown, newName: unknown): Promise<RenameOutcome> => {
      if (typeof workspaceID !== 'string' || typeof filePath !== 'string' || typeof newName !== 'string') {
        return { kind: 'failed', message: 'Invalid request.' }
      }
      const root = await workspaceRoot(workspaceID)
      if (root === null) return { kind: 'failed', message: 'Invalid request.' }
      return renameEntry(root, resolveIncomingPath(filePath), newName)
    },
  )
  ipcMain.handle(
    'files:move',
    async (_event, workspaceID: unknown, source: unknown, directory: unknown): Promise<MoveOutcome> => {
      if (typeof workspaceID !== 'string' || typeof source !== 'string' || typeof directory !== 'string') {
        return { kind: 'failed', message: 'Invalid request.' }
      }
      const root = await workspaceRoot(workspaceID)
      if (root === null) return { kind: 'failed', message: 'Invalid request.' }
      return moveEntry(root, resolveIncomingPath(source), resolveIncomingPath(directory))
    },
  )
  ipcMain.handle('files:trash', async (_event, workspaceID: unknown, filePath: unknown): Promise<string | null> => {
    if (typeof workspaceID !== 'string' || typeof filePath !== 'string') return 'Invalid request.'
    const root = await workspaceRoot(workspaceID)
    if (root === null) return 'Invalid request.'
    return trashEntry(root, resolveIncomingPath(filePath), trashItem)
  })
  ipcMain.on('files:reveal', (_event, workspaceID: unknown, filePath: unknown) => {
    if (typeof workspaceID !== 'string' || typeof filePath !== 'string') return
    void (async () => {
      const root = await workspaceRoot(workspaceID)
      const path = resolveIncomingPath(filePath)
      if (root !== null && (await isContained(root, path))) shell.showItemInFolder(path)
    })()
  })
  // The three sidebar-row "jump out to another app" actions: fire-and-forget, a failure reported
  // from main via `dialog.showMessageBox`. VS Code and iTerm2 spawn directly with
  // `node:child_process.spawn` (`externalApps.ts`) and never reach `runGit` at all, so they never
  // reach the Activity pane. Open on GitHub is the opposite: `repoURL` runs `git remote get-url
  // origin` through `runGit` with no override, so it attributes to its own `cwd` and *is* logged,
  // on purpose.
  const launchChannels = [
    ['external:openInVSCode', launchers.openInVSCode],
    ['external:openInITerm', launchers.openInITerm],
  ] as const
  for (const [channel, launch] of launchChannels) {
    ipcMain.on(channel, (_event, workspaceID: unknown) => {
      void (async () => {
        const root = await workspaceRoot(workspaceID)
        if (root === null) return
        const message = await launch(root)
        if (message !== null) await showExternalAppFailure(dialog, BrowserWindow.getAllWindows()[0], message)
      })()
    })
  }
  ipcMain.on('external:openOnGitHub', (_event, workspaceID: unknown) => {
    void (async () => {
      const resolved = await workspaceRootAndName(workspaceID)
      if (resolved === null) return
      const url = await repoURL(resolved.root)
      if (url === null) {
        await showExternalAppFailure(
          dialog,
          BrowserWindow.getAllWindows()[0],
          `No repository URL could be resolved from ${resolved.name}'s origin remote.`,
        )
        return
      }
      openWebURL(url, (target) => shell.openExternal(target))
    })()
  })
  // Feeds the command palette's file search. The renderer caches the result for one
  // palette opening; this always does the full tiered scan.
  ipcMain.handle('files:enumerate', async (_event, workspaceID: unknown): Promise<PaletteFileMatch[]> => {
    const root = await workspaceRoot(workspaceID)
    return root === null ? [] : enumerateWorkspaceFiles(root)
  })

  // The Activity pane's one read. `root` — not a cached repository root — is the key every
  // `runGit` caller attributes under (`RunGitOptions.attributedTo`), so this is the same file
  // the pane's entries were written to.
  ipcMain.handle('activity:log', async (_event, workspaceID: unknown): Promise<ActivityLogFile | null> => {
    const root = await workspaceRoot(workspaceID)
    if (root === null) return null
    const key = await activityKey(root)
    return { path: activityLogPath(key), text: await readActivityLog(key) }
  })

  // Shared with any later channel (staging, diff) that needs the same workspace's repository root:
  // one cache per workspace id, kept here rather than inside `readGitStatus` so the read stays a
  // plain function of its arguments.
  const gitRoots = new RepositoryRootCache()
  ipcMain.handle('git:status', async (_event, workspaceID: unknown): Promise<WorkspaceGitStatus> => {
    if (typeof workspaceID !== 'string') return notARepositoryStatus
    const root = await workspaceRoot(workspaceID)
    if (root === null) return notARepositoryStatus
    const result = await readGitStatus(root, gitRoots.get(workspaceID))
    gitRoots.set(workspaceID, result.repositoryRoot)
    return result
  })

  /**
   * Writes run in the **repository** root, not the workspace root —
   * the deliberate asymmetry from the read side. Unlike `git:status`, this never trusts `gitRoots` as
   * the write's own cwd: `readGitStatus` only uses a cached root as a *label* and always runs the
   * actual read in the workspace root, re-discovering on failure — but a write has no such fallback,
   * so a stale cached root (a workspace repointed at a different repository since the last read)
   * would run a destructive `clean`/`restore` in the wrong directory. A write is user-initiated, so
   * paying one extra `rev-parse` per click to re-discover fresh costs nothing.
   */
  /**
   * `root` (the workspace root) is what the Activity pane is keyed by; `repo` (the repository
   * root, possibly its ancestor) is where the write/diff/network commands actually run. Every
   * caller below passes both into its `gitWrite`/`gitDiff`/`gitNetwork` function so a nested
   * workspace's entries still file under `root`, not the repository root above it.
   */
  async function resolveRepoRoot(workspaceID: string): Promise<{ root: string; repo: string } | null> {
    const root = await workspaceRoot(workspaceID)
    if (root === null) return null
    const discovered = await repositoryRoot(root)
    gitRoots.set(workspaceID, discovered)
    return discovered === null ? null : { root, repo: discovered }
  }

  // Stage/unstage run immediately on click (reversible); the renderer confirms before calling
  // discard. Every write is serialised on `gitQueue` so two at once can't contend for
  // `.git/index.lock`.
  ipcMain.handle('git:stage', async (_event, workspaceID: unknown, path: unknown): Promise<GitWriteOutcome> => {
    if (typeof workspaceID !== 'string' || typeof path !== 'string') {
      return { ok: false, message: 'Could not stage file: invalid request.' }
    }
    const resolved = await resolveRepoRoot(workspaceID)
    if (resolved === null) return { ok: false, message: 'Could not stage file: not a git repository.' }
    return gitQueue.run(() => stage(path, resolved.repo, resolved.root))
  })
  ipcMain.handle('git:unstage', async (_event, workspaceID: unknown, path: unknown): Promise<GitWriteOutcome> => {
    if (typeof workspaceID !== 'string' || typeof path !== 'string') {
      return { ok: false, message: 'Could not unstage file: invalid request.' }
    }
    const resolved = await resolveRepoRoot(workspaceID)
    if (resolved === null) return { ok: false, message: 'Could not unstage file: not a git repository.' }
    return gitQueue.run(() => unstage(path, resolved.repo, resolved.root))
  })
  ipcMain.handle(
    'git:discard',
    async (_event, workspaceID: unknown, status: unknown, staged: unknown): Promise<GitWriteOutcome> => {
      if (typeof workspaceID !== 'string' || !isGitFileStatus(status) || typeof staged !== 'boolean') {
        return { ok: false, message: 'Could not discard changes: invalid request.' }
      }
      const resolved = await resolveRepoRoot(workspaceID)
      if (resolved === null) return { ok: false, message: 'Could not discard changes: not a git repository.' }
      return gitQueue.run(() => discard(status, staged, resolved.repo, resolved.root))
    },
  )

  // Fetch/pull/push — the branch header's context menu. Same repo-root resolution and `gitQueue`
  // serialisation as stage/unstage/discard: a hung push must not run beside a stage, or vice versa.
  ipcMain.handle('git:fetch', async (_event, workspaceID: unknown): Promise<GitNetworkOutcome> => {
    if (typeof workspaceID !== 'string') return { ok: false, message: 'Could not fetch: invalid request.' }
    const resolved = await resolveRepoRoot(workspaceID)
    if (resolved === null) return { ok: false, message: 'Could not fetch: not a git repository.' }
    return gitQueue.run(() => fetchBranch(resolved.repo, resolved.root))
  })
  ipcMain.handle('git:pull', async (_event, workspaceID: unknown): Promise<GitNetworkOutcome> => {
    if (typeof workspaceID !== 'string') return { ok: false, message: 'Could not pull: invalid request.' }
    const resolved = await resolveRepoRoot(workspaceID)
    if (resolved === null) return { ok: false, message: 'Could not pull: not a git repository.' }
    return gitQueue.run(() => pullBranch(resolved.repo, resolved.root))
  })
  ipcMain.handle('git:push', async (_event, workspaceID: unknown): Promise<GitNetworkOutcome> => {
    if (typeof workspaceID !== 'string') return { ok: false, message: 'Could not push: invalid request.' }
    const resolved = await resolveRepoRoot(workspaceID)
    if (resolved === null) return { ok: false, message: 'Could not push: not a git repository.' }
    return gitQueue.run(() => pushBranch(resolved.repo, resolved.root))
  })

  // Read-only, unlike stage/unstage/discard above: never enqueued on `gitQueue`, which serialises
  // only the writes that contend for `.git/index.lock`.
  ipcMain.handle(
    'git:diff',
    async (_event, workspaceID: unknown, status: unknown, side: unknown): Promise<GitDiffResult> => {
      if (typeof workspaceID !== 'string' || !isGitFileStatus(status) || !isDiffSide(side)) {
        return { kind: 'error', message: 'Could not read diff: invalid request.' }
      }
      const resolved = await resolveRepoRoot(workspaceID)
      if (resolved === null) return { kind: 'error', message: 'Could not read diff: not a git repository.' }
      return buildDiff(status, side, resolved.repo, resolved.root)
    },
  )

  // Read-only like `git:diff`.
  ipcMain.handle('git:log', async (_event, workspaceID: unknown, limit: unknown): Promise<GitLog> => {
    if (typeof workspaceID !== 'string' || !Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > MAX_COMMIT_LIMIT) {
      return EMPTY_LOG
    }
    const resolved = await resolveRepoRoot(workspaceID)
    if (resolved === null) return EMPTY_LOG
    return readGitLog(resolved.repo, resolved.root, limit as number)
  })
  // `commit` reaches an argv, so it must be a full hash, never a ref or something that parses as an option.
  ipcMain.handle('git:commitFiles', async (_event, workspaceID: unknown, commit: unknown) => {
    if (typeof workspaceID !== 'string' || !isCommitHash(commit)) return null
    const resolved = await resolveRepoRoot(workspaceID)
    if (resolved === null) return null
    return readCommitFiles(resolved.repo, resolved.root, commit)
  })
  ipcMain.handle(
    'git:commitDiff',
    async (_event, workspaceID: unknown, commit: unknown, path: unknown): Promise<GitDiffResult> => {
      if (typeof workspaceID !== 'string' || !isCommitHash(commit) || typeof path !== 'string' || path === '') {
        return { kind: 'error', message: 'Could not read diff: invalid request.' }
      }
      const resolved = await resolveRepoRoot(workspaceID)
      if (resolved === null) return { kind: 'error', message: 'Could not read diff: not a git repository.' }
      return buildCommitDiff(commit, path, resolved.repo, resolved.root)
    },
  )

  return sessions
}
