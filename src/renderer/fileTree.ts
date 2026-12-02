import { copyToClipboard } from './clipboard.ts'
import { h, type View } from './dom.ts'
import { ancestorsToReveal, compareEntries } from '../shared/fileTree.ts'
import { copyText, displayName, isWithin, parentOf } from '../shared/filePath.ts'
import { nameValidationError } from '../shared/fileOperations.ts'
import type { Workspace } from '../shared/workspace.ts'
import type { ListResult, WatchSignal } from '../shared/fileSystem.ts'
import { FILE_DRAG_TYPE, fileRow, type FileRowOptions, type FlatEntry } from './fileTreeRows.ts'
import { openContextMenu, type MenuEntry } from './fileTreeMenu.ts'
import { openNamePrompt } from './namePrompt.ts'
import { disposeRows, reconcileRows, type RowEntry } from './rowReconcile.ts'
import { alertElement, type AlertSpec } from './viewerAlerts.ts'

export interface FileTreeCallbacks {
  /** Single click on a file: select it and open (or reuse) its preview tab. Never called for a directory. */
  readonly onOpen: (path: string) => void
  /** Double click on a file: promote it to a pinned tab. Never called for a directory. */
  readonly onOpenPinned: (path: string) => void
  /** Defaults to the system clipboard; overridable so tests don't need a real one. */
  readonly copyToClipboard?: (text: string) => void
  /**
   * Whether any open tab at or under `path` has unsaved edits — the rename gate
   * (`hasUnsavedEdits(under:)`). Optional, defaulting to "never dirty", so a caller that doesn't wire
   * it up gets an always-allowed rename rather than one that can never proceed.
   */
  readonly hasUnsavedEditsUnder?: (path: string) => boolean
  /**
   * Closes every open tab at or under `path` — both file and diff tabs — after a rename or a trash
   * (`closeTabs(under:)`). A renamed file is deliberately not reopened at its new
   * path.
   */
  readonly closeTabsUnder?: (path: string) => void
}

type CreateKind = 'file' | 'folder'

interface Message {
  readonly title: string
  readonly detail?: string
}

/**
 * The workspace's file tree: a flat list of 22px rows, one per depth-indented entry, rebuilt from
 * `cache` on every render rather than patched — matching `FileBrowserView.onChange(of: changeToken)`,
 * which throws its whole tree away on any create/delete/rename rather than trying to patch nodes
 * (`FileBrowserView.swift:205-211`).
 */
export class FileTreeView implements View {
  readonly el: HTMLElement
  private readonly listEl: HTMLElement
  private messageEl: HTMLElement | null = null
  private workspaceID: string | null = null
  private root: string | null = null
  /** One directory's listing, keyed by the exact path `list()` was called with — never reconstructed. */
  private readonly cache = new Map<string, ListResult>()
  private readonly pending = new Set<string>()
  /**
   * Bumped on every cache-clearing event (a workspace switch, a tree-change signal). A `load()`
   * started before the bump is still allowed to finish, but its result is discarded rather than
   * written into a cache a newer load already owns — otherwise a slow, now-stale listing that lands
   * after a fresh one silently overwrites it, and the tree shows pre-change contents until the next
   * signal happens to arrive.
   */
  private generation = 0
  /**
   * One expansion set per workspace, retained for the life of this view, never persisted and
   * never pruned. Keyed by the exact path a listing produced, never a reconstructed one, so a
   * trailing slash can't silently toggle a folder nothing is watching.
   */
  private readonly expandedByWorkspace = new Map<string, Set<string>>()
  private rows = new Map<string, RowEntry>()
  /** The rows on screen, in order — what the arrow keys walk. */
  private visible: FlatEntry[] = []
  private selected: string | null = null
  /** Set by `reveal` until that row is drawn, which can take one listing per collapsed ancestor. */
  private scrollTo: string | null = null
  private closeMenu: (() => void) | null = null
  private closePrompt: (() => void) | null = null
  private alert: AlertSpec | null = null
  private renderedAlert: AlertSpec | null = null
  private alertEl: HTMLElement | null = null
  private readonly copyToClipboard: (text: string) => void
  private readonly hasUnsavedEditsUnder: (path: string) => boolean
  private readonly closeTabsUnder: (path: string) => void
  private readonly disposers: Array<() => void> = []
  private disposed = false

  constructor(private readonly callbacks: FileTreeCallbacks) {
    this.copyToClipboard = callbacks.copyToClipboard ?? copyToClipboard
    this.hasUnsavedEditsUnder = callbacks.hasUnsavedEditsUnder ?? (() => false)
    const closeTabsUnder = callbacks.closeTabsUnder ?? (() => {})
    // Every rename, move and trash comes through here, and each takes the selected row's path away.
    this.closeTabsUnder = (path) => {
      if (this.selected !== null && isWithin(this.selected, path)) this.selected = null
      closeTabsUnder(path)
    }
    this.listEl = h('div', { class: 'file-tree-list', role: 'tree', onKeydown: this.onTreeKeyDown, onFocusin: this.applyTabStop })
    this.el = h('div', { class: 'file-tree', role: 'region', 'aria-label': 'Files' }, this.listEl)
    this.el.addEventListener('contextmenu', this.onBackgroundContextMenu)
    // The root drop zone: a row's own dragover/drop stop propagation before reaching here
    // (`FileBrowserView.swift:424-426`), so this fires for a drop anywhere in the tree that a row
    // didn't already claim — the one way to move an entry back up to the workspace root when no row
    // is under the cursor (`FileBrowserView.swift:427`). On `this.el`, not `this.listEl`: the list is
    // exactly as tall as its rows, so the empty area below the last row belongs to `this.el`.
    this.el.addEventListener('dragover', this.onListDragover)
    this.el.addEventListener('dragleave', this.onListDragleave)
    this.el.addEventListener('drop', this.onListDrop)
    this.disposers.push(() => {
      this.el.removeEventListener('dragover', this.onListDragover)
      this.el.removeEventListener('dragleave', this.onListDragleave)
      this.el.removeEventListener('drop', this.onListDrop)
    })
    this.disposers.push(window.steward.files.onChanged(this.onFilesChanged))
    document.addEventListener('keydown', this.onKeyDown)
    this.disposers.push(() => document.removeEventListener('keydown', this.onKeyDown))
  }

  private readonly onListDragover = (event: Event): void => {
    const transfer = (event as DragEvent).dataTransfer
    if (!transfer?.types.includes(FILE_DRAG_TYPE)) return
    event.preventDefault()
    transfer.dropEffect = 'move'
    this.el.classList.add('file-tree--drop-target')
  }

  // Rows stop propagation on their own dragover and drop, but not on dragleave, so a bare listener
  // here sees one every time the pointer crosses from a row back onto the list background — this
  // stays lit as long as `relatedTarget` is still somewhere inside the list.
  private readonly onListDragleave = (event: Event): void => {
    const related = (event as DragEvent).relatedTarget
    if (related instanceof Node && this.el.contains(related)) return
    this.el.classList.remove('file-tree--drop-target')
  }

  private readonly onListDrop = (event: Event): void => {
    event.preventDefault()
    const transfer = (event as DragEvent).dataTransfer
    this.el.classList.remove('file-tree--drop-target')
    const source = transfer?.getData(FILE_DRAG_TYPE) ?? ''
    const root = this.root
    if (source === '' || root === null) return
    void this.commitMove(source, root)
  }

  /** Escape cancels the open alert — matches `FileViewerView.onKeyDown`. */
  private readonly onKeyDown = (event: Event): void => {
    if (!(event instanceof KeyboardEvent) || event.key !== 'Escape' || this.alert === null) return
    const cancel = this.alert.buttons.find((button) => button.kind === 'cancel')
    if (cancel === undefined) return
    event.preventDefault()
    cancel.run()
  }

  /** The WAI-ARIA tree pattern, keyed off the focused row rather than the selection: a click on a folder focuses it without selecting it. */
  private readonly onTreeKeyDown = (event: Event): void => {
    if (!(event instanceof KeyboardEvent) || event.metaKey || event.ctrlKey || event.altKey || this.alert !== null) return
    const target = event.target
    if (!(target instanceof HTMLElement) || target.getAttribute('role') !== 'treeitem') return
    const index = this.visible.findIndex((row) => row.path === target.dataset.path)
    const entry = this.visible[index]
    if (entry === undefined) return
    let next: FlatEntry | undefined
    switch (event.key) {
      case 'ArrowDown':
        next = this.visible[index + 1]
        break
      case 'ArrowUp':
        next = this.visible[index - 1]
        break
      case 'ArrowRight':
        if (!entry.hasChildren) return
        if (!entry.expanded) this.toggle(entry.path)
        else next = this.visible[index + 1]
        break
      case 'ArrowLeft':
        if (entry.hasChildren && entry.expanded) this.toggle(entry.path)
        else next = this.visible.slice(0, index).reverse().find((row) => row.depth < entry.depth)
        break
      case 'Enter':
        if (!entry.isDirectory) this.open(entry)
        else if (entry.hasChildren) this.toggle(entry.path)
        break
      default:
        return
    }
    event.preventDefault()
    if (next === undefined) return
    this.selected = next.path
    this.scrollTo = next.path
    this.applySelection()
    this.rows.get(next.path)?.view.el.focus()
  }

  private open(entry: FlatEntry): void {
    this.selected = entry.path
    this.applySelection()
    this.callbacks.onOpen(entry.path)
    // A symlink to a file outside the workspace, or to nothing, also reads as missing.
    if (!entry.isSymlink) this.refreshIfMissing(entry.path)
  }

  /**
   * Switches to `workspace` (or to nothing). It does **not** own the watch: the document store and
   * the viewer's stat refresh listen to the same signals, and this view can be torn down while both
   * are still on screen (View ▸ Show File Tree). `WorkspaceColumnsView`, which outlives it, starts
   * and stops the watch instead.
   */
  show(workspace: Workspace | null): void {
    const id = workspace?.id ?? null
    if (id === this.workspaceID) return
    this.closeContextMenu()
    this.workspaceID = id
    this.root = workspace?.path ?? null
    this.selected = null
    this.scrollTo = null
    this.generation += 1
    this.cache.clear()
    this.pending.clear()
    if (id !== null && this.root !== null) this.ensureLoaded(this.root)
    this.render()
  }

  /** Tab ▸ Reveal in File Browser: expands every folder above `path`, then selects and scrolls to its row. */
  reveal(path: string): void {
    const root = this.root
    if (root === null) return
    const expanded = this.expanded()
    for (const directory of ancestorsToReveal(path, root)) {
      expanded.add(directory)
      this.ensureLoaded(directory)
    }
    this.selected = path
    this.scrollTo = path
    this.render()
  }

  dispose(): void {
    this.disposed = true
    this.closeContextMenu()
    this.closePrompt?.()
    this.closePrompt = null
    for (const dispose of this.disposers) dispose()
    this.disposers.length = 0
    disposeRows(this.rows)
    this.rows.clear()
    this.el.remove()
  }

  private readonly onFilesChanged = (workspaceID: string, signal: WatchSignal): void => {
    if (workspaceID !== this.workspaceID || !signal.treeChanged) return
    this.refresh()
  }

  /**
   * Re-lists every folder already listed. The watcher is the usual trigger; this is also the
   * fallback when it missed a change. The old listings stay on screen until the new ones land:
   * clearing the cache first would empty the list and throw its scroll position away.
   */
  private refresh(): void {
    this.generation += 1
    this.pending.clear()
    const reachable = this.reachableDirectories()
    for (const path of [...this.cache.keys()]) if (!reachable.has(path)) this.cache.delete(path)
    for (const path of reachable) void this.load(path, this.generation)
  }

  /** The folders `flatten` reads: the root, each expanded folder under it, and every folder they list. */
  private reachableDirectories(): Set<string> {
    const reachable = new Set<string>()
    if (this.root === null) return reachable
    const expandedSet = this.expanded()
    const walk = (dirPath: string): void => {
      reachable.add(dirPath)
      const result = this.cache.get(dirPath)
      if (result === undefined || result.kind !== 'ok') return
      for (const entry of result.entries) {
        if (!entry.isDirectory) continue
        if (expandedSet.has(entry.path)) walk(entry.path)
        else reachable.add(entry.path)
      }
    }
    walk(this.root)
    return reachable
  }

  /**
   * Loads and caches one directory's listing, then re-renders — unless a newer generation has
   * started in the meantime, in which case this result is stale and is dropped on the floor.
   * ponytail: each resolving peek re-renders the whole row list, so the first paint of a root with
   * many directories does one reconcile per directory rather than one for the batch. Cheap at the
   * sizes a personal workspace tree has; coalesce on a microtask if a large tree ever makes it slow.
   */
  private async load(path: string, generation: number): Promise<void> {
    const workspaceID = this.workspaceID
    if (workspaceID === null || this.pending.has(path)) return
    this.pending.add(path)
    const result = await window.steward.files
      .list(workspaceID, path)
      .catch((): ListResult => ({ kind: 'unavailable' }))
    // A stale load (its generation superseded while it was in flight) must not clear `pending`
    // either: that entry belongs to the fresh load that superseded it, and clearing it here would
    // let a third, redundant load start for the same path while the fresh one is still in flight.
    if (this.disposed || this.generation !== generation) return
    this.pending.delete(path)
    this.cache.set(path, result)
    this.render()
  }

  /** A row whose file is gone means the watcher missed its removal, so the rest of the tree may be wrong too. */
  private refreshIfMissing(path: string): void {
    const workspaceID = this.workspaceID
    if (workspaceID === null) return
    void window.steward.files
      .pathKind(workspaceID, path)
      .catch(() => null)
      .then((kind) => {
        if (!this.disposed && workspaceID === this.workspaceID && kind === 'missing') this.refresh()
      })
  }

  private ensureLoaded(path: string): void {
    if (this.cache.has(path) || this.pending.has(path)) return
    void this.load(path, this.generation)
  }

  private expanded(): Set<string> {
    const id = this.workspaceID
    if (id === null) return new Set()
    let set = this.expandedByWorkspace.get(id)
    if (set === undefined) {
      set = new Set()
      this.expandedByWorkspace.set(id, set)
    }
    return set
  }

  private toggle(path: string): void {
    const set = this.expanded()
    if (set.has(path)) set.delete(path)
    else set.add(path)
    this.render()
  }

  /**
   * The whole visible row set, root-first. A directory earns a twisty only once its own listing is
   * known to hold something (`FileBrowserView.swift:600`) — so every directory reached by
   * this walk is eagerly peeked one level ahead, exactly as `FileNode` does
   * (`FileNode.swift:16-21`), whether or not it is itself expanded. An unpeeked directory renders as
   * a leaf until its peek resolves and a fresh render reveals the twisty. `unavailable` (a directory
   * that vanished between listings) renders the same as empty — only the root gets a distinct message.
   */
  private flatten(): FlatEntry[] {
    const root = this.root
    if (root === null) return []
    const expandedSet = this.expanded()
    const rows: FlatEntry[] = []
    const walk = (dirPath: string, depth: number): void => {
      const result = this.cache.get(dirPath)
      if (result === undefined || result.kind !== 'ok') return
      const sorted = [...result.entries].sort((a, b) => compareEntries(a, b))
      for (const entry of sorted) {
        if (entry.isDirectory) this.ensureLoaded(entry.path)
        const childResult = entry.isDirectory ? this.cache.get(entry.path) : undefined
        const hasChildren = childResult !== undefined && childResult.kind === 'ok' && childResult.entries.length > 0
        const isExpanded = entry.isDirectory && expandedSet.has(entry.path)
        rows.push({
          path: entry.path,
          name: entry.name,
          depth,
          isDirectory: entry.isDirectory,
          hasChildren,
          expanded: isExpanded,
          isSymlink: entry.isSymlink === true,
        })
        if (isExpanded) walk(entry.path, depth + 1)
      }
    }
    walk(root, 0)
    return rows
  }

  private render(): void {
    if (this.disposed) return
    const root = this.root
    const focused = this.listEl.contains(document.activeElement)
      ? document.activeElement?.closest<HTMLElement>('[role="treeitem"]')?.dataset.path
      : undefined
    this.visible = this.flatten()
    // flatten() returns [] whenever root is null, so the placeholder root never reaches fileRow.
    this.reconcile(this.visible, root ?? '')
    this.applySelection()
    // A toggled row is rebuilt (`rowKey` holds `expanded`), and removing its element drops focus to the body.
    if (focused !== undefined && !this.listEl.contains(document.activeElement)) {
      const target = this.rows.get(focused)?.view.el ?? this.listEl.querySelector<HTMLElement>('[tabindex="0"]')
      target?.focus()
    }
    const rootResult = root === null ? undefined : this.cache.get(root)
    if (rootResult === undefined) this.setMessage(null)
    else if (rootResult.kind === 'unavailable') this.setMessage({ title: 'Folder Unavailable', detail: root ?? undefined })
    else if (rootResult.entries.length === 0) this.setMessage({ title: 'Empty Folder' })
    else this.setMessage(null)
  }

  private setMessage(message: Message | null): void {
    if (this.messageEl !== null) {
      this.messageEl.remove()
      this.messageEl = null
    }
    if (message === null) return
    this.messageEl = h(
      'div',
      { class: 'file-tree-message' },
      h('div', { class: 'file-tree-message__title', role: 'heading', 'aria-level': '2' }, message.title),
      message.detail !== undefined ? h('div', { class: 'file-tree-message__detail' }, message.detail) : null,
    )
    this.el.append(this.messageEl)
  }

  /** A class toggle rather than part of `rowKey`, so selecting a row never rebuilds it under a double-click. */
  private applySelection(): void {
    for (const [path, row] of this.rows) {
      row.view.el.classList.toggle('file-row--selected', path === this.selected)
      row.view.el.setAttribute('aria-selected', String(path === this.selected))
    }
    this.applyTabStop()
    const target = this.scrollTo === null ? undefined : this.rows.get(this.scrollTo)
    if (target === undefined) {
      // Nothing left to load means the row is not coming (an ignored folder, a deleted file), and a
      // scroll kept pending would jump the tree to it whenever it did turn up.
      if (this.pending.size === 0) this.scrollTo = null
      return
    }
    this.scrollTo = null
    target.view.el.scrollIntoView({ block: 'nearest' })
  }

  /**
   * Roving tabindex: the tree is one Tab stop — the focused row, else the selected one, else the
   * first. Focus comes first because a click on a folder, a twisty or a drag focuses a row without
   * selecting it, and a second `tabindex="0"` would make Tab land back inside the tree.
   */
  private readonly applyTabStop = (): void => {
    const active = document.activeElement
    const focused = active instanceof HTMLElement && this.listEl.contains(active) ? active.closest<HTMLElement>('[role="treeitem"]')?.dataset.path : undefined
    const tabStop = [focused, this.selected].find((path) => path != null && this.rows.has(path)) ?? this.visible[0]?.path
    for (const [path, row] of this.rows) row.view.el.setAttribute('tabindex', path === tabStop ? '0' : '-1')
  }

  private rowKey(entry: FlatEntry): string {
    return JSON.stringify([entry.name, entry.depth, entry.isDirectory, entry.hasChildren, entry.expanded])
  }

  /**
   * A keyed reconcile over the flat row list, not a rebuild — same reason as `SidebarView.rebuild`:
   * recreating a row's element out from under an in-flight click (e.g. the second click of a
   * double-click) would drop the gesture. Only a row whose own content changed gets a new element.
   */
  private reconcile(entries: readonly FlatEntry[], root: string): void {
    this.rows = reconcileRows(
      this.listEl,
      this.rows,
      entries,
      (entry) => entry.path,
      (entry) => this.rowKey(entry),
      (entry) => this.buildRow(entry, root),
    )
  }

  private buildRow(entry: FlatEntry, root: string): View {
    const options: FileRowOptions = {
      root,
      onToggle: (path) => this.toggle(path),
      onOpen: () => this.open(entry),
      onOpenPinned: this.callbacks.onOpenPinned,
      copyToClipboard: this.copyToClipboard,
      onContextMenu: (event, contextEntry) => this.showContextMenu(event, contextEntry, root),
      onDrop: (source, directory) => void this.commitMove(source, directory),
    }
    return fileRow(entry, options)
  }

  /**
   * `FileBrowserView.swift:858-884`'s order: create actions lead ("the most common thing to reach
   * for on a right-click"), then rename/reveal, then the copy group, then trash. The create target
   * is the row itself for a directory, its parent for a file — creation always targets a real
   * directory (`FileBrowserView.swift:276-277`).
   */
  private showContextMenu(event: MouseEvent, entry: FlatEntry, root: string): void {
    this.closeContextMenu()
    const workspaceID = this.workspaceID
    const createDirectory = entry.isDirectory ? entry.path : parentOf(entry.path)
    const items: MenuEntry[] = [
      { label: 'New File…', run: () => this.beginCreate('file', createDirectory) },
      { label: 'New Folder…', run: () => this.beginCreate('folder', createDirectory) },
      'separator',
      { label: 'Rename…', run: () => this.beginRename(entry) },
      {
        label: 'Reveal in Finder',
        run: () => {
          if (workspaceID !== null) window.steward.files.reveal(workspaceID, entry.path)
        },
      },
      'separator',
      { label: 'Copy Path', run: () => this.copyToClipboard(copyText(entry.path, root, true)) },
      { label: 'Copy Relative Path', run: () => this.copyToClipboard(copyText(entry.path, root, false)) },
      { label: 'Copy Name', run: () => this.copyToClipboard(entry.name) },
      'separator',
      { label: 'Move to Trash', run: () => this.beginTrash(entry) },
      'separator',
      { label: 'Refresh', run: () => this.refresh() },
    ]
    this.closeMenu = openContextMenu(event, items)
  }

  /**
   * `createAtRootButtons` (`FileBrowserView.swift:282-289, 445`): a right-click on the tree's empty
   * area — below the rows, or over the Empty Folder/Folder Unavailable message — targets the
   * workspace root, the one way to create a top-level entry. A right-click that landed on a row is
   * left alone; that row's own listener already opened its menu.
   */
  private readonly onBackgroundContextMenu = (event: Event): void => {
    if (!(event instanceof MouseEvent)) return
    if (event.target instanceof Element && event.target.closest('.file-row') !== null) return
    const root = this.root
    if (root === null) return
    this.closeContextMenu()
    const items: MenuEntry[] = [
      { label: 'New File…', run: () => this.beginCreate('file', root) },
      { label: 'New Folder…', run: () => this.beginCreate('folder', root) },
      'separator',
      { label: 'Refresh', run: () => this.refresh() },
    ]
    this.closeMenu = openContextMenu(event, items)
  }

  private closeContextMenu(): void {
    this.closeMenu?.()
    this.closeMenu = null
  }

  /** Create and rename share `openNamePrompt`, seeded empty for create. */
  private beginCreate(kind: CreateKind, directory: string): void {
    this.closePrompt?.()
    this.closePrompt = openNamePrompt({
      initial: '',
      placeholder: kind === 'folder' ? 'New Folder Name' : 'New File Name',
      validate: nameValidationError,
      onCommit: (value) => {
        this.closePrompt = null
        void this.commitCreate(kind, directory, value)
      },
    })
  }

  /**
   * On success, expand the target directory so the new entry is visible even if it was collapsed,
   * and — for a file only — open it in the preview tab (`FileBrowserView.swift:291-304`). The row
   * itself comes from the next watcher-driven rebuild, never hand-patched here.
   *
   * Deliberately not guarded on `this.generation`: that counter also advances on every
   * watcher-driven rebuild (`onFilesChanged`), and the 200ms debounce (`src/main/fileSystem.ts`)
   * means a batch already timing can flush mid-round-trip, well before this create/rename/trash the
   * reader just asked for returns. A `generation` check here would drop the *outcome of the user's
   * own action* on the floor — no failure alert, no `onOpen`, no `closeTabsUnder` — leaving a stale
   * tab open with nothing to say why. Only `this.disposed` (the view itself torn down) is a reason
   * to discard the result.
   */
  private async commitCreate(kind: CreateKind, directory: string, name: string): Promise<void> {
    const workspaceID = this.workspaceID
    if (workspaceID === null) return
    const result = await window.steward.files.create(workspaceID, directory, kind, name)
    if (this.disposed) return
    if (result.kind === 'created') {
      this.expanded().add(directory)
      if (kind === 'file') this.callbacks.onOpen(result.path)
      this.render()
    } else {
      this.showFailureAlert(result.message)
    }
  }

  /** Seeded with the current basename, so the user edits rather than retypes. */
  private beginRename(entry: FlatEntry): void {
    this.closePrompt?.()
    this.closePrompt = openNamePrompt({
      initial: entry.name,
      placeholder: 'Name',
      validate: nameValidationError,
      onCommit: (value) => {
        this.closePrompt = null
        void this.commitRename(entry, value)
      },
    })
  }

  /**
   * Refused, with a prompt to save first, when an open tab at or under `entry.path` is dirty — a
   * rename would move the file out from under an in-memory buffer whose path is fixed
   * (`WorkspaceView.swift:751-753`). On success, every open tab at or under the *old* path is
   * closed; the renamed file is deliberately not reopened at its new path.
   */
  private async commitRename(entry: FlatEntry, newName: string): Promise<void> {
    const workspaceID = this.workspaceID
    if (workspaceID === null) return
    if (this.hasUnsavedEditsUnder(entry.path)) {
      this.showFailureAlert(`Save your changes to “${entry.name}” before renaming it.`)
      return
    }
    const result = await window.steward.files.rename(workspaceID, entry.path, newName)
    if (this.disposed) return
    if (result.kind === 'renamed') {
      this.closeTabsUnder(entry.path)
      this.render()
    } else if (result.kind === 'failed') {
      this.showFailureAlert(result.message)
    }
  }

  /**
   * Move `source` into `directory` — a drop. Modeled on `commitRename`, including
   * its "deliberately not guarded on `this.generation`" reasoning: a stray watcher rebuild landing
   * mid-round-trip must not drop the outcome of the reader's own gesture on the floor.
   */
  private async commitMove(source: string, directory: string): Promise<void> {
    const workspaceID = this.workspaceID
    const root = this.root
    if (workspaceID === null || root === null) return
    // A second screen behind the drag's own MIME type: a drag from another Steward window's tree
    // carries the same type but a foreign path, so anything not under `root` is dropped silently —
    // no alert (`FileBrowserView.swift`'s `isSelfOrDescendant(source, of: root)` guard).
    if (!isWithin(source, root)) return
    const name = displayName(source)
    if (this.hasUnsavedEditsUnder(source)) {
      this.showFailureAlert(`Save your changes to “${name}” before moving it.`)
      return
    }
    const result = await window.steward.files.move(workspaceID, source, directory)
    if (this.disposed) return
    if (result.kind === 'moved') {
      this.expanded().add(directory)
      this.closeTabsUnder(source)
      this.render()
    } else if (result.kind === 'failed') {
      this.showFailureAlert(result.message)
    }
  }

  /**
   * Confirmed first, even though the Trash is recoverable, "so a mis-click can't drop a file (or a
   * whole folder's subtree) unseen" (`FileBrowserView.swift:478-479`). The subtree wording is shown
   * only for a real directory — a symlink to one is trashed as the link, not its target
   * (`deleteMessage`, `FileBrowserView.swift:375-385`).
   */
  private beginTrash(entry: FlatEntry): void {
    const isRealDirectory = entry.isDirectory && !entry.isSymlink
    const scope = isRealDirectory ? ' and everything inside it' : ''
    this.showAlert({
      title: `Move “${entry.name}” to the Trash?`,
      message: `“${entry.name}”${scope} will be moved to the Trash. You can restore it from there.`,
      buttons: [
        {
          label: 'Move to Trash',
          kind: 'destructive',
          run: () => {
            this.dismissAlert()
            void this.commitTrash(entry)
          },
        },
        { label: 'Cancel', kind: 'cancel', run: () => this.dismissAlert() },
      ],
    })
  }

  /** No dirty-buffer refusal here: an explicit, confirmed delete is expected to take unsaved edits with it. */
  private async commitTrash(entry: FlatEntry): Promise<void> {
    const workspaceID = this.workspaceID
    if (workspaceID === null) return
    const message = await window.steward.files.trash(workspaceID, entry.path)
    if (this.disposed) return
    if (message === null) {
      this.closeTabsUnder(entry.path)
      this.render()
    } else {
      this.showFailureAlert(message)
    }
  }

  /** The confirm/failure alerts belong to the tree's own host element, not the viewer's. */
  private showAlert(spec: AlertSpec): void {
    this.alert = spec
    this.renderAlert()
  }

  private showFailureAlert(message: string): void {
    this.showAlert({
      title: 'Operation Failed',
      message,
      buttons: [{ label: 'OK', kind: 'cancel', run: () => this.dismissAlert() }],
    })
  }

  private dismissAlert(): void {
    this.alert = null
    this.renderAlert()
  }

  private renderAlert(): void {
    if (this.alert === this.renderedAlert) return
    this.renderedAlert = this.alert
    this.alertEl?.remove()
    this.alertEl = null
    if (this.alert === null) return
    this.alertEl = alertElement(this.alert)
    this.el.append(this.alertEl)
  }
}
