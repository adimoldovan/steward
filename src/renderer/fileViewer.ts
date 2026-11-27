import { copyToClipboard } from './clipboard.ts'
import { h, type View } from './dom.ts'
import { commitDiffTabURL, diffSourceKey, diffTabURL, isDiffTab, parseDiffTab } from '../shared/diffTab.ts'
import { displayName, isWithin, standardize } from '../shared/filePath.ts'
import { imageTypeFor, MAX_EDITABLE_BYTES } from '../shared/fileTree.ts'
import { isMarkdown } from '../shared/markdownHTML.ts'
import {
  activate,
  close as closeTab,
  emptyTabs,
  openInNewTab,
  replacePreview,
  restore as restoreTabs,
  snapshot as tabsSnapshot,
  type TabsSnapshot,
  type TabsState,
} from '../shared/fileTabs.ts'
import {
  cancelClose,
  cancelSaveConflict,
  discardChangesAndClose,
  dontSaveAndClose,
  emptyCloseState,
  overwriteAndClose,
  requestClose,
  requestCloseMany,
  saveAndClose,
  type CloseResult,
  type CloseState,
} from '../shared/fileTabClose.ts'
import { DocumentStore, type CreateBuffer, type DocumentState, type FileDocument, type SaveOutcome } from './documents.ts'
import { TabBarView } from './tabBar.ts'
import type { DiffDisplay } from './diffEditor.ts'
import type { DiffSide, GitDiffResult } from '../shared/gitDiff.ts'
import {
  alertElement,
  closeConfirmAlert,
  DENIED_REASON,
  saveConflictAlert,
  saveFailureAlert,
  type AlertSpec,
} from './viewerAlerts.ts'
import type { PathKind } from '../shared/fileSystem.ts'
import { resolvedBrowserURL, type Workspace } from '../shared/workspace.ts'
import type { PullRequestMap } from '../shared/worktreePullRequest.ts'
import type { PullRequestMapSource } from './pullRequestMaps.ts'
import { BrowserController, syncPullRequestBrowser, type BrowserGuest, type GuestEvents } from './browserController.ts'
import { BrowserPaneView, WebviewGuest } from './browserPane.ts'
import { MarkdownPreviewView } from './markdownPreview.ts'
import { SplitterView } from './splitter.ts'
import { saveAll, type ConflictChoice, type DirtyDocument, type SaveDocumentsResult } from '../shared/unsavedChanges.ts'

/** `DelayedProgressView.swift:11` — nothing at all for this long, then a spinner. */
export const SPINNER_DELAY_MS = 400
/** Matches `changedFiles.ts`'s `DEBOUNCE_MS` for the same `files:changed` burst. */
export const DIFF_RELOAD_DEBOUNCE_MS = 150
/** A burst of typing renders once, this long after the last keystroke. */
export const MARKDOWN_PREVIEW_DEBOUNCE_MS = 200
const MARKDOWN_PREVIEW_MIN_PX = 200
const EVEN_SPLIT = 0.5

/** What the viewer shows below the tab strip. Every branch is decided by `route` and nothing else. */
export type Route =
  | { readonly kind: 'empty' }
  | { readonly kind: 'folder'; readonly path: string }
  | { readonly kind: 'loading'; readonly path: string }
  | { readonly kind: 'editor' }
  | { readonly kind: 'tooLarge'; readonly path: string; readonly byteCount: number }
  | { readonly kind: 'image'; readonly path: string; readonly mediaType: string }
  | { readonly kind: 'pdf'; readonly path: string }
  | { readonly kind: 'external'; readonly path: string }
  /** A diff tab. `result` is `null` while the read that will fill it is still in flight. */
  | { readonly kind: 'diff'; readonly url: string; readonly result: GitDiffResult | null }

/**
 * The routing table, hoisted out of the view so it is testable without a DOM.
 *
 * The order is load-bearing. The live stat is consulted *before* the document, so a file deleted
 * while it is open falls to the empty state instead of drawing a preview of what used to be there,
 * whatever its buffer still holds.
 *
 * `pathKind` is `null` while the stat is in flight, `documentState` `null` until the store has a
 * document for the path.
 */
export function route(
  activePath: string | null,
  pathKind: PathKind | null,
  documentState: DocumentState | null,
  diffResult: GitDiffResult | null = null,
): Route {
  if (activePath === null) return { kind: 'empty' }
  // Ahead of both lookups below, because neither can answer for a diff: its url is not a path on
  // disk, so the stat would report `missing` and the store would hold nothing.
  if (isDiffTab(activePath)) return { kind: 'diff', url: activePath, result: diffResult }
  if (pathKind === 'missing') return { kind: 'empty' }
  if (pathKind === 'directory') return { kind: 'folder', path: activePath }
  if (pathKind === null || documentState === null) return { kind: 'loading', path: activePath }

  switch (documentState.kind) {
    case 'loading':
      return { kind: 'loading', path: activePath }
    case 'text':
      return { kind: 'editor' }
    case 'tooLarge':
      return { kind: 'tooLarge', path: activePath, byteCount: documentState.byteCount }
    case 'nonText': {
      if (documentState.extension === 'pdf') return { kind: 'pdf', path: activePath }
      const mediaType = imageTypeFor(documentState.extension)
      if (mediaType !== null) return { kind: 'image', path: activePath, mediaType }
      return { kind: 'external', path: activePath }
    }
    // A read the containment boundary refused, or a buffer already forgotten. Neither can survive
    // the stat above — a path outside the root reads as `missing` there — so both land here only
    // as leftovers, and the empty state is the one answer consistent with what the stat would say.
    case 'denied':
    case 'closed':
      return { kind: 'empty' }
  }
}

/**
 * Decimal, as macOS is: 100 MiB reads as "104.9 MB". The notice quotes both the file's size and
 * the limit, so the two have to be comparable.
 */
export function formatBytes(byteCount: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB']
  let value = byteCount
  let unit = 0
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000
    unit += 1
  }
  return unit === 0 ? `${value} ${units[0] ?? ''}`.trim() : `${value.toFixed(1)} ${units[unit] ?? ''}`.trim()
}

/**
 * The slice of the Monaco editor the viewer uses. Injected so routing and the tab strip stay
 * testable: Monaco's first render reaches for a canvas happy-dom does not have.
 */
export interface ViewerEditor extends View {
  show(document: FileDocument | null): void
}

/** The same arrangement for the diff editor: injected, so the routing stays testable without Monaco. */
export interface ViewerDiffEditor extends View {
  show(diff: DiffDisplay | null): void
}

export interface FileViewerOptions {
  /** Called once, with the persisted app-wide word-wrap setting. Never called again — one editor per column. */
  readonly createEditor: (wordWrap: boolean) => ViewerEditor
  /** Built alongside the editor, from the same one read of the setting, and just as long-lived. */
  readonly createDiffEditor: (wordWrap: boolean) => ViewerDiffEditor
  readonly createBuffer: CreateBuffer
  /** Defaults to the system clipboard; overridable so tests don't need a real one. */
  readonly copyToClipboard?: (text: string) => void
  /** ⌘W's fall-through target. Injected so a test can watch it without a real window closing under it. */
  readonly closeWindow?: () => void
  /**
   * Whether a terminal pane holds focus, which is ⌘W's gate. Injected alongside `closeWindow` so a
   * test can put focus in a terminal without one; the default reads the real focus.
   */
  readonly isTerminalFocused?: () => boolean
  /**
   * The tab set, on every change and on nothing else — the viewer neither knows nor cares that it
   * is persisted. Called with the snapshot the workspace *currently* shows, so a switch reports the
   * incoming workspace's empty set before its restore lands; the caller is the one that knows which
   * workspace that belongs to.
   */
  readonly onTabsChanged?: (snapshot: TabsSnapshot) => void
  /** The detected PR per worktree, which decides the Pull Request chip. Absent means no worktree has one. */
  readonly pullRequests?: PullRequestMapSource
  /** The browser views' guest. Defaults to a `<webview>`; a test injects one it can watch. */
  /** `routesLinksOut` is set for the Pull Request view's guest, whose links that leave the PR open in the default browser. */
  readonly createGuest?: (events: GuestEvents, routesLinksOut: boolean) => BrowserGuest
  /** Selects `path` in the file tree, which this view does not own. */
  readonly revealInFileBrowser?: (path: string) => void
}

/**
 * The two views pinned at the strip's trailing edge. A mode beside the tab set, not a tab in it:
 * never closable or reorderable. It is remembered per workspace for the window's life, the way the
 * active tab is, so a switch away and back comes back to the view it left — but it is not persisted,
 * so a fresh launch starts every workspace on its files.
 */
export type SpecialTab = 'browser' | 'pullRequest'

/** One workspace's two browser views, kept for the app's lifetime so page and history survive a switch. */
interface BrowserSession {
  readonly browser: BrowserPaneView
  readonly pullRequest: BrowserPaneView
}

/**
 * ⌘W's focus gate, read off the DOM. It admits neutral focus for free, which is the subtle half
 * of the rule: after a close, `activeElement` is `body` or null, neither of which is inside a
 * terminal, so the next press is taken by the *next* tab rather than by the window.
 */
function terminalHasFocus(): boolean {
  return document.activeElement?.closest('.terminal-pane') != null
}

interface Pane {
  readonly el: HTMLElement
  /** Called on every render, after the pane is mounted. */
  sync?(): void
  setRatio?(ratio: number): void
  dispose(): void
}

function staticPane(el: HTMLElement): Pane {
  return { el, dispose: () => el.remove() }
}

function messagePane(title: string, detail: string): HTMLElement {
  return h(
    'div',
    { class: 'viewer-pane viewer-message' },
    h('div', { class: 'viewer-message__title' }, title),
    h('div', { class: 'viewer-message__detail' }, detail),
  )
}

/**
 * The viewer column: the tab strip, whatever the active tab routes to, and the one alert that may
 * be up over them. It owns the workspace's tab set and its `DocumentStore`; the file tree drives it
 * through `open`/`openPinned` and knows nothing about either.
 */
export class FileViewerView implements View {
  readonly el = h('div', { class: 'file-viewer' })
  private readonly bodyEl = h('div', { class: 'viewer-body' })
  /** Every workspace's browser views, hidden rather than detached: a `<webview>` out of the document loses its guest. */
  private readonly browserHostEl = h('div', { class: 'viewer-browsers' })
  private readonly pullRequestChip = specialChip('pullRequest', 'git-pull-request', 'Pull Request', 'Pull request')
  private readonly browserChip = specialChip('browser', 'globe', 'Browser', 'Web browser')
  private readonly specialChipsEl = h('div', { class: 'tab-bar__special' })
  private readonly previewToggleIcon = h('i', { class: 'codicon codicon-eye-closed' })
  private readonly previewToggle = h(
    'div',
    { class: 'special-tab', role: 'button', 'aria-label': 'Preview Markdown', 'data-testid': 'markdown-preview-toggle' },
    this.previewToggleIcon,
  )
  /** The editor's share beside the markdown preview, app-wide. */
  private previewRatio = EVEN_SPLIT
  private readonly browserSessions = new Map<string, BrowserSession>()
  /** Which view each workspace was last on. A workspace with no entry is on its files. */
  private readonly specials = new Map<string, SpecialTab>()
  /**
   * The workspaces on a first visit that has shown no PR yet. One detected during the visit takes the
   * view, unless the reader chose a view first. Kept apart from `specials`, so a wait is never read
   * as a remembered view.
   */
  private readonly awaitsPullRequest = new Set<string>()
  /** The current workspace's PR URL as last seen, so only a change reaches `syncPullRequestBrowser`. */
  private pullRequestURL: string | null = null
  private readonly tabBar: TabBarView
  private readonly copyToClipboard: (text: string) => void
  private readonly closeWindow: () => void
  private readonly isTerminalFocused: () => boolean
  private readonly disposers: Array<() => void> = []

  private workspace: Workspace | null = null
  /**
   * One store per workspace, kept for the life of this view rather than rebuilt on every switch: a
   * store disposed on the way out takes every unsaved edit with it, and the tab's dirty dot — the
   * only warning there is — goes with the tab.
   */
  private readonly stores = new Map<string, DocumentStore>()
  private store: DocumentStore | null = null
  private storeUnsubscribe: (() => void) | null = null
  private tabs: TabsState = emptyTabs
  private closeState: CloseState = emptyCloseState

  private editor: ViewerEditor | null = null
  private diffEditor: ViewerDiffEditor | null = null
  private pane: Pane | null = null
  private paneKey: string | null = null

  /**
   * The diff showing, the `workspace + tab url` it belongs to, and the guard that keeps a slow read
   * out of the diff that replaced it. `diffResult` is deliberately *not* cleared on a reload — see
   * `syncDiff`. The guard is bumped by `syncDiff` alone: every path that changes the active tab
   * goes through it, so nothing else can supersede a read.
   */
  private diffResult: GitDiffResult | null = null
  private diffSource: string | null = null
  private diffGeneration = 0
  /** Git rewrites `.git/` on every operation, so an open diff can see a `files:changed`
   * burst — a rebase, say — spend one to three git calls per batch. Trailing-debounced the same
   * 150ms `ChangedFilesView` uses; a direct `openDiff`/tab-activation reload stays immediate. */
  private diffReloadTimer: ReturnType<typeof setTimeout> | null = null

  /**
   * The current selection's stat, and only the current selection's — one answer, replaced, never a
   * map keyed by tab. It keeps the last answer for the path being shown purely so a change signal
   * doesn't blink the pane back to a spinner while the fresh stat is in flight.
   */
  private activeStat: { readonly path: string; readonly kind: PathKind } | null = null
  private statGeneration = 0
  private previewGeneration = 0
  private previewURL: string | null = null

  private alert: AlertSpec | null = null
  private renderedAlert: AlertSpec | null = null
  private alertEl: HTMLElement | null = null
  /** Answers the conflict alert `saveDocuments` put up, so a switch or a dispose that takes it down cannot leave main waiting. */
  private answerConflict: ((choice: ConflictChoice) => void) | null = null
  /** The name of every workspace a store was made for, for a conflict alert about one not on screen. */
  private readonly workspaceNames = new Map<string, string>()

  private disposed = false

  constructor(private readonly options: FileViewerOptions) {
    this.copyToClipboard = options.copyToClipboard ?? copyToClipboard
    this.closeWindow = options.closeWindow ?? (() => window.close())
    this.isTerminalFocused = options.isTerminalFocused ?? terminalHasFocus
    this.tabBar = new TabBarView({
      onActivate: (url) => this.activateTab(url),
      onPin: (url) => this.openPinned(url),
      onClose: (url) => this.requestCloseTab(url),
      onCloseMany: (urls) => this.requestCloseTabs(urls),
      onReveal: (url) => this.reveal(url),
      // A diff tab's url is its `steward-diff:` key, not a path — resolve it to the real file
      // path first, the same way `absolutePathFor` already does for closing a renamed tab.
      onCopyPath: (url) => this.copyToClipboard(this.absolutePathFor(url) ?? url),
      onRevealInFileBrowser: (url) => options.revealInFileBrowser?.(this.absolutePathFor(url) ?? url),
      copyToClipboard: (text) => this.copyToClipboard(text),
    })
    this.browserChip.addEventListener('click', () => this.showSpecial('browser'))
    this.pullRequestChip.addEventListener('click', () => this.showSpecial('pullRequest'))
    this.previewToggle.addEventListener('click', () => this.toggleMarkdownPreview())
    this.el.append(h('div', { class: 'viewer-header' }, this.tabBar.el, this.specialChipsEl), this.bodyEl, this.browserHostEl)
    if (options.pullRequests !== undefined) {
      this.disposers.push(options.pullRequests.subscribe((map) => this.onPullRequests(map)))
    }

    this.disposers.push(window.steward.menu.on('menu:save', () => void this.saveActive()))
    this.disposers.push(window.steward.menu.on('menu:closeTab', () => this.closeActiveTabOrWindow()))
    this.disposers.push(window.steward.menu.on('menu:focusAddressBar', () => this.activeSpecialPane()?.focusAddressBar()))
    this.disposers.push(
      window.steward.files.onChanged((workspaceID, signal) => {
        // Deliberately every batch, not only a tree-changing one: the stat this re-runs is what
        // notices a file deleted out from under an open tab.
        if (workspaceID === this.workspace?.id) this.scheduleStatRefresh()
        // The one listener every store shares: a per-store subscription would grow with the number
        // of workspaces visited and fan every batch out across all of them.
        this.stores.get(workspaceID)?.reconcile(signal)
      }),
    )
    document.addEventListener('keydown', this.onKeyDown)
    this.disposers.push(() => document.removeEventListener('keydown', this.onKeyDown))
    document.addEventListener('keydown', this.onFocusAddressBar)
    this.disposers.push(() => document.removeEventListener('keydown', this.onFocusAddressBar))

    // The editor is built once, after the persisted setting arrives, and lives as long as this
    // view: rebuilding it per file would throw away the per-tab caret and scroll it holds.
    void window.steward.uiState
      .wordWrap()
      .catch((): boolean => false)
      .then((wordWrap) => {
        if (this.disposed) return
        this.editor = this.options.createEditor(wordWrap)
        this.diffEditor = this.options.createDiffEditor(wordWrap)
        this.render()
      })
    void window.steward.uiState
      .markdownPreviewRatio()
      .catch((): number => EVEN_SPLIT)
      .then((ratio) => {
        if (this.disposed) return
        this.previewRatio = ratio
        this.pane?.setRatio?.(ratio)
      })

    this.render()
  }

  /**
   * Switches to `workspace` (or to nothing). The previous workspace's tabs are dropped and read
   * back from disk on the way in again; its **buffers are not** — they stay in `stores`, so an
   * unsaved edit survives a switch.
   */
  show(workspace: Workspace | null): void {
    const id = workspace?.id ?? null
    if (workspace !== null) this.workspaceNames.set(workspace.id, workspace.name)
    if (id === (this.workspace?.id ?? null)) {
      // A settings edit re-selects the same id with a new object: a changed Default URL still seeds an unloaded browser.
      this.workspace = workspace
      if (workspace !== null) this.browserSession(workspace.id).browser.controller.updateDefaultURLIfUnloaded(resolvedBrowserURL(workspace))
      return
    }
    // The wait ends with the visit, so only the workspace on screen is ever in the set.
    if (this.workspace !== null) this.awaitsPullRequest.delete(this.workspace.id)
    this.answerConflict?.('cancel')
    // Before the store is let go of: the editor stashes the outgoing tab's view state into its
    // document, and should not be left pointing at a model in a store this view is no longer
    // rendering.
    this.editor?.show(null)
    this.diffEditor?.show(null)
    this.storeUnsubscribe?.()
    this.storeUnsubscribe = null
    this.store = null
    this.workspace = workspace
    this.tabs = emptyTabs
    this.closeState = emptyCloseState
    this.alert = null
    this.activeStat = null
    this.statGeneration += 1
    this.previewGeneration += 1
    this.resetDiff()
    this.pullRequestURL = null
    if (workspace !== null) {
      const session = this.browserSession(workspace.id)
      session.browser.controller.updateDefaultURLIfUnloaded(resolvedBrowserURL(workspace))
      // Seed only: a switch back must never reload a page the reader navigated to.
      this.pullRequestURL = this.options.pullRequests?.value[workspace.id]?.url ?? null
      if (this.pullRequestURL !== null) session.pullRequest.controller.updateDefaultURLIfUnloaded(this.pullRequestURL)
      const existing = this.stores.get(workspace.id)
      // No store yet means a first show, which opens on the PR.
      if (existing === undefined) {
        if (this.pullRequestURL === null) this.awaitsPullRequest.add(workspace.id)
        else this.specials.set(workspace.id, 'pullRequest')
      }
      // Only the workspace on screen is watched, so a returning one's buffers missed every edit made
      // while it was away. Clean ones re-read; dirty ones are left alone, as on any signal.
      existing?.reconcile({ paths: null, treeChanged: false, statusChanged: false, refsChanged: false })
      const store = existing ?? new DocumentStore(workspace.id, this.options.createBuffer)
      this.stores.set(workspace.id, store)
      this.store = store
      this.storeUnsubscribe = store.onChange(() => this.render())
    }
    this.render()
  }

  /** Single click in the tree: the file takes the one preview slot, displacing whatever was in it. */
  open(path: string): void {
    const store = this.store
    if (store === null || this.alert !== null) return
    const { state, displaced } = replacePreview(this.tabs, path, (url) => store.isDirty(url))
    this.setSpecial(null)
    this.tabs = state
    if (displaced !== null) store.forget(displaced)
    store.open(path)
    this.refreshStat()
  }

  /**
   * A click in the changed-files pane. The diff takes the one preview slot exactly as a file does,
   * but nothing here opens a document: a diff tab never reaches the store, so it can never be dirty.
   */
  openDiff(path: string, side: DiffSide): void {
    this.openDiffTab(diffTabURL(path, side))
  }

  /** One file in one commit, in the same preview slot. Read-only like every diff tab. */
  openCommitDiff(commit: string, path: string): void {
    this.openDiffTab(commitDiffTabURL(commit, path))
  }

  private openDiffTab(url: string): void {
    const store = this.store
    if (store === null || this.alert !== null) return
    const { state, displaced } = replacePreview(this.tabs, url, (candidate) => store.isDirty(candidate))
    this.setSpecial(null)
    this.tabs = state
    if (displaced !== null) store.forget(displaced)
    this.refreshStat()
  }

  /** What `onTabsChanged` last reported, for a caller that needs to ask rather than wait to be told. */
  tabsSnapshot(): TabsSnapshot {
    return tabsSnapshot(this.tabs)
  }

  /**
   * Replays a persisted tab set. `workspaceID` is checked rather than trusted: the read that
   * produced this snapshot is asynchronous, and one that lands after the reader has switched
   * workspaces would otherwise open the previous workspace's files in this one.
   */
  restore(workspaceID: string, snapshot: TabsSnapshot): void {
    const store = this.store
    if (store === null || workspaceID !== this.workspace?.id) return
    // `restoreTabs` is a no-op once anything is open, so a click that beat the read stands.
    const next = restoreTabs(this.tabs, snapshot)
    if (next === this.tabs) return
    this.tabs = next
    // `snapshot` drops diff tabs, so one here came from a hand-edited config; opening a document
    // for its url would read a path that does not exist.
    for (const tab of next.tabs) if (!isDiffTab(tab.url)) store.open(tab.url)
    this.refreshStat()
  }

  /**
   * Double click in the tree: pinned, in place if it was already open.
   *
   * Both of these refuse while an alert is up. The alert's backdrop covers this column and no more
   * — deliberately, so the terminals stay readable — which leaves the file tree as the one way to
   * change the active tab out from under a prompt that names a file.
   */
  openPinned(path: string): void {
    const store = this.store
    if (store === null || this.alert !== null) return
    this.setSpecial(null)
    this.tabs = openInNewTab(this.tabs, path)
    store.open(path)
    this.refreshStat()
  }

  /**
   * The file tree's rename gate: whether any open tab at or under `path` is dirty. A file tab
   * matches only itself; a diff tab is never dirty (`DocumentStore` never opens a document for
   * one), so only file tabs can ever answer true.
   */
  hasUnsavedEditsUnder(path: string): boolean {
    const store = this.store
    if (store === null) return false
    return store.dirtyPaths().some((dirty) => isWithin(dirty, path))
  }

  /**
   * `closeTabs(under:)` (`WorkspaceView.swift:764-773`): closes every open tab — file and diff alike
   * — at or under `path`, after a rename or a trash the tree already performed on disk. A diff tab's
   * url carries a repo-relative path (`DiffTabRef.path`), so it is resolved against the current
   * workspace root before the comparison; a tab that can't be resolved (no workspace) is left alone.
   */
  closeTabsUnder(path: string): void {
    const store = this.store
    const toClose = this.tabs.tabs.map((tab) => tab.url).filter((url) => {
      const absolute = this.absolutePathFor(url)
      return absolute !== null && isWithin(absolute, path)
    })
    if (toClose.length === 0) return
    for (const url of toClose) {
      this.tabs = closeTab(this.tabs, url)
      store?.forget(url)
    }
    this.refreshStat()
  }

  /**
   * A file tab's url is already absolute; a diff tab's (`DiffTabRef.path`) is repo-relative and is
   * joined onto the *workspace* root, not the repository root. Exact whenever the two are the same,
   * which is the ordinary case. Known gap: in a workspace nested inside a larger repository this
   * resolves wrong, so a diff tab there can survive a rename or trash of its file as a stale tab.
   * No data loss follows — just a tab pointing at a path the file no longer has.
   */
  private absolutePathFor(url: string): string | null {
    const ref = parseDiffTab(url)
    if (ref === null) return url
    const root = this.workspace?.path
    return root === undefined ? null : `/${[...standardize(root), ...standardize(ref.path)].join('/')}`
  }

  /** The unsaved buffers in the stores of `ids`, or in every store when `null`. */
  dirtyDocuments(ids: readonly string[] | null): DirtyDocument[] {
    const documents: DirtyDocument[] = []
    for (const [workspaceID, store] of this.stores) {
      if (ids !== null && !ids.includes(workspaceID)) continue
      for (const path of store.dirtyPaths()) documents.push({ path, name: displayName(path), workspaceID })
    }
    return documents
  }

  /** Each through its own store's save, a conflict through the same alert ⌘S raises. */
  saveDocuments(documents: readonly DirtyDocument[]): Promise<SaveDocumentsResult> {
    return saveAll(
      documents,
      async (document, force) => {
        const store = this.stores.get(document.workspaceID)
        const outcome: SaveOutcome = store === undefined ? { outcome: 'noop' } : await store.save(document.path, { force })
        if (outcome.outcome === 'conflict') return { outcome: 'conflict' }
        if (outcome.outcome === 'failed') return { outcome: 'failed', reason: outcome.message }
        if (outcome.outcome === 'denied') return { outcome: 'failed', reason: DENIED_REASON }
        return { outcome: 'written' }
      },
      (document) =>
        this.askConflict(
          document.path,
          document.workspaceID === this.workspace?.id ? undefined : this.workspaceNames.get(document.workspaceID),
        ),
    )
  }

  private askConflict(path: string, workspaceName: string | undefined): Promise<ConflictChoice> {
    const covered = this.alert
    return new Promise((resolve) => {
      const answer = (choice: ConflictChoice): void => {
        this.answerConflict = null
        this.alert = covered
        this.render()
        resolve(choice)
      }
      this.answerConflict = answer
      this.alert = saveConflictAlert(path, {
        overwrite: () => answer('overwrite'),
        keepDiskVersion: () => answer('keepDisk'),
        cancel: () => answer('cancel'),
      }, workspaceName)
      this.render()
    })
  }

  /**
   * A workspace that left the list: its buffers, its name and its browser guests go with it. Main
   * drives it after the write, so nothing unsaved is dropped for a removal that never landed.
   * On-screen, the view first switches to nothing.
   */
  evict(workspaceID: string): void {
    if (workspaceID === this.workspace?.id) this.show(null)
    this.stores.get(workspaceID)?.dispose()
    this.stores.delete(workspaceID)
    this.workspaceNames.delete(workspaceID)
    this.specials.delete(workspaceID)
    const session = this.browserSessions.get(workspaceID)
    session?.browser.dispose()
    session?.pullRequest.dispose()
    this.browserSessions.delete(workspaceID)
  }

  dispose(): void {
    this.answerConflict?.('cancel')
    this.disposed = true
    if (this.diffReloadTimer !== null) clearTimeout(this.diffReloadTimer)
    for (const dispose of this.disposers) dispose()
    this.disposers.length = 0
    this.storeUnsubscribe?.()
    for (const store of this.stores.values()) store.dispose()
    this.stores.clear()
    for (const session of this.browserSessions.values()) {
      session.browser.dispose()
      session.pullRequest.dispose()
    }
    this.browserSessions.clear()
    this.clearPane()
    this.revokePreview()
    this.tabBar.dispose()
    this.editor?.dispose()
    this.diffEditor?.dispose()
    this.el.remove()
  }

  /** What the viewer shows now: one of the special views, or `null` for the files. */
  get specialTab(): SpecialTab | null {
    return this.special
  }

  /**
   * The current workspace's remembered view, gated on the Pull Request one having a PR to show. The
   * gate is what lets the remembered value outlive a moment with no PR: a worktree just created from
   * one has no detected URL yet, and a detection that blips must not forget which view the reader
   * was on. Off the gate it reads as the files, and the view appears when the URL does.
   */
  private get special(): SpecialTab | null {
    const id = this.workspace?.id
    if (id === undefined) return null
    const tab = this.specials.get(id) ?? null
    return tab === 'pullRequest' && this.pullRequestURL === null ? null : tab
  }

  private setSpecial(tab: SpecialTab | null): void {
    const id = this.workspace?.id
    if (id === undefined) return
    this.awaitsPullRequest.delete(id)
    if (tab === null) this.specials.delete(id)
    else this.specials.set(id, tab)
  }

  /** The browser views of `workspaceID`, made on first ask. Their guests wait for a first show. */
  browserSession(workspaceID: string): BrowserSession {
    const existing = this.browserSessions.get(workspaceID)
    if (existing !== undefined) return existing
    const createGuest = this.options.createGuest ?? ((events: GuestEvents, routesLinksOut: boolean) => new WebviewGuest(events, routesLinksOut))
    const session = {
      browser: new BrowserPaneView(new BrowserController((events) => createGuest(events, false))),
      // A pull request page is not a responsive-design target, so it gets no user agent or viewport pickers.
      pullRequest: new BrowserPaneView(new BrowserController((events) => createGuest(events, true)), false),
    }
    this.browserHostEl.append(session.browser.el, session.pullRequest.el)
    this.browserSessions.set(workspaceID, session)
    return session
  }

  showSpecial(tab: SpecialTab): void {
    if (this.workspace === null || this.alert !== null) return
    // The chip for a PR that isn't there is never rendered, so this only refuses a programmatic call.
    if (tab === 'pullRequest' && this.pullRequestURL === null) return
    this.setSpecial(tab)
    this.render()
  }

  /**
   * A worktree created from a pull request opens on that PR (#103). It is set before the detection
   * that finds the URL, which is why this does not go through `showSpecial`: until the URL lands the
   * gate in `special` keeps the files showing, and the PR view appears with the URL.
   */
  showPullRequestWhenDetected(workspaceID: string): void {
    this.specials.set(workspaceID, 'pullRequest')
    this.render()
  }

  private toggleMarkdownPreview(): void {
    const active = this.tabs.active
    const doc = active === null ? undefined : this.store?.get(active)
    if (doc === undefined) return
    doc.showsMarkdownPreview = !doc.showsMarkdownPreview
    this.render()
  }

  private onPullRequests(map: PullRequestMap): void {
    const workspace = this.workspace
    if (workspace === null) return
    const next = map[workspace.id]?.url ?? null
    const previous = this.pullRequestURL
    // The PR view hides the editor and takes ⌘S, so a PR that arrives over unsaved edits stays a chip.
    if (next !== null && this.awaitsPullRequest.delete(workspace.id) && !this.store?.dirtyPaths().length) {
      this.specials.set(workspace.id, 'pullRequest')
    }
    this.pullRequestURL = next
    syncPullRequestBrowser(this.browserSession(workspace.id).pullRequest.controller, previous, next)
    this.render()
  }

  private activeSpecialPane(): BrowserPaneView | null {
    const id = this.workspace?.id
    if (this.special === null || id === undefined) return null
    const session = this.browserSession(id)
    return this.special === 'browser' ? session.browser : session.pullRequest
  }

  private readonly onFocusAddressBar = (event: KeyboardEvent): void => {
    if (event.key.toLowerCase() !== 'l' || !event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
    const pane = this.activeSpecialPane()
    if (pane === null) return
    event.preventDefault()
    pane.focusAddressBar()
  }

  private activateTab(url: string): void {
    this.setSpecial(null)
    this.tabs = activate(this.tabs, url)
    this.refreshStat()
  }

  private requestCloseTab(url: string): void {
    if (this.alert !== null) return
    this.applyCloseResult(requestClose(this.closeState, url, this.store?.isDirty(url) === true))
  }

  private requestCloseTabs(urls: readonly string[]): void {
    if (this.alert !== null) return
    const store = this.store
    this.applyCloseResult(requestCloseMany(this.closeState, urls, (url) => store?.isDirty(url) === true))
  }

  /**
   * ⌘W. It closes the active tab, and closes the window instead when there is nothing to close or
   * when a terminal holds focus. Both halves matter: without the terminal gate, a ⌘W typed in the
   * claude pane closes a file tab in a column the reader is not even looking at; and the gate has
   * to admit *neutral* focus, or the press right after a close takes the window with a tab still
   * open.
   */
  private closeActiveTabOrWindow(): void {
    // An alert is modal — its backdrop covers the column — and a menu accelerator is the one way
    // past it, so the same rule is applied here rather than left to the pointer.
    if (this.alert !== null) return
    // A special view has nothing to close, so ⌘W falls through to the window as it does with no tabs.
    const active = this.special === null ? this.tabs.active : null
    if (active === null || this.isTerminalFocused()) {
      this.closeWindow()
      return
    }
    this.requestCloseTab(active)
  }

  private applyCloseResult(result: CloseResult): void {
    this.closeState = result.state
    const store = this.store
    for (const url of result.toClose) {
      this.tabs = closeTab(this.tabs, url)
      store?.forget(url)
    }
    this.alert = this.alertForPending()
    if (result.toClose.length > 0) this.refreshStat()
    else this.render()
  }

  /** ⌘S. A clean document is refused by the store, so a file nobody edited cannot raise a conflict. */
  private async saveActive(): Promise<void> {
    const path = this.tabs.active
    const store = this.store
    if (path === null || store === null || this.alert !== null || this.special !== null) return
    this.handleSaveOutcome(path, await store.save(path))
  }

  private handleSaveOutcome(path: string, outcome: SaveOutcome): void {
    if (this.disposed) return
    if (outcome.outcome === 'conflict') this.showConflictAlert(path)
    else if (outcome.outcome === 'failed') this.showFailureAlert(path, outcome.message)
    else if (outcome.outcome === 'denied') this.showFailureAlert(path, DENIED_REASON)
    else this.render()
  }

  /** ⌘S ran into a file that changed on disk. The alert dismisses itself and the store does the rest. */
  private showConflictAlert(path: string): void {
    const store = this.store
    this.alert = saveConflictAlert(path, {
      overwrite: () => {
        this.dismissAlert()
        void store?.save(path, { force: true }).then((outcome) => this.handleSaveOutcome(path, outcome))
      },
      keepDiskVersion: () => {
        this.dismissAlert()
        void store?.discardChanges(path)
      },
      cancel: () => this.dismissAlert(),
    })
    this.render()
  }

  private showFailureAlert(path: string, reason: string): void {
    this.alert = saveFailureAlert(path, reason, () => this.dismissAlert())
    this.render()
  }

  /**
   * The close machine's own alerts, derived from its pending state rather than raised beside it:
   * one field decides whether an alert is up, so a bulk close cannot leave a stale one behind.
   * Every button hands its answer straight back to the machine, which decides what closes next.
   */
  private alertForPending(): AlertSpec | null {
    const pending = this.closeState.pending
    if (pending === null) return null
    const url = pending.url
    const store = this.store
    const isDirty = (candidate: string): boolean => store?.isDirty(candidate) === true

    if (pending.kind === 'saveConflict') {
      return saveConflictAlert(url, {
        overwrite: () => {
          void store?.save(url, { force: true }).then((outcome) => {
            const failed = outcome.outcome === 'failed' || outcome.outcome === 'denied'
            this.finishClose(overwriteAndClose(this.closeState, url, failed ? 'failed' : 'written', isDirty), url, outcome)
          })
        },
        // Disk is untouched; the buffer's edits go with the tab it is closing.
        keepDiskVersion: () => this.applyCloseResult(discardChangesAndClose(this.closeState, url, isDirty)),
        cancel: () => this.applyCloseResult(cancelSaveConflict(this.closeState)),
      })
    }

    return closeConfirmAlert(url, {
      save: () => {
        void store?.save(url).then((outcome) => {
          this.finishClose(saveAndClose(this.closeState, url, closeOutcome(outcome), isDirty), url, outcome)
        })
      },
      dontSave: () => this.applyCloseResult(dontSaveAndClose(this.closeState, url, isDirty)),
      cancel: () => this.applyCloseResult(cancelClose(this.closeState)),
    })
  }

  /** Applies a close result and, when it abandoned the bulk over a failed write, says why. */
  private finishClose(result: CloseResult, url: string, outcome: SaveOutcome): void {
    this.applyCloseResult(result)
    if (result.reportFailure === null) return
    this.showFailureAlert(url, outcome.outcome === 'failed' ? outcome.message : DENIED_REASON)
  }

  private dismissAlert(): void {
    this.alert = null
    this.render()
  }

  private readonly onKeyDown = (event: Event): void => {
    if (!(event instanceof KeyboardEvent) || event.key !== 'Escape' || this.alert === null) return
    const cancel = this.alert.buttons.find((button) => button.kind === 'cancel')
    if (cancel === undefined) return
    event.preventDefault()
    cancel.run()
  }

  /** `refreshStat` for a `files:changed` batch: immediate for a plain file (one cheap `pathKind`
   * stat), trailing-debounced for an open diff (up to a `git status` and a `git diff` per call). */
  private scheduleStatRefresh(): void {
    const path = this.tabs.active
    if (path === null || !isDiffTab(path)) {
      this.refreshStat()
      return
    }
    if (this.diffReloadTimer !== null) clearTimeout(this.diffReloadTimer)
    this.diffReloadTimer = setTimeout(() => {
      this.diffReloadTimer = null
      this.refreshStat()
    }, DIFF_RELOAD_DEBOUNCE_MS)
  }

  /**
   * Re-runs the selection's stat and renders. Called on every selection change and on every change
   * batch — never memoised per tab.
   */
  private refreshStat(): void {
    const path = this.tabs.active
    const workspaceID = this.workspace?.id ?? null
    // A stale answer for a path that is no longer shown must not survive into the next route.
    if (this.activeStat !== null && this.activeStat.path !== path) this.activeStat = null
    const generation = ++this.statGeneration
    if (path !== null && isDiffTab(path)) {
      this.syncDiff(path, workspaceID)
      this.render()
      return
    }
    this.resetDiff()
    if (path !== null && workspaceID !== null) {
      void window.steward.files
        .pathKind(workspaceID, path)
        .catch((): PathKind => 'missing')
        .then((kind) => {
          if (this.disposed || generation !== this.statGeneration) return
          this.activeStat = { path, kind }
          this.render()
        })
    }
    this.render()
  }

  /**
   * Drops the diff on screen and the source it belongs to, so the next diff tab — a re-entered one
   * included — starts from the loading state rather than from a diff that may be minutes old, and
   * its texts are not held for a column showing a file.
   */
  private resetDiff(): void {
    this.diffSource = null
    this.diffResult = null
  }

  /**
   * Starts the read for the active diff tab. A **change of source** — a different file, or the other
   * side of the index — resets to the loading state. The **same** source again does not:
   * `files:changed` fires constantly because git rewrites `.git/` on every operation, and blanking
   * the pane on each one would flash it. A commit diff that already has a result (an error is retried) is not read
   * again, since a commit cannot change.
   */
  private syncDiff(url: string, workspaceID: string | null): void {
    const generation = ++this.diffGeneration
    if (workspaceID === null) {
      this.diffSource = null
      this.diffResult = null
      return
    }
    const source = `${workspaceID} ${url}`
    if (source !== this.diffSource) {
      this.diffSource = source
      this.diffResult = null
    } else if (this.diffResult !== null && this.diffResult.kind !== 'error' && parseDiffTab(url)?.side === 'commit') {
      return
    }
    void this.loadDiff(url, workspaceID, generation)
  }

  /**
   * The tab carries a path and a side, never a `GitFileStatus`, so the *current*
   * entry is looked up on every load. A remembered one would go stale the moment the reader stages
   * or unstages, and a stale `originalPath` reads the wrong blob.
   */
  private async loadDiff(url: string, workspaceID: string, generation: number): Promise<void> {
    const ref = parseDiffTab(url)
    if (ref === null) return
    if (ref.side === 'commit') {
      const result = await window.steward.git
        .commitDiff(workspaceID, ref.commit, ref.path)
        .catch((): GitDiffResult => ({ kind: 'error', message: 'Could not read diff: the request failed.' }))
      if (this.disposed || generation !== this.diffGeneration) return
      this.setDiffResult(result)
      return
    }
    const status = await window.steward.git.status(workspaceID).catch(() => null)
    if (this.disposed || generation !== this.diffGeneration) return
    // A failed read is not a clean tree: both report empty groups, and only checking this first
    // tells them apart.
    if (status === null || status.statusUnreadable) {
      this.setDiffResult({ kind: 'error', message: 'Could not read diff: git status failed.' })
      return
    }
    const entries = ref.side === 'staged' ? status.staged : status.unstaged
    const entry = entries.find((candidate) => candidate.path === ref.path)
    // Staged, unstaged or discarded since the tab was opened: there is no diff on this side any
    // more, and the last one read would be a lie.
    if (entry === undefined) {
      this.setDiffResult({ kind: 'empty' })
      return
    }
    const result = await window.steward.git
      .diff(workspaceID, entry, ref.side)
      .catch((): GitDiffResult => ({ kind: 'error', message: 'Could not read diff: the request failed.' }))
    if (this.disposed || generation !== this.diffGeneration) return
    this.setDiffResult(result)
  }

  private setDiffResult(result: GitDiffResult): void {
    this.diffResult = result
    this.render()
  }

  private reveal(url: string): void {
    const workspaceID = this.workspace?.id ?? null
    if (workspaceID !== null) window.steward.files.reveal(workspaceID, url)
  }

  private render(): void {
    if (this.disposed) return
    const store = this.store
    this.tabBar.render(this.special === null ? this.tabs : { ...this.tabs, active: null }, (url) => store?.isDirty(url) === true)
    this.renderSpecial()
    this.options.onTabsChanged?.(tabsSnapshot(this.tabs))

    const active = this.tabs.active
    const activeDocument = active === null ? undefined : store?.get(active)
    const stat = this.activeStat !== null && this.activeStat.path === active ? this.activeStat.kind : null
    const next = route(active, stat, activeDocument?.state ?? null, this.diffResult)

    // The editor branch is keyed on the editor's existence rather than on the route, because the
    // route cannot see that the word-wrap setting has not arrived yet and the pane must be rebuilt
    // when it does. Every other branch is keyed on its own contents, so a re-render while a file
    // is still loading keeps the same pane — and with it the spinner's delay, which restarting
    // would postpone for ever.
    // The preview is in the key with the tab it belongs to, so a toggle or a switch between two previewed files
    // rebuilds the split; the text is not, or every keystroke would rebuild the frame.
    const previewing = activeDocument?.showsMarkdownPreview === true
    const key =
      next.kind === 'editor'
        ? `editor:${this.editor === null ? 'pending' : 'ready'}${previewing ? `:preview:${this.workspace?.id}:${active}` : ''}`
        : next.kind === 'diff'
          ? this.diffPaneKey(next)
          : JSON.stringify(next)
    if (key !== this.paneKey) {
      this.paneKey = key
      this.clearPane()
      this.pane = this.buildPane(next)
      this.bodyEl.append(this.pane.el)
    }
    this.pane?.sync?.()
    // Pointed at the document on the editor branch and at nothing off it. Letting go matters:
    // a tab closed while an image is showing disposes its Monaco model, and an editor still
    // holding that model is holding a disposed one.
    this.editor?.show(next.kind === 'editor' ? activeDocument ?? null : null)
    this.diffEditor?.show(next.kind === 'diff' ? this.diffDisplay(next) : null)
    this.renderAlert()
  }

  private renderSpecial(): void {
    const workspaceID = this.workspace?.id ?? null
    this.pullRequestChip.classList.toggle('special-tab--active', this.special === 'pullRequest')
    this.browserChip.classList.toggle('special-tab--active', this.special === 'browser')
    const active = this.tabs.active
    // 'tooLarge' and 'nonText' (binary, or a NUL byte) can never build a preview; 'loading' stays
    // shown so the chip does not flicker while the file opens.
    const documentStateKind = active === null ? null : (this.store?.get(active)?.state.kind ?? null)
    const showsToggle =
      workspaceID !== null &&
      this.special === null &&
      active !== null &&
      !isDiffTab(active) &&
      isMarkdown(active) &&
      documentStateKind !== 'tooLarge' &&
      documentStateKind !== 'nonText'
    const previewOn = showsToggle && this.store?.get(active)?.showsMarkdownPreview === true
    this.previewToggle.classList.toggle('special-tab--active', previewOn)
    this.previewToggle.setAttribute('aria-pressed', String(previewOn))
    this.previewToggle.title = previewOn ? 'Hide the rendered markdown preview' : 'Show the rendered markdown preview'
    this.previewToggleIcon.className = `codicon codicon-${previewOn ? 'eye' : 'eye-closed'}`
    const chips = [
      ...(showsToggle ? [this.previewToggle] : []),
      ...(workspaceID === null ? [] : this.pullRequestURL === null ? [this.browserChip] : [this.pullRequestChip, this.browserChip]),
    ]
    if (chips.length !== this.specialChipsEl.children.length || chips.some((chip, i) => this.specialChipsEl.children[i] !== chip)) {
      this.specialChipsEl.replaceChildren(...chips)
    }
    const specialPane = this.activeSpecialPane()
    this.bodyEl.hidden = specialPane !== null
    this.browserHostEl.hidden = specialPane === null
    for (const session of this.browserSessions.values()) {
      session.browser.setShown(session.browser === specialPane)
      session.pullRequest.setShown(session.pullRequest === specialPane)
    }
  }

  private buildPane(next: Route): Pane {
    switch (next.kind) {
      case 'empty':
        return staticPane(messagePane('No File Selected', 'Pick a file from the browser to open it here.'))
      case 'folder':
        return staticPane(
          messagePane('Folder Selected', `${displayName(next.path)} is a folder — pick a file to preview.`),
        )
      case 'loading':
        return this.loadingPane()
      case 'editor': {
        const editor = this.editor
        if (editor === null) return staticPane(h('div', { class: 'viewer-pane' }))
        const active = this.tabs.active
        const workspace = this.workspace
        // Only a markdown tab's toggle is ever offered, so only a markdown document can have this on.
        if (active !== null && workspace !== null && this.store?.get(active)?.showsMarkdownPreview === true) {
          return this.markdownPane(editor, active, workspace)
        }
        // Detached, never disposed: this instance outlives every routing change.
        return { el: editor.el, dispose: () => editor.el.remove() }
      }
      case 'tooLarge':
        return staticPane(this.tooLargePane(next.path, next.byteCount))
      case 'image':
        return this.binaryPane(next.path, 'image', next.mediaType)
      case 'pdf':
        return this.binaryPane(next.path, 'pdf', 'application/pdf')
      case 'external':
        return staticPane(this.externalPane(next.path))
      case 'diff':
        return this.diffPane(next)
    }
  }

  /**
   * The editor and the rendered document side by side. The editor is re-parented into the split and detached again
   * on the way out, never disposed. The document place comes from the tab, never from the markdown.
   */
  private markdownPane(editor: ViewerEditor, path: string, workspace: Workspace): Pane {
    const store = this.store
    const preview = new MarkdownPreviewView({
      workspaceID: workspace.id,
      workspaceRoot: workspace.path,
      documentPath: path,
      openFile: (target) => this.open(target),
      openExternal: (url) => window.steward.external.openPreviewLink(url),
    })
    const split = new SplitterView(
      editor.el,
      preview.el,
      this.previewRatio,
      (ratio) => {
        this.previewRatio = ratio
        void window.steward.uiState.setMarkdownPreviewRatio(ratio).catch(() => undefined)
      },
      { axis: 'columns', minStart: MARKDOWN_PREVIEW_MIN_PX, minEnd: MARKDOWN_PREVIEW_MIN_PX, resetRatio: EVEN_SPLIT },
    )
    let sent: string | null = null
    let timer: ReturnType<typeof setTimeout> | null = null
    return {
      el: split.el,
      // ponytail: markdown-it renders on the renderer's main thread, a few ms for a typical README; a very long
      // document can hitch typing once per debounce. Move the render to a Worker if that is ever measured.
      sync: () => {
        const markdown = store?.get(path)?.text ?? ''
        if (markdown === sent) return
        const first = sent === null
        sent = markdown
        if (timer !== null) clearTimeout(timer)
        timer = null
        if (first) {
          preview.update(markdown)
          return
        }
        timer = setTimeout(() => {
          timer = null
          preview.update(markdown)
        }, MARKDOWN_PREVIEW_DEBOUNCE_MS)
      },
      setRatio: (ratio) => split.setRatio(ratio),
      dispose: () => {
        if (timer !== null) clearTimeout(timer)
        editor.el.remove()
        preview.dispose()
        split.dispose()
      },
    }
  }

  /**
   * Never the diff texts themselves: they can be megabytes and this is computed on every render,
   * which is why the diff branch is keyed by hand rather than stringified like the rest.
   */
  private diffPaneKey(next: Extract<Route, { kind: 'diff' }>): string {
    const result = next.result
    if (result === null) return `diff:${next.url}:loading`
    if (result.kind === 'error') return `diff:${next.url}:error:${result.message}`
    if (result.kind === 'diff') return `diff:${next.url}:diff:${this.diffEditor === null ? 'pending' : 'ready'}`
    return `diff:${next.url}:${result.kind}`
  }

  /** The two texts the diff editor is handed, or `null` for every state that shows a message instead. */
  private diffDisplay(next: Extract<Route, { kind: 'diff' }>): DiffDisplay | null {
    const result = next.result
    const ref = parseDiffTab(next.url)
    const workspaceID = this.workspace?.id ?? null
    if (result === null || result.kind !== 'diff' || ref === null || workspaceID === null) return null
    return {
      workspaceID,
      path: ref.path,
      source: diffSourceKey(ref),
      original: result.original,
      modified: result.modified,
    }
  }

  private diffPane(next: Extract<Route, { kind: 'diff' }>): Pane {
    const ref = parseDiffTab(next.url)
    const name = ref === null ? next.url : displayName(ref.path)
    const side = ref?.side ?? 'unstaged'
    const noChanges = side === 'commit' ? `${name} has no changes in this commit.` : `${name} has no ${side} changes.`
    const result = next.result
    if (result === null) return this.loadingPane()
    switch (result.kind) {
      case 'diff': {
        const editor = this.diffEditor
        if (editor === null) return staticPane(h('div', { class: 'viewer-pane' }))
        // Detached, never disposed — the same arrangement the editor branch above uses.
        return { el: editor.el, dispose: () => editor.el.remove() }
      }
      // `DiffPane.swift:119-124`, verbatim.
      case 'empty':
        return staticPane(messagePane('No Changes', noChanges))
      case 'binary':
        return staticPane(messagePane('Binary File', `${name} is binary, so there is no text diff to show.`))
      case 'tooLarge':
        return staticPane(
          messagePane(
            'Diff Too Large',
            `${name} is over the ${formatBytes(MAX_EDITABLE_BYTES)} editor limit, so its diff isn’t shown here.`,
          ),
        )
      // git's own message, not a generic one, so the failure is diagnosable (`DiffPane.swift:125-132`).
      case 'error':
        return staticPane(messagePane('Diff Unavailable', result.message))
    }
  }

  /** Nothing at all for 400 ms, then a spinner — a flash of one on a fast read reads as a stutter. */
  private loadingPane(): Pane {
    const el = h('div', { class: 'viewer-pane viewer-loading' })
    const timer = setTimeout(() => {
      el.append(h('div', { class: 'viewer-spinner', role: 'progressbar', 'aria-label': 'Loading' }))
    }, SPINNER_DELAY_MS)
    return {
      el,
      dispose: () => {
        clearTimeout(timer)
        el.remove()
      },
    }
  }

  /** The file is never decoded and no preview is offered instead — QuickLook would itself be heavy. */
  private tooLargePane(path: string, byteCount: number): HTMLElement {
    const el = messagePane(
      'File Too Large',
      `${displayName(path)} is ${formatBytes(byteCount)}, over the ${formatBytes(MAX_EDITABLE_BYTES)} editor limit, so it isn’t opened here to avoid running out of memory.`,
    )
    el.append(this.revealButton(path))
    return el
  }

  private externalPane(path: string): HTMLElement {
    const el = messagePane(
      'Open Externally',
      `${displayName(path)} isn’t text, an image, or a PDF, so it isn’t shown here.`,
    )
    el.append(this.revealButton(path))
    return el
  }

  private revealButton(path: string): HTMLElement {
    return h(
      'button',
      { class: 'viewer-action', type: 'button', onClick: () => this.reveal(path) },
      'Reveal in Finder',
    )
  }

  /**
   * Bytes over the bridge, drawn from a blob URL this view creates and revokes. Neither `<img>` nor
   * `<embed>` may take a `file://` URL: the renderer's own origin is `file://` too, and in Chromium
   * every `file://` URL reports that same origin string — so an origin check could not tell a
   * workspace file from the app even if one were wanted here. The blob is what the page's CSP
   * admits, and the containment check on the far side of `files.bytes` is what bounds it.
   */
  private binaryPane(path: string, kind: 'image' | 'pdf', mediaType: string): Pane {
    // Reassigned when the read fails: the preview element *becomes* the notice rather than wrapping
    // one, because `.viewer-preview` is a centring frame for an image, not a message layout. `el` is
    // a getter and `dispose` closes over the variable, so both always name whichever element is
    // actually mounted rather than the one this started with.
    let mounted: HTMLElement = h('div', { class: 'viewer-pane viewer-preview' })
    const workspaceID = this.workspace?.id ?? null
    const generation = ++this.previewGeneration
    if (workspaceID !== null) {
      void window.steward.files
        .bytes(workspaceID, path)
        .catch((): Uint8Array<ArrayBuffer> | null => null)
        .then((bytes) => {
          // A superseded pane's bytes must not land in the pane that replaced it, and must not
          // leave a blob URL behind that nothing will revoke.
          if (this.disposed || generation !== this.previewGeneration) return
          if (bytes === null) {
            const notice = messagePane('Can’t Read This File', `${displayName(path)} could not be read.`)
            notice.append(this.revealButton(path))
            mounted.replaceWith(notice)
            mounted = notice
            return
          }
          const url = URL.createObjectURL(new Blob([bytes], { type: mediaType }))
          this.previewURL = url
          mounted.append(
            kind === 'image'
              ? h('img', { class: 'viewer-image', src: url, alt: displayName(path) })
              : h('embed', { class: 'viewer-pdf', src: url, type: 'application/pdf' }),
          )
        })
    }
    return {
      get el() {
        return mounted
      },
      dispose: () => {
        // Bumped here as well as on the way in, so a load still in flight when this pane goes is
        // superseded by its own disposal: otherwise it would resolve into a detached element and
        // mint a blob URL with no pane left to revoke it, holding the whole file for the window's life.
        this.previewGeneration += 1
        this.revokePreview()
        mounted.remove()
      },
    }
  }

  private revokePreview(): void {
    if (this.previewURL === null) return
    URL.revokeObjectURL(this.previewURL)
    this.previewURL = null
  }

  private clearPane(): void {
    this.pane?.dispose()
    this.pane = null
  }

  private renderAlert(): void {
    // Identity, not contents: `alertForPending` builds a fresh spec on every transition, so a bulk
    // close rebuilds the alert's DOM once per prompt. Harmless while nothing inside holds focus.
    if (this.alert === this.renderedAlert) return
    this.renderedAlert = this.alert
    this.alertEl?.remove()
    this.alertEl = null
    const spec = this.alert
    if (spec === null) return
    this.alertEl = alertElement(spec)
    this.el.append(this.alertEl)
  }
}

/** A document saved or closed between the prompt and the answer reports `noop`, which closes as cleanly as a write. */
function closeOutcome(outcome: SaveOutcome): 'written' | 'conflict' | 'failed' {
  if (outcome.outcome === 'conflict') return 'conflict'
  if (outcome.outcome === 'failed' || outcome.outcome === 'denied') return 'failed'
  return 'written'
}

function specialChip(kind: SpecialTab, icon: string, label: string, tooltip: string): HTMLElement {
  return h(
    'div',
    { class: 'special-tab', role: 'tab', title: tooltip, 'data-special': kind },
    h('i', { class: `codicon codicon-${icon}` }),
    h('span', { class: 'special-tab__title' }, label),
  )
}
