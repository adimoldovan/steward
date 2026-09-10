import { h, type View } from './dom.ts'
import { compareEntries } from '../shared/fileTree.ts'
import { copyText } from '../shared/filePath.ts'
import type { Workspace } from '../shared/workspace.ts'
import type { ListResult, WatchSignal } from '../main/fileSystem.ts'
import { fileRow, type FileRowOptions, type FlatEntry } from './fileTreeRows.ts'
import { openContextMenu, type MenuItem } from './fileTreeMenu.ts'

export interface FileTreeCallbacks {
  /** Single click on a file: select it and open (or reuse) its preview tab. Never called for a directory. */
  readonly onOpen: (path: string) => void
  /** Double click on a file: promote it to a pinned tab. Never called for a directory. */
  readonly onOpenPinned: (path: string) => void
  /** Defaults to the system clipboard; overridable so tests don't need a real one. */
  readonly copyToClipboard?: (text: string) => void
}

interface Row {
  readonly key: string
  readonly view: View
}

interface Message {
  readonly title: string
  readonly detail?: string
}

function defaultCopyToClipboard(text: string): void {
  void navigator.clipboard?.writeText(text)
}

/**
 * The workspace's file tree: a flat list of 22px rows, one per depth-indented entry, rebuilt from
 * `cache` on every render rather than patched — matching `FileBrowserView.onChange(of: changeToken)`,
 * which throws its whole tree away on any create/delete/rename rather than trying to patch nodes
 * (survey §2, `FileBrowserView.swift:205-211`).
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
   * One expansion set per workspace, retained for the life of this view — like Steward's
   * `BrowserExpansion`, which is never persisted to disk and never pruned (survey §3). Keyed by the
   * exact path a listing produced, never a reconstructed one, so a trailing slash can't silently
   * toggle a folder nothing is watching.
   */
  private readonly expandedByWorkspace = new Map<string, Set<string>>()
  private rows = new Map<string, Row>()
  private closeMenu: (() => void) | null = null
  private readonly copyToClipboard: (text: string) => void
  private readonly disposers: Array<() => void> = []
  private disposed = false

  constructor(private readonly callbacks: FileTreeCallbacks) {
    this.copyToClipboard = callbacks.copyToClipboard ?? defaultCopyToClipboard
    this.listEl = h('div', { class: 'file-tree-list' })
    this.el = h('div', { class: 'file-tree' }, this.listEl)
    this.disposers.push(window.stewardx.files.onChanged(this.onFilesChanged))
  }

  /**
   * Switches to `workspace` (or to nothing). Owns the watcher's lifetime: stops the previous
   * workspace's watch and starts this one's, so nothing keeps watching a workspace this view no
   * longer shows.
   */
  show(workspace: Workspace | null): void {
    const id = workspace?.id ?? null
    if (id === this.workspaceID) return
    this.closeContextMenu()
    this.stopWatch()
    this.workspaceID = id
    this.root = workspace?.path ?? null
    this.generation += 1
    this.cache.clear()
    this.pending.clear()
    if (id !== null && this.root !== null) {
      window.stewardx.files.watch(id)
      this.ensureLoaded(this.root)
    }
    this.render()
  }

  dispose(): void {
    this.disposed = true
    this.closeContextMenu()
    this.stopWatch()
    for (const dispose of this.disposers) dispose()
    this.disposers.length = 0
    for (const row of this.rows.values()) row.view.dispose()
    this.rows.clear()
    this.el.remove()
  }

  private stopWatch(): void {
    if (this.workspaceID !== null) window.stewardx.files.unwatch(this.workspaceID)
  }

  private readonly onFilesChanged = (workspaceID: string, signal: WatchSignal): void => {
    if (workspaceID !== this.workspaceID || !signal.treeChanged) return
    this.generation += 1
    this.cache.clear()
    this.pending.clear()
    if (this.root !== null) this.ensureLoaded(this.root)
    this.render()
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
    const result = await window.stewardx.files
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
   * known to hold something (survey §2, `FileBrowserView.swift:600`) — so every directory reached by
   * this walk is eagerly peeked one level ahead, exactly as `FileNode` does (survey §1,
   * `FileNode.swift:16-21`), whether or not it is itself expanded. An unpeeked directory renders as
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
    // flatten() returns [] whenever root is null, so the placeholder root never reaches fileRow.
    this.reconcile(this.flatten(), root ?? '')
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
      h('div', { class: 'file-tree-message__title' }, message.title),
      message.detail !== undefined ? h('div', { class: 'file-tree-message__detail' }, message.detail) : null,
    )
    this.el.append(this.messageEl)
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
    const previous = this.rows
    const next = new Map<string, Row>()
    for (const entry of entries) {
      const key = this.rowKey(entry)
      const existing = previous.get(entry.path)
      if (existing !== undefined && existing.key === key) next.set(entry.path, existing)
      else next.set(entry.path, { key, view: this.buildRow(entry, root) })
    }
    for (const [path, row] of previous) {
      if (next.get(path) !== row) row.view.dispose()
    }
    let index = 0
    for (const row of next.values()) {
      if (this.listEl.children[index] !== row.view.el) {
        this.listEl.insertBefore(row.view.el, this.listEl.children[index] ?? null)
      }
      index += 1
    }
    this.rows = next
  }

  private buildRow(entry: FlatEntry, root: string): View {
    const options: FileRowOptions = {
      root,
      onToggle: (path) => this.toggle(path),
      onOpen: this.callbacks.onOpen,
      onOpenPinned: this.callbacks.onOpenPinned,
      copyToClipboard: this.copyToClipboard,
      onContextMenu: (event, contextEntry) => this.showContextMenu(event, contextEntry, root),
    }
    return fileRow(entry, options)
  }

  private showContextMenu(event: MouseEvent, entry: FlatEntry, root: string): void {
    this.closeContextMenu()
    const workspaceID = this.workspaceID
    const items: MenuItem[] = [
      { label: 'Copy Path', run: () => this.copyToClipboard(copyText(entry.path, root, true)) },
      { label: 'Copy Relative Path', run: () => this.copyToClipboard(copyText(entry.path, root, false)) },
      { label: 'Copy Name', run: () => this.copyToClipboard(entry.name) },
      {
        label: 'Reveal in Finder',
        run: () => {
          if (workspaceID !== null) window.stewardx.files.reveal(workspaceID, entry.path)
        },
      },
    ]
    this.closeMenu = openContextMenu(event, items)
  }

  private closeContextMenu(): void {
    this.closeMenu?.()
    this.closeMenu = null
  }
}
