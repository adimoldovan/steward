import { ActivityPaneView } from './activityPane.ts'
import { ChangedFilesView } from './changedFiles.ts'
import { h, type View } from './dom.ts'
import { FileTreeView } from './fileTree.ts'
import { FileViewerView, type FileViewerOptions } from './fileViewer.ts'
import type { GitRepoIDStore } from './gitRepoIDs.ts'
import { RemoteListsRowView } from './remoteListsRow.ts'
import { DIVIDER_PX, SplitterView } from './splitter.ts'
import type { ColumnRatios } from '../shared/configStore.ts'
import type { TabsSnapshot } from '../shared/fileTabs.ts'
import { isWithin } from '../shared/filePath.ts'
import type { Workspace } from '../shared/workspace.ts'

/**
 * The three columns right of the sidebar, as minimum widths and weights: terminals 360/2,
 * viewer 240/2, tree 180/1 — 1/(1+2+2) for the tree, then 2/(2+2) for the viewer.
 *
 * Both stored ratios still mean what they say — the tree's share of the window, the viewer's share
 * of what is left — but both columns now sit on the *end* side of their splitter, whose own ratio
 * is always the first child's share. So the stored value and the splitter's own meet as `1 - ratio`: where each splitter is
 * built, where it commits a drag, and in `setRatios`.
 */
export const MIN_TREE_PX = 180
export const MIN_VIEWER_PX = 240
export const MIN_TERMINALS_PX = 360
export const DEFAULT_TREE_RATIO = 0.2
export const DEFAULT_VIEWER_RATIO = 0.5

/**
 * The left column's own inner split, for a git repo workspace only (`leftColumn`,
 * `WorkspaceView.swift:668-690`): the tree above, the changed-files pane below, minThickness 120/100
 * weight 2/1.
 */
export const MIN_CHANGES_TREE_PX = 120
export const MIN_CHANGES_PX = 100
export const DEFAULT_CHANGES_RATIO = 2 / 3

/**
 * The middle column's own split: the viewer above, the remote-list row below. Not persisted — the row
 * comes and goes with a setting, and a remembered ratio would outlive its reason on the next launch.
 */
export const MIN_VIEWER_ROW_PX = 160
export const MIN_REMOTE_LISTS_PX = 120
export const DEFAULT_REMOTE_LISTS_RATIO = 2 / 3

/** What the outer split's left-hand side has to hold: the inner split at both its minimums. */
const MIN_TERMINALS_AND_VIEWER_PX = MIN_TERMINALS_PX + DIVIDER_PX + MIN_VIEWER_PX

/** The terminals column, which this view only mounts and switches (`WorkspacePanesView`). */
export interface TerminalsColumn extends View {
  show(workspace: Workspace | null): void
}

export interface WorkspaceColumnsOptions {
  readonly terminals: TerminalsColumn
  /** Passed straight to the viewer, minus `onTabsChanged`, which this view supplies to persist tabs. */
  readonly viewer: Omit<FileViewerOptions, 'onTabsChanged'>
  /** Shared with the sidebar's own git badge — one `workspaces:gitRepos()` read, not two. */
  readonly gitRepos: GitRepoIDStore
  /** A refusal from a remote-list pane's Open in New Worktree — the sidebar's own alert shows it. */
  readonly onWorktreeRefusal?: (message: string) => void
}

/**
 * The three columns, and the two things they remember per workspace: the divider ratios and the
 * open tabs. `SplitterView` takes two children, so they are nested rather than generalised — the
 * vertical splits go *inside* a column, not into more columns.
 *
 * **Both splitters around the file viewer are built once and never taken apart.** The viewer holds
 * two `<webview>`s, and a `<webview>` loses its guest — its page, its history, everything — the
 * moment anything above it in the tree is re-parented. Hiding the tree or the remote-list row by
 * building a splitter around the viewer and disposing it again did exactly that, and left every
 * browser in the window blank until the workspace was evicted. So the tree lives in a host element
 * of its own that is rebuilt freely, and showing or hiding a side is `setEndCollapsed`.
 */
export class WorkspaceColumnsView implements View {
  readonly el = h('div', { class: 'workspace-columns' })
  readonly viewer: FileViewerView
  /** Bottom of the middle column, on every workspace — the file viewer above it. */
  private readonly activity = new ActivityPaneView()
  /** Under the viewer, for a main git workspace only — see `updateRemoteLists`. */
  private readonly remoteLists: RemoteListsRowView
  private readonly remoteListsSplit: SplitterView
  /** The latest object for the shown workspace, which a settings edit replaces under the same id. */
  private remoteListsWorkspace: Workspace | null = null
  private readonly viewerColumn: HTMLElement
  private readonly terminals: TerminalsColumn
  private readonly inner: SplitterView
  /** Holds whatever the tree column currently is — the tree alone, or the tree over the changed
   *  files — so that rebuild never touches the splitter the viewer hangs off. */
  private readonly treeHostEl = h('div', { class: 'workspace-columns__tree-host' })
  private readonly outer: SplitterView
  private tree: FileTreeView | null = null
  private changedFiles: ChangedFilesView | null = null
  /** The tree/changes rows split, mounted only for a git repo workspace — see `mountColumns`. */
  private treeInner: SplitterView | null = null
  /** Which layout `mountColumns` last built, so a workspace switch remounts only when this changes. */
  private mountedAsRepo: boolean | null = null
  /** The shared store's latest answer — see the constructor's `subscribe`. Not fetched here at all. */
  private gitRepoIDs: ReadonlySet<string>

  private workspace: Workspace | null = null
  private workspaceID: string | null = null
  private treeRatio = DEFAULT_TREE_RATIO
  private viewerRatio = DEFAULT_VIEWER_RATIO
  private changesRatio = DEFAULT_CHANGES_RATIO
  private remoteListsRatio = DEFAULT_REMOTE_LISTS_RATIO
  /**
   * Starts hidden and is turned on by the persisted setting, never the other way round: mounting
   * the tree first would start a recursive watch on a column the reader has hidden, for as long as
   * the read takes.
   */
  private treeVisible = false
  /**
   * Set by whichever of the menu and the persisted read got there first. Both write the same field,
   * and the read is the slow one, so without this a View ▸ Show File Tree pressed inside the round
   * trip would be undone by an answer that predates it.
   */
  private treeVisibilityKnown = false
  /**
   * The last tab snapshot the viewer reported, and the last one believed to be on disk. The first
   * stops a re-render that changed no tab from writing; the second stops the empty set a
   * workspace shows before its restore lands from overwriting what is stored for it.
   */
  private lastSeen = ''
  private persisted: string | null = null
  private restored = false
  /** Bumped on every workspace switch, so a slow read cannot land in the workspace that replaced it. */
  private generation = 0
  /** Whether the divider has been dragged since this workspace was shown — see `applyRatios`. */
  private ratiosTouched = false
  private readonly disposers: Array<() => void> = []
  private disposed = false

  constructor(options: WorkspaceColumnsOptions) {
    this.terminals = options.terminals
    this.gitRepoIDs = options.gitRepos.ids
    this.viewer = new FileViewerView({
      ...options.viewer,
      onTabsChanged: this.onTabsChanged,
      revealInFileBrowser: (path) => this.revealInFileBrowser(path),
    })
    this.remoteLists = new RemoteListsRowView(options.onWorktreeRefusal, options.viewer.pullRequests)
    this.remoteListsSplit = new SplitterView(
      this.viewer.el,
      this.remoteLists.el,
      DEFAULT_REMOTE_LISTS_RATIO,
      (ratio) => this.commitRatios({ remoteLists: ratio }),
      { axis: 'rows', minStart: MIN_VIEWER_ROW_PX, minEnd: MIN_REMOTE_LISTS_PX },
    )
    // The outer split needs no such line: `mountColumns` below collapses it from `treeVisible`.
    this.remoteListsSplit.setEndCollapsed(true)
    this.viewerColumn = h('div', { class: 'workspace-columns__viewer-column' }, this.remoteListsSplit.el, this.activity.el)
    this.inner = new SplitterView(
      this.terminals.el,
      this.viewerColumn,
      1 - this.viewerRatio,
      (ratio) => this.commitRatios({ viewer: 1 - ratio }),
      { axis: 'columns', minStart: MIN_TERMINALS_PX, minEnd: MIN_VIEWER_PX },
    )
    this.outer = new SplitterView(
      this.inner.el,
      this.treeHostEl,
      1 - this.treeRatio,
      (ratio) => this.commitRatios({ tree: 1 - ratio }),
      { axis: 'columns', minStart: MIN_TERMINALS_AND_VIEWER_PX, minEnd: MIN_TREE_PX },
    )
    this.el.append(this.outer.el)
    this.mountColumns()
    this.disposers.push(
      window.steward.menu.on('menu:toggleFileTree', (visible) => this.setTreeVisible(visible)),
      // The shared store's own answer, not a fetch of this view's own — see WorkspaceColumnsOptions.
      // Covers both the answer landing after a workspace already showing turns out to need it, and a
      // later change (e.g. a window-focus refresh finding a workspace freshly `git init`-ed).
      options.gitRepos.subscribe((ids) => {
        this.gitRepoIDs = ids
        this.updateRemoteLists(this.remoteListsWorkspace)
        if (this.treeVisible && this.isRepo(this.workspaceID) !== this.mountedAsRepo) this.mountColumns()
      }),
    )
    void window.steward.uiState
      .fileTreeVisible()
      .catch((): boolean => true)
      .then((visible) => {
        if (this.disposed || this.treeVisibilityKnown) return
        this.setTreeVisible(visible)
        this.treeVisibilityKnown = true
      })
  }

  private isRepo(id: string | null): boolean {
    return id !== null && this.gitRepoIDs.has(id)
  }

  /** Switches every column to `workspace`, then restores that workspace's ratios and tabs. */
  show(workspace: Workspace | null): void {
    const id = workspace?.id ?? null
    // Unconditional: the terminals column reports the foreground workspace on every selection,
    // including a re-selection of the one already showing.
    this.terminals.show(workspace)
    // Also unconditional: the issue and pull request settings are read live, and an edit re-selects the same id.
    this.updateRemoteLists(workspace)
    if (id === this.workspaceID) {
      // A settings edit re-selects the same id with a new object; the viewer reads the Default URL off it.
      this.workspace = workspace
      this.viewer.show(workspace)
      return
    }
    // The watch belongs here rather than to the file tree, which was its first consumer but is not
    // its only one: the document store reloads an externally edited file on the same signal, and
    // the viewer re-stats the open tab on it. Both stay on screen when the tree is hidden.
    this.stopWatch()
    this.workspace = workspace
    this.workspaceID = id
    this.restored = false
    this.persisted = null
    this.ratiosTouched = false
    this.generation += 1
    if (id !== null) window.steward.files.watch(id)
    // A remount only when this switch crosses the repo/non-repo line — an ordinary switch between
    // two workspaces of the same kind keeps the tree's expansion state instead of losing it.
    if (this.treeVisible && this.isRepo(id) !== this.mountedAsRepo) {
      this.mountColumns()
    } else {
      this.tree?.show(workspace)
      this.changedFiles?.show(workspace)
    }
    this.viewer.show(workspace)
    this.activity.show(workspace)
    this.applyRatios(id, this.generation)
    this.restoreOpenFiles(id, this.generation)
  }

  /**
   * View ▸ Show File Tree. Hidden means gone, not blank: the tree view is disposed, which is what
   * stops its recursive filesystem watch. The outer split stays — it is collapsed, so the two
   * remaining columns take the whole width — because taking it apart would re-parent the viewer.
   */
  setTreeVisible(visible: boolean): void {
    this.treeVisibilityKnown = true
    if (visible === this.treeVisible) return
    this.treeVisible = visible
    this.mountColumns()
  }

  /** Shows a hidden tree first, through main, so the View menu's checkbox and the saved setting follow. */
  private revealInFileBrowser(path: string): void {
    if (this.workspace === null || !isWithin(path, this.workspace.path)) return
    if (!this.treeVisible) {
      this.setTreeVisible(true)
      void window.steward.uiState.setFileTreeVisible(true)
    }
    this.tree?.reveal(path)
  }

  dispose(): void {
    this.disposed = true
    this.stopWatch()
    for (const dispose of this.disposers) dispose()
    this.disposers.length = 0
    this.tree?.dispose()
    this.tree = null
    this.changedFiles?.dispose()
    this.changedFiles = null
    this.treeInner?.dispose()
    this.treeInner = null
    this.outer.dispose()
    this.inner.dispose()
    this.remoteListsSplit.dispose()
    this.remoteLists.dispose()
    this.viewer.dispose()
    this.activity.dispose()
    this.terminals.dispose()
    this.el.remove()
  }

  /** Shows or hides the remote-list row, splitting the viewer's height with it only while it shows. */
  private updateRemoteLists(workspace: Workspace | null): void {
    this.remoteListsWorkspace = workspace
    const visible = this.remoteLists.show(workspace, this.isRepo(workspace?.id ?? null))
    this.remoteListsSplit.setEndCollapsed(!visible)
  }

  private stopWatch(): void {
    if (this.workspaceID !== null) window.steward.files.unwatch(this.workspaceID)
  }

  private mountColumns(): void {
    this.tree?.dispose()
    this.tree = null
    this.changedFiles?.dispose()
    this.changedFiles = null
    this.treeInner?.dispose()
    this.treeInner = null
    this.outer.setEndCollapsed(!this.treeVisible)
    if (!this.treeVisible) {
      this.mountedAsRepo = null
      return
    }
    const isRepo = this.isRepo(this.workspaceID)
    this.mountedAsRepo = isRepo
    const tree = new FileTreeView({
      onOpen: (path) => this.viewer.open(path),
      onOpenPinned: (path) => this.viewer.openPinned(path),
      hasUnsavedEditsUnder: (path) => this.viewer.hasUnsavedEditsUnder(path),
      closeTabsUnder: (path) => this.viewer.closeTabsUnder(path),
    })
    this.tree = tree
    tree.show(this.workspace)

    let treeEl: HTMLElement = tree.el
    if (isRepo) {
      const changedFiles = new ChangedFilesView({
        onOpenDiff: (path, side) => this.viewer.openDiff(path, side),
        onOpenCommitDiff: (commit, path) => this.viewer.openCommitDiff(commit, path),
        onOpenSource: (path) => this.viewer.open(path),
      })
      this.changedFiles = changedFiles
      changedFiles.show(this.workspace)
      this.treeInner = new SplitterView(
        tree.el,
        changedFiles.el,
        this.changesRatio,
        (ratio) => this.commitRatios({ changes: ratio }),
        { axis: 'rows', minStart: MIN_CHANGES_TREE_PX, minEnd: MIN_CHANGES_PX },
      )
      treeEl = this.treeInner.el
    }
    this.treeHostEl.replaceChildren(treeEl)
  }

  private commitRatios(change: Partial<ColumnRatios>): void {
    this.treeRatio = change.tree ?? this.treeRatio
    this.viewerRatio = change.viewer ?? this.viewerRatio
    this.changesRatio = change.changes ?? this.changesRatio
    this.remoteListsRatio = change.remoteLists ?? this.remoteListsRatio
    this.ratiosTouched = true
    const id = this.workspaceID
    if (id === null) return
    window.steward.uiState.setColumnRatios(id, {
      tree: this.treeRatio,
      viewer: this.viewerRatio,
      changes: this.changesRatio,
      remoteLists: this.remoteListsRatio,
    })
  }

  private applyRatios(id: string | null, generation: number): void {
    this.setRatios({ tree: DEFAULT_TREE_RATIO, viewer: DEFAULT_VIEWER_RATIO })
    if (id === null) return
    void window.steward.uiState
      .columnRatios(id)
      .catch(() => null)
      .then((ratios) => {
        if (this.disposed || generation !== this.generation || ratios === null) return
        // A drag inside the round trip is already on disk; letting the older answer win would put
        // the screen and the file out of step until the next switch.
        if (this.ratiosTouched) return
        this.setRatios(ratios)
      })
  }

  private setRatios({ tree, viewer, changes = DEFAULT_CHANGES_RATIO, remoteLists = DEFAULT_REMOTE_LISTS_RATIO }: ColumnRatios): void {
    this.treeRatio = tree
    this.viewerRatio = viewer
    this.changesRatio = changes
    this.remoteListsRatio = remoteLists
    this.outer.setRatio(1 - tree)
    this.inner.setRatio(1 - viewer)
    this.treeInner?.setRatio(changes)
    this.remoteListsSplit.setRatio(remoteLists)
  }

  private restoreOpenFiles(id: string | null, generation: number): void {
    if (id === null) {
      this.finishRestore(null)
      return
    }
    void window.steward.uiState
      .openFiles(id)
      .catch((): TabsSnapshot | null => null)
      .then((snapshot) => {
        if (this.disposed || generation !== this.generation) return
        if (snapshot !== null) this.viewer.restore(id, snapshot)
        this.finishRestore(snapshot)
      })
  }

  /**
   * The baseline becomes what is *stored*, not what is showing, and the viewer is then compared
   * against it. The two differ in one case that matters: a file opened from the tree before the
   * read landed makes the restore a no-op, and treating that as already saved would leave the
   * reader's own tab unwritten until they happened to open another one. `null` — nothing stored,
   * a corrupt file, or one whose every file has gone — takes the empty set as the baseline, which
   * is what keeps an empty column from writing over any of them.
   */
  private finishRestore(stored: TabsSnapshot | null): void {
    this.restored = true
    this.persisted = snapshotKey(stored ?? { openFiles: [], activeURL: null })
    this.onTabsChanged(this.viewer.tabsSnapshot())
  }

  private readonly onTabsChanged = (snapshot: TabsSnapshot): void => {
    this.lastSeen = snapshotKey(snapshot)
    const id = this.workspaceID
    if (!this.restored || id === null || this.lastSeen === this.persisted) return
    this.persisted = this.lastSeen
    window.steward.uiState.setOpenFiles(id, snapshot)
  }
}

/** Compares two snapshots by what they mean, so neither key order nor a spare field can fake a change. */
function snapshotKey(snapshot: TabsSnapshot): string {
  return JSON.stringify({
    openFiles: snapshot.openFiles.map((tab) => [tab.url, tab.isPreview]),
    activeURL: snapshot.activeURL,
  })
}
