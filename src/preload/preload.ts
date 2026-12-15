import { contextBridge, ipcRenderer } from 'electron'
import type { IpcRendererEvent } from 'electron'
import type { ActivityLogFile } from '../shared/activityLog.ts'
import type { AutoPullStatusMap } from '../shared/autoPull.ts'
import type { PaletteFileMatch } from '../shared/commandPalette.ts'
import type { ColumnRatios, ReadResult } from '../shared/configStore.ts'
import type { CreateOutcome, MoveOutcome, RenameOutcome } from '../shared/fileOperations.ts'
import type { TabsSnapshot } from '../shared/fileTabs.ts'
import type { FileContents, ListResult, PathKind, WatchSignal, WriteResult } from '../shared/fileSystem.ts'
import type { DiffSide, GitDiffResult } from '../shared/gitDiff.ts'
import type { GitLog } from '../shared/gitLog.ts'
import type { GitNetworkOutcome, GitWriteOutcome } from '../shared/gitNetwork.ts'
import type { GitFileStatus, WorkspaceGitStatus } from '../shared/gitStatus.ts'
import type { MenuChannel } from '../shared/menu.ts'
import type { CommandStatus, SessionKey, TerminalState } from '../shared/session.ts'
import type { BranchMap } from '../shared/worktreeBranches.ts'
import type { CIPollMap, ViewerLoginMap } from '../shared/worktreeCIStatus.ts'
import type { PullRequestMap } from '../shared/worktreePullRequest.ts'
import type { RemoteIssue, RemoteListRead } from '../shared/remoteList.ts'
import type { GitHubPullRequest } from '../shared/githubPullRequest.ts'
import type { MyPullRequests, MyPullRequestsSection, MyPullRequestsQuery } from '../shared/myPullRequests.ts'
import type { LinearLookupResult } from '../shared/linearIssue.ts'
import type { LinearKeyStatus } from '../shared/linearKey.ts'
import type { ExistingWorktreesResult } from '../shared/gitWorktree.ts'
import type { NewWorktreeSource, WorktreeFlowsState } from '../shared/worktreeFlows.ts'
import type { Mutation, MutateOutcome } from '../shared/workspaceMutate.ts'
import type { DirtyDocument, SaveDocumentsResult } from '../shared/unsavedChanges.ts'
import type { StartCommands } from '../shared/startCommands.ts'
import type { NewTask, Task, TaskChanges } from '../shared/tasks.ts'

/**
 * Main asks, the renderer answers: the reply goes back on `lifecycle:reply` with the request's id. A
 * handler that throws answers `null`, which main reads as no answer, rather than leaving it waiting.
 */
function answering<A, R>(channel: string, cb: (arg: A) => R | Promise<R>): () => void {
  const listener = (_event: IpcRendererEvent, id: unknown, arg: A): void => {
    void Promise.resolve()
      .then(() => cb(arg))
      .catch(() => null)
      .then((value) => ipcRenderer.send('lifecycle:reply', id, value))
  }
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

/** The whole privileged surface the renderer can see. It grows one method at a time. */
const api = {
  versions: {
    electron: process.versions.electron,
    node: process.versions.node,
    chrome: process.versions.chrome,
  },
  /** The user's home directory, for expanding `~` and resolving a Folder row's containment
   *  (`worktreeFlows.ts`'s `subpath`) — a constant read once here, not an IPC round trip per
   *  keystroke. A sandboxed preload (`main.ts`'s `sandbox: true`) has no Node core-module
   *  `require` — a `node:os` import throws at load and kills the whole bridge — but Electron
   *  gives it a polyfilled `process`, the same one `versions` above already reads. */
  home: process.env.HOME ?? '',
  /** The account name, which Home greets. Read the same way as `home`. */
  user: process.env.USER ?? '',
  dialog: {
    /** The New Worktree sheet's Folder row "Choose…" button — a directory picker rooted at
     *  `initialPath`, offering to create a folder that doesn't exist yet. `null` on Cancel. */
    chooseFolder: (initialPath: string): Promise<string | null> =>
      ipcRenderer.invoke('dialog:chooseFolder', initialPath),
    /** The Prompt tab's "Choose File…" button. `null` on Cancel, `'unreadable'` when the picked
     *  file couldn't be read as UTF-8 text. */
    chooseTextFile: (): Promise<{ fileName: string; contents: string } | 'unreadable' | null> =>
      ipcRenderer.invoke('dialog:chooseTextFile'),
  },
  workspaces: {
    read: (): Promise<ReadResult> => ipcRenderer.invoke('workspaces:read'),
    gitRepos: (): Promise<string[]> => ipcRenderer.invoke('workspaces:gitRepos'),
    /** `id -> avatar URL` for the top-level workspaces whose `origin` names an owner — the
     *  sidebar's logo, in both states. A workspace with no such remote is absent, and shows its
     *  initial. */
    logos: (): Promise<Record<string, string>> => ipcRenderer.invoke('workspaces:logos'),
    /** The worktree branch cache's current `id -> branch` map — every live git worktree, none
     *  of it read inline per render. */
    branches: (): Promise<BranchMap> => ipcRenderer.invoke('workspaces:branches'),
    mutate: (mutation: Mutation): Promise<MutateOutcome> => ipcRenderer.invoke('workspaces:mutate', mutation),
    /** `Remove from Steward…`: main confirms and removes in one call, so the cascade is read once. */
    remove: (id: string): Promise<MutateOutcome> => ipcRenderer.invoke('workspaces:remove', id),
    /** A workspace that left the list: the viewer drops its buffers, its name and its browser guests. */
    onEvicted: (cb: (id: string) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, id: unknown): void => {
        if (typeof id === 'string') cb(id)
      }
      ipcRenderer.on('workspaces:evicted', listener)
      return () => ipcRenderer.removeListener('workspaces:evicted', listener)
    },
    onChanged: (cb: () => void): (() => void) => {
      const listener = (): void => cb()
      ipcRenderer.on('config:changed', listener)
      return () => ipcRenderer.removeListener('config:changed', listener)
    },
    /** The main process asking for a row to be selected — `File ▸ Add Workspace…` and every worktree flow. */
    onSelect: (cb: (id: string) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, id: unknown): void => {
        if (typeof id === 'string') cb(id)
      }
      ipcRenderer.on('workspaces:select', listener)
      return () => ipcRenderer.removeListener('workspaces:select', listener)
    },
    /** The selected workspace became active — auto-pull's selection trigger (f-103). A send: the
     *  renderer wants no answer, and the pull's only result is the status push below. */
    activated: (id: string): void => ipcRenderer.send('workspaces:activated', id),
    /** Home's Add Workspace button. Main opens the folder picker and answers on `workspaces:select`. */
    add: (): void => ipcRenderer.send('workspaces:add'),
    /** The whole auto-pull status map, pushed whenever it changes — a missing id means nothing to
     *  show. One payload for every workspace, the way `worktrees:state` pushes the flows' state. */
    onAutoPullChanged: (cb: (statuses: AutoPullStatusMap) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, statuses: AutoPullStatusMap): void => cb(statuses)
      ipcRenderer.on('autoPull:state', listener)
      return () => ipcRenderer.removeListener('autoPull:state', listener)
    },
    /** A fresh branch map, pushed whenever the cache's refresh actually changes something — never
     *  for the answer already loaded, which `branches()` above reads directly. */
    onBranchesChanged: (cb: (map: BranchMap) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, map: BranchMap): void => cb(map)
      ipcRenderer.on('branches:changed', listener)
      return () => ipcRenderer.removeListener('branches:changed', listener)
    },
    /** Discovery's `id -> PR` map. An absent id has no PR line. */
    pullRequests: (): Promise<PullRequestMap> => ipcRenderer.invoke('workspaces:pullRequests'),
    onPullRequestsChanged: (cb: (map: PullRequestMap) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, map: PullRequestMap): void => cb(map)
      ipcRenderer.on('pullRequests:changed', listener)
      return () => ipcRenderer.removeListener('pullRequests:changed', listener)
    },
    /** The CI poll's `id -> poll` map. A poll's PR shadows discovery's. */
    ciPolls: (): Promise<CIPollMap> => ipcRenderer.invoke('workspaces:ciPolls'),
    onCIPollsChanged: (cb: (map: CIPollMap) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, map: CIPollMap): void => cb(map)
      ipcRenderer.on('ciPolls:changed', listener)
      return () => ipcRenderer.removeListener('ciPolls:changed', listener)
    },
    /** Host key -> the GitHub login `gh` answers as there. Can land after the poll it belongs to. */
    viewerLogins: (): Promise<ViewerLoginMap> => ipcRenderer.invoke('workspaces:viewerLogins'),
    onViewerLoginsChanged: (cb: (map: ViewerLoginMap) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, map: ViewerLoginMap): void => cb(map)
      ipcRenderer.on('viewerLogins:changed', listener)
      return () => ipcRenderer.removeListener('viewerLogins:changed', listener)
    },
    /** Check PR State: re-reads the worktree's PR, then its CI. Resolves when both are done; never rejects. */
    recheckPullRequest: (id: string): Promise<void> => ipcRenderer.invoke('pullRequests:recheck', id),
  },
  /** The New Worktree sheet, the rename sheet, and the row spinner — `worktreeFlows.ts`
   *  run in the main process, reached only through this surface. */
  worktrees: {
    /** `null` on success, the refusal to show otherwise — an invalid payload, an unreadable
     *  config, or an id that names no workspace. Never silent. `background` adds it without
     *  selecting it. `start` sends a new issue or PR worktree's Claude the matching start command
     *  (`shared/startCommands.ts`). */
    create: (parentID: string, source: NewWorktreeSource, folder: string, background = false, start = false): Promise<string | null> =>
      ipcRenderer.invoke('worktrees:create', parentID, source, folder, background, start),
    /** The ⇧-click "+": main generates the name and creates, so the renderer only decides
     *  sheet-or-not. `null` on success, the refusal otherwise — same convention as `create`. */
    quickCreate: (parentID: string): Promise<string | null> => ipcRenderer.invoke('worktrees:quickCreate', parentID),
    rename: (id: string, newName: string): Promise<string | null> => ipcRenderer.invoke('worktrees:rename', id, newName),
    /** The Blank tab's taken-name set for `parentID` — a repo's branches and worktrees, or a plain
     *  parent's own children, archived included. `null` — not `[]` — when it couldn't be read: an
     *  empty set would assert every name is free. */
    usedNames: (parentID: string): Promise<string[] | null> => ipcRenderer.invoke('worktrees:usedNames', parentID),
    /** The Existing tab's list, already filtered to what isn't already a row. */
    existing: (parentID: string): Promise<ExistingWorktreesResult> => ipcRenderer.invoke('worktrees:existing', parentID),
    /** A worktree row's Archive: the flows' own archive, not the bare config mutation — so the
     *  dirty check runs and the session is evicted. Same refusal convention as `create`. */
    archive: (id: string): Promise<string | null> => ipcRenderer.invoke('worktrees:archive', id, false),
    /** The dirty-archive confirmation's Archive button: archive past the check that stopped it, and
     *  advance the queue, in one call. Same channel as `archive`, which is the same operation. */
    commitArchive: (id: string): Promise<string | null> => ipcRenderer.invoke('worktrees:archive', id, true),
    /** The archived list's `Delete…`: confirmed, then a non-force `git worktree remove`. See `forceDelete`. */
    delete: (id: string): Promise<string | null> => ipcRenderer.invoke('worktrees:delete', id),
    /** The worktree error alert's Force Delete, after git refused `delete`. Same channel, forced. */
    forceDelete: (id: string): Promise<string | null> => ipcRenderer.invoke('worktrees:delete', id, true),
    /** Cancel, Escape and a backdrop click on the dirty-archive confirmation. Idempotent by design. */
    advanceDirtyArchive: (): void => ipcRenderer.send('worktrees:advanceDirtyArchive'),
    /** The alert's OK button for the oldest queued error. */
    dismissError: (): void => ipcRenderer.send('worktrees:dismissError'),
    /** The in-flight sets and the error list, pushed as one payload whenever any of them change. */
    onStateChanged: (cb: (state: WorktreeFlowsState) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, state: WorktreeFlowsState): void => cb(state)
      ipcRenderer.on('worktrees:state', listener)
      return () => ipcRenderer.removeListener('worktrees:state', listener)
    },
  },
  uiState: {
    collapsedGroups: (): Promise<string[]> => ipcRenderer.invoke('uiState:collapsedGroups'),
    setCollapsedGroups: (names: string[]): Promise<void> =>
      ipcRenderer.invoke('uiState:setCollapsedGroups', names),
    foldedWorktrees: (): Promise<string[]> => ipcRenderer.invoke('uiState:foldedWorktrees'),
    setFoldedWorktrees: (ids: string[]): Promise<void> =>
      ipcRenderer.invoke('uiState:setFoldedWorktrees', ids),
    openOnHold: (): Promise<string[]> => ipcRenderer.invoke('uiState:openOnHold'),
    setOpenOnHold: (ids: string[]): Promise<void> => ipcRenderer.invoke('uiState:setOpenOnHold', ids),
    splitRatio: (): Promise<number> => ipcRenderer.invoke('uiState:splitRatio'),
    setSplitRatio: (ratio: number): Promise<void> => ipcRenderer.invoke('uiState:setSplitRatio', ratio),
    /** The sidebar's width in px, app-wide. Pixels, not a ratio: see `shared/sidebarWidth.ts`. */
    sidebarWidth: (): Promise<number> => ipcRenderer.invoke('uiState:sidebarWidth'),
    setSidebarWidth: (px: number): Promise<void> => ipcRenderer.invoke('uiState:setSidebarWidth', px),
    /** The editor's share of the editor/markdown-preview split, app-wide. */
    markdownPreviewRatio: (): Promise<number> => ipcRenderer.invoke('uiState:markdownPreviewRatio'),
    setMarkdownPreviewRatio: (ratio: number): Promise<void> => ipcRenderer.invoke('uiState:setMarkdownPreviewRatio', ratio),
    /** The Tasks page's list share of its list/detail split, app-wide. */
    tasksRatio: (): Promise<number> => ipcRenderer.invoke('uiState:tasksRatio'),
    setTasksRatio: (ratio: number): Promise<void> => ipcRenderer.invoke('uiState:setTasksRatio', ratio),
    /** App-wide editor word wrap, off unless it was turned on. */
    wordWrap: (): Promise<boolean> => ipcRenderer.invoke('uiState:wordWrap'),
    setWordWrap: (wrap: boolean): Promise<void> => ipcRenderer.invoke('uiState:setWordWrap', wrap),
    /** The claude command a workspace with none of its own runs, app-wide — Steward
        Settings. Empty clears it, which reads back as `claude`. */
    defaultClaudeCommand: (): Promise<string> => ipcRenderer.invoke('uiState:defaultClaudeCommand'),
    setDefaultClaudeCommand: (command: string): Promise<void> =>
      ipcRenderer.invoke('uiState:setDefaultClaudeCommand', command),
    /** The commands the Implement and Review menu items send, blank where unset — main sends the default then. */
    startCommands: (): Promise<StartCommands> => ipcRenderer.invoke('uiState:startCommands'),
    setStartCommands: (commands: StartCommands): Promise<void> => ipcRenderer.invoke('uiState:setStartCommands', commands),
    /** The folder of `tasks.db` and the `steward` tool, as typed; blank is the config directory. */
    tasksFolder: (): Promise<string> => ipcRenderer.invoke('uiState:tasksFolder'),
    /** Answers with the reason when the folder cannot be used, else `null`. */
    setTasksFolder: (folder: string): Promise<string | null> => ipcRenderer.invoke('uiState:setTasksFolder', folder),
    /** App-wide, like word wrap: one answer for every workspace. Shown unless it was hidden. */
    fileTreeVisible: (): Promise<boolean> => ipcRenderer.invoke('uiState:fileTreeVisible'),
    /** Goes through main for the same reason as `setSidebarVisible`, and echoes on `menu:toggleFileTree`. */
    setFileTreeVisible: (visible: boolean): Promise<void> =>
      ipcRenderer.invoke('uiState:setFileTreeVisible', visible),
    /** Read once at startup. Setting it goes through main, which owns the View-menu checkbox and
        echoes the new value back on `menu:toggleSidebar` — so the button and the menu never drift. */
    sidebarVisible: (): Promise<boolean> => ipcRenderer.invoke('uiState:sidebarVisible'),
    setSidebarVisible: (visible: boolean): Promise<void> =>
      ipcRenderer.invoke('uiState:setSidebarVisible', visible),
    /**
     * The two column ratios and the open tabs, both per workspace, both `null` when there is
     * nothing to restore. The setters are `send`, not `invoke`: the main side debounces the write
     * and the renderer has nothing to wait for.
     */
    columnRatios: (workspaceID: string): Promise<ColumnRatios | null> =>
      ipcRenderer.invoke('uiState:columnRatios', workspaceID),
    setColumnRatios: (workspaceID: string, ratios: ColumnRatios): void =>
      ipcRenderer.send('uiState:setColumnRatios', workspaceID, ratios),
    openFiles: (workspaceID: string): Promise<TabsSnapshot | null> =>
      ipcRenderer.invoke('uiState:openFiles', workspaceID),
    setOpenFiles: (workspaceID: string, snapshot: TabsSnapshot): void =>
      ipcRenderer.send('uiState:setOpenFiles', workspaceID, snapshot),
  },
  menu: {
    /** `checked` is the item's new state for the two View-menu toggles, and `false` for every other item. */
    on: (channel: MenuChannel, cb: (checked: boolean) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, checked: unknown): void => cb(checked === true)
      ipcRenderer.on(channel, listener)
      return () => ipcRenderer.removeListener(channel, listener)
    },
  },
  terminals: {
    /** The e2e harness reads text off the DOM renderer's rows, which the WebGL renderer does not draw. */
    domRenderer: process.env.STEWARD_TERMINAL_RENDERER === 'dom',
    open: (workspaceID: string): Promise<void> => ipcRenderer.invoke('terminals:open', workspaceID),
    /** The current state, for a subscriber that may have missed the pushes before it. */
    state: (): Promise<TerminalState> => ipcRenderer.invoke('terminals:state'),
    attach: (key: SessionKey): Promise<{ buffered: string; alive: boolean }> =>
      ipcRenderer.invoke('terminals:attach', key),
    /** Stops the live forwarding `attach` started. The pty keeps running. */
    detach: (key: SessionKey): void => ipcRenderer.send('terminals:detach', key),
    // send, not invoke: these run on every keystroke and every drag frame.
    write: (key: SessionKey, data: string): void => ipcRenderer.send('terminals:write', key, data),
    /** A keystroke or paste of the reader's own, which is what marks a wrapped Claude launch. */
    typed: (key: SessionKey, data = ''): void => ipcRenderer.send('terminals:typed', key, data),
    // Bytes, not text: the main side writes them to the pty without a utf-8 encode.
    writeBinary: (key: SessionKey, data: string): void => ipcRenderer.send('terminals:writeBinary', key, data),
    resize: (key: SessionKey, cols: number, rows: number): void =>
      ipcRenderer.send('terminals:resize', key, cols, rows),
    /** Runs the workspace command `name` in its own pane, unless it already runs. */
    runCommand: (workspaceID: string, name: string): Promise<CommandStatus> =>
      ipcRenderer.invoke('terminals:runCommand', workspaceID, name),
    /** Every command of the workspace that has run since its terminals opened, by name. */
    commandStatuses: (workspaceID: string): Promise<Record<string, CommandStatus>> =>
      ipcRenderer.invoke('terminals:commandStatuses', workspaceID),
    /** Resolves to whether the pane came back alive. */
    restart: (key: SessionKey): Promise<boolean> => ipcRenderer.invoke('terminals:restart', key),
    setForeground: (workspaceID: string | null): void =>
      ipcRenderer.send('terminals:setForeground', workspaceID),
    /** "Set to Idle": kills both panes and keeps their scrollback for the next select. */
    stop: (workspaceID: string): void => ipcRenderer.send('terminals:stop', workspaceID),
    onData: (cb: (key: SessionKey, data: string) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, key: SessionKey, data: string): void => cb(key, data)
      ipcRenderer.on('terminals:data', listener)
      return () => ipcRenderer.removeListener('terminals:data', listener)
    },
    onExit: (cb: (key: SessionKey, exitCode: number) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, key: SessionKey, exitCode: number): void => cb(key, exitCode)
      ipcRenderer.on('terminals:exit', listener)
      return () => ipcRenderer.removeListener('terminals:exit', listener)
    },
    onState: (cb: (state: TerminalState) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, state: TerminalState): void => cb(state)
      ipcRenderer.on('terminals:state', listener)
      return () => ipcRenderer.removeListener('terminals:state', listener)
    },
  },
  /**
   * Every path here is confined to the workspace root by the main process, which resolves that root
   * itself. A path outside it lists empty and reads and writes as `denied`.
   */
  files: {
    list: (workspaceID: string, dirPath: string): Promise<ListResult> =>
      ipcRenderer.invoke('files:list', workspaceID, dirPath),
    read: (workspaceID: string, filePath: string): Promise<FileContents> =>
      ipcRenderer.invoke('files:read', workspaceID, filePath),
    /** A live stat, re-run rather than cached — the viewer's top-level routing turns on it. */
    pathKind: (workspaceID: string, filePath: string): Promise<PathKind> =>
      ipcRenderer.invoke('files:pathKind', workspaceID, filePath),
    /**
     * Raw bytes, for the image and PDF previews. Neither `<img>` nor `<embed>` may take a `file://`
     * URL, so the bytes come across here and the renderer builds a blob URL it also revokes.
     *
     * `Uint8Array<ArrayBuffer>`, not the main side's looser `Uint8Array`: what arrives here is
     * whatever Electron's structured clone rebuilt, which is always ArrayBuffer-backed — and only
     * that form is a `BlobPart`.
     */
    bytes: (workspaceID: string, filePath: string): Promise<Uint8Array<ArrayBuffer> | null> =>
      ipcRenderer.invoke('files:bytes', workspaceID, filePath),
    write: (
      workspaceID: string,
      filePath: string,
      text: string,
      options: { baseline: string | null; force: boolean },
    ): Promise<WriteResult> => ipcRenderer.invoke('files:write', workspaceID, filePath, text, options),
    /** Create/rename/trash/move — never recorded in the Activity log. */
    create: (workspaceID: string, directory: string, kind: 'file' | 'folder', name: string): Promise<CreateOutcome> =>
      ipcRenderer.invoke('files:create', workspaceID, directory, kind, name),
    rename: (workspaceID: string, filePath: string, newName: string): Promise<RenameOutcome> =>
      ipcRenderer.invoke('files:rename', workspaceID, filePath, newName),
    move: (workspaceID: string, source: string, directory: string): Promise<MoveOutcome> =>
      ipcRenderer.invoke('files:move', workspaceID, source, directory),
    /** `null` on success; a message on failure. Always `shell.trashItem` — never a hard delete. */
    trash: (workspaceID: string, filePath: string): Promise<string | null> =>
      ipcRenderer.invoke('files:trash', workspaceID, filePath),
    watch: (workspaceID: string): void => ipcRenderer.send('files:watch', workspaceID),
    unwatch: (workspaceID: string): void => ipcRenderer.send('files:unwatch', workspaceID),
    reveal: (workspaceID: string, filePath: string): void =>
      ipcRenderer.send('files:reveal', workspaceID, filePath),
    /** The command palette's file search — a fresh tiered scan on every call, per call. */
    enumerate: (workspaceID: string): Promise<PaletteFileMatch[]> => ipcRenderer.invoke('files:enumerate', workspaceID),
    /**
     * One emission per batch, never coalesced: `paths` says which files to re-read (`null` means
     * the watcher cannot say, so re-read everything) and `treeChanged` whether to re-list.
     */
    onChanged: (cb: (workspaceID: string, signal: WatchSignal) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, workspaceID: string, signal: WatchSignal): void =>
        cb(workspaceID, signal)
      ipcRenderer.on('files:changed', listener)
      return () => ipcRenderer.removeListener('files:changed', listener)
    },
  },
  /**
   * The changed-files pane's git surface. `status` is read-only; `stage`/`unstage`/`discard` write
   * the working tree, always resolved by the main process from a workspace id to a repository root —
   * the renderer never names a filesystem root. `stage`/`unstage` are reversible and run on click;
   * `discard` is destructive (irreversibly so for an untracked file), so the renderer confirms first.
   */
  git: {
    status: (workspaceID: string): Promise<WorkspaceGitStatus> => ipcRenderer.invoke('git:status', workspaceID),
    stage: (workspaceID: string, path: string): Promise<GitWriteOutcome> =>
      ipcRenderer.invoke('git:stage', workspaceID, path),
    unstage: (workspaceID: string, path: string): Promise<GitWriteOutcome> =>
      ipcRenderer.invoke('git:unstage', workspaceID, path),
    discard: (workspaceID: string, status: GitFileStatus, staged: boolean): Promise<GitWriteOutcome> =>
      ipcRenderer.invoke('git:discard', workspaceID, status, staged),
    /**
     * The two full texts one row's diff editor is handed — never a patch. `status` is the *current*
     * entry from a fresh `status` read, not one remembered when the tab was opened:
     * only the live entry carries a rename's `originalPath`, which is the one field the path alone
     * cannot rebuild.
     */
    diff: (workspaceID: string, status: GitFileStatus, side: DiffSide): Promise<GitDiffResult> =>
      ipcRenderer.invoke('git:diff', workspaceID, status, side),
    log: (workspaceID: string, limit: number): Promise<GitLog> => ipcRenderer.invoke('git:log', workspaceID, limit),
    commitFiles: (workspaceID: string, commit: string): Promise<readonly GitFileStatus[] | null> =>
      ipcRenderer.invoke('git:commitFiles', workspaceID, commit),
    commitDiff: (workspaceID: string, commit: string, path: string): Promise<GitDiffResult> =>
      ipcRenderer.invoke('git:commitDiff', workspaceID, commit, path),
    /**
     * The branch header's Fetch/Pull/Push. Read-only ahead/behind counts come from `status` above —
     * these never trigger a fetch of their own; the behind count is only as fresh as the last one.
     */
    fetch: (workspaceID: string): Promise<GitNetworkOutcome> => ipcRenderer.invoke('git:fetch', workspaceID),
    pull: (workspaceID: string): Promise<GitNetworkOutcome> => ipcRenderer.invoke('git:pull', workspaceID),
    push: (workspaceID: string): Promise<GitNetworkOutcome> => ipcRenderer.invoke('git:push', workspaceID),
  },
  /**
   * The three sidebar-row "jump out to another app" actions. Fire-and-forget — a
   * failure is reported from main via a dialog, not sent back here.
   */
  external: {
    openInVSCode: (workspaceID: string): void => ipcRenderer.send('external:openInVSCode', workspaceID),
    openInITerm: (workspaceID: string): void => ipcRenderer.send('external:openInITerm', workspaceID),
    openOnGitHub: (workspaceID: string): void => ipcRenderer.send('external:openOnGitHub', workspaceID),
    /** Main resolves the URL from its own maps; the renderer never sends one. */
    openPullRequest: (workspaceID: string): void => ipcRenderer.send('external:openPullRequest', workspaceID),
    /** A row's or a browse link's URL. Main opens only `https:`. */
    openURL: (url: string): void => ipcRenderer.send('external:openURL', url),
    /** A link clicked in the markdown preview or a terminal pane. Main opens only `http:`, `https:` and `mailto:`. */
    openPreviewLink: (url: string): void => ipcRenderer.send('external:openPreviewLink', url),
  },
  browser: {
    /** Marks a Pull Request view's guest: its links that leave the PR open in the default browser. */
    routePullRequestLinks: (webContentsID: number): void => ipcRenderer.send('browser:routePullRequestLinks', webContentsID),
  },
  /** The Issues and Pull Requests panes. Main resolves the source, board, filter, path and remote prefix from the id alone. */
  remoteLists: {
    issues: (workspaceID: string): Promise<RemoteListRead<RemoteIssue>> => ipcRenderer.invoke('remoteLists:issues', workspaceID),
    issuesBrowseURL: (workspaceID: string): Promise<string | null> =>
      ipcRenderer.invoke('remoteLists:issuesBrowseURL', workspaceID),
    pullRequests: (workspaceID: string): Promise<RemoteListRead<GitHubPullRequest>> =>
      ipcRenderer.invoke('remoteLists:pullRequests', workspaceID),
    pullRequestsBrowseURL: (workspaceID: string): Promise<string | null> =>
      ipcRenderer.invoke('remoteLists:pullRequestsBrowseURL', workspaceID),
    /** The New Worktree sheet's server-side search across all authors. The query is the only free text. */
    searchPullRequests: (workspaceID: string, query: string): Promise<RemoteListRead<GitHubPullRequest>> =>
      ipcRenderer.invoke('remoteLists:searchPullRequests', workspaceID, query),
    /** The app's return to the foreground, on the shared 60s throttle. */
    onRefresh: (cb: () => void): (() => void) => {
      const listener = (): void => cb()
      ipcRenderer.on('remoteLists:refresh', listener)
      return () => ipcRenderer.removeListener('remoteLists:refresh', listener)
    },
  },
  /** The Pull Requests screen: the signed-in user's pull requests across every repository. */
  myPullRequests: {
    /** Only `sections` are read; the answer holds only those. */
    read: (query: MyPullRequestsQuery, sections: readonly MyPullRequestsSection[]): Promise<MyPullRequests> =>
      ipcRenderer.invoke('myPullRequests:read', query, sections),
    /** `owner/repo`, lower-cased, to the workspace that holds a clone of it. */
    repoWorkspaces: (): Promise<Record<string, string>> => ipcRenderer.invoke('myPullRequests:repoWorkspaces'),
  },
  /** The Tasks page. The same `tasks.db` the `steward` command line tool reads and writes. */
  tasks: {
    list: (): Promise<Task[]> => ipcRenderer.invoke('tasks:list'),
    /** `null` when main refused the task. */
    add: (task: NewTask): Promise<Task | null> => ipcRenderer.invoke('tasks:add', task),
    /** `null` when main refused the changes, or the task is gone. */
    update: (id: number, changes: TaskChanges): Promise<Task | null> => ipcRenderer.invoke('tasks:update', id, changes),
    delete: (id: number): Promise<boolean> => ipcRenderer.invoke('tasks:delete', id),
  },
  /** The New Worktree sheet's Linear tab. The key goes in once, to be saved; nothing brings it back. */
  linear: {
    keyStatus: (): Promise<LinearKeyStatus> => ipcRenderer.invoke('linear:keyStatus'),
    saveKey: (key: string): Promise<boolean> => ipcRenderer.invoke('linear:saveKey', key),
    /** `null` when main refused an identifier that is not a Linear issue ID. */
    lookUp: (identifier: string): Promise<LinearLookupResult | null> => ipcRenderer.invoke('linear:lookUp', identifier),
  },
  /** The quit guard's questions about unsaved buffers. */
  lifecycle: {
    onDirtyDocuments: (cb: (ids: string[] | null) => DirtyDocument[]): (() => void) =>
      answering('lifecycle:dirtyDocuments', cb),
    onSaveDocuments: (cb: (documents: DirtyDocument[]) => Promise<SaveDocumentsResult>): (() => void) =>
      answering('lifecycle:saveDocuments', cb),
    /** After both handlers are registered: until then main counts this renderer as holding nothing unsaved. */
    ready: (): void => ipcRenderer.send('lifecycle:ready'),
    /** Whether a new build was installed over the running one. */
    updateInstalled: (): Promise<boolean> => ipcRenderer.invoke('lifecycle:updateInstalled'),
    /** The same, pushed when the app comes forward after the install. */
    onUpdateInstalled: (cb: () => void): (() => void) => {
      const listener = (): void => cb()
      ipcRenderer.on('lifecycle:updateInstalled', listener)
      return () => ipcRenderer.removeListener('lifecycle:updateInstalled', listener)
    },
    /** Steward ▸ Restart Steward, through the same quit guard. */
    restart: (): void => ipcRenderer.send('lifecycle:restart'),
  },
  /** The Activity pane: the workspace's log file of every git and CLI command Steward ran. */
  activity: {
    log: (workspaceID: string): Promise<ActivityLogFile | null> => ipcRenderer.invoke('activity:log', workspaceID),
    /** The app's return to the foreground — the pane re-fetches when this fires. */
    onRefresh: (cb: () => void): (() => void) => {
      const listener = (): void => cb()
      ipcRenderer.on('activity:refresh', listener)
      return () => ipcRenderer.removeListener('activity:refresh', listener)
    },
  },
}

export type StewardApi = typeof api

contextBridge.exposeInMainWorld('steward', api)

declare global {
  interface Window {
    steward: StewardApi
  }
}
