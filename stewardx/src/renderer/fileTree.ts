import { h, type View } from './dom.ts'
import { compareEntries, iconFor, type FileTreeNode } from '../shared/fileTree.ts'
import { copyText } from '../shared/filePath.ts'
import type { Workspace } from '../shared/workspace.ts'
import type { DirectoryEntry, WatchSignal } from '../main/fileSystem.ts'

/** `FileBrowserView.swift:953` — the copy button's checkmark reset delay. */
const COPY_RESET_MS = 1200
/** No ported constant for this: Steward's indent comes from a native `DisclosureGroup`, which has
 * no fixed px value in the survey. Picked to read like a conventional VS Code-style tree. */
const INDENT_PX = 16
const ROW_BASE_PADDING_PX = 4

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

/** One row's worth of what `render` needs — the model itself is a flat list, not a tree of containers. */
interface FlatEntry {
  readonly path: string
  readonly name: string
  readonly depth: number
  readonly isDirectory: boolean
  readonly hasChildren: boolean
  readonly expanded: boolean
}

function asNode(entry: DirectoryEntry): FileTreeNode {
  return entry.isDirectory
    ? { path: entry.path, name: entry.name, isDirectory: true, children: null }
    : { path: entry.path, name: entry.name, isDirectory: false, children: null }
}

function onlyMouse(handler: (event: MouseEvent) => void): (event: Event) => void {
  return (event) => {
    if (event instanceof MouseEvent) handler(event)
  }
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
  /** One directory's children, keyed by the exact path `list()` was called with — never reconstructed. */
  private readonly cache = new Map<string, readonly DirectoryEntry[]>()
  private readonly pending = new Set<string>()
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
   * longer shows. Resolves once the root listing has loaded, for tests; production doesn't need to
   * await it.
   */
  show(workspace: Workspace | null): Promise<void> {
    const id = workspace?.id ?? null
    if (id === this.workspaceID) return Promise.resolve()
    this.stopWatch()
    this.workspaceID = id
    this.root = workspace?.path ?? null
    this.cache.clear()
    this.pending.clear()
    let loaded = Promise.resolve()
    if (id !== null && this.root !== null) {
      window.stewardx.files.watch(id)
      loaded = this.load(this.root)
    }
    this.render()
    return loaded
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
    this.cache.clear()
    this.pending.clear()
    if (this.root !== null) void this.load(this.root)
    this.render()
  }

  /** Loads and caches one directory's children, then re-renders. Safe to call more than once for the same path. */
  private async load(path: string): Promise<void> {
    const workspaceID = this.workspaceID
    if (workspaceID === null || this.pending.has(path)) return
    this.pending.add(path)
    const entries = await window.stewardx.files.list(workspaceID, path).catch(() => [] as DirectoryEntry[])
    this.pending.delete(path)
    if (this.disposed || this.workspaceID !== workspaceID) return
    this.cache.set(path, entries)
    this.render()
  }

  private ensureLoaded(path: string): void {
    if (this.cache.has(path) || this.pending.has(path)) return
    void this.load(path)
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
   * The whole visible row set, root-first. A directory earns a twisty only once its own children
   * are known to be non-empty (survey §2, `FileBrowserView.swift:600`) — so every directory reached
   * by this walk is eagerly peeked one level ahead, exactly as `FileNode` does (survey §1,
   * `FileNode.swift:16-21`), whether or not it is itself expanded. An unpeeked directory renders as
   * a leaf until its peek resolves and a fresh render reveals the twisty.
   */
  private flatten(): FlatEntry[] {
    const root = this.root
    if (root === null) return []
    const expandedSet = this.expanded()
    const rows: FlatEntry[] = []
    const walk = (dirPath: string, depth: number): void => {
      const children = this.cache.get(dirPath)
      if (children === undefined) return
      const sorted = [...children].sort((a, b) => compareEntries(asNode(a), asNode(b)))
      for (const entry of sorted) {
        if (entry.isDirectory) this.ensureLoaded(entry.path)
        const childList = entry.isDirectory ? this.cache.get(entry.path) : undefined
        const hasChildren = childList !== undefined && childList.length > 0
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
    // flatten() returns [] whenever root is null, so the placeholder root never reaches buildRow.
    this.reconcile(this.flatten(), root ?? '')
    const rootChildren = root === null ? undefined : this.cache.get(root)
    this.setMessage(rootChildren !== undefined && rootChildren.length === 0 ? 'Empty Folder' : null)
  }

  private setMessage(text: string | null): void {
    if (this.messageEl !== null) {
      this.messageEl.remove()
      this.messageEl = null
    }
    if (text === null) return
    this.messageEl = h('div', { class: 'file-tree-message' }, text)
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
    const twistyEl = entry.hasChildren
      ? h('i', {
          class: `codicon codicon-chevron-${entry.expanded ? 'down' : 'right'} file-row__twisty`,
          onClick: onlyMouse((event) => {
            event.stopPropagation()
            this.toggle(entry.path)
          }),
        })
      : h('span', { class: 'file-row__twisty file-row__twisty--empty' })

    const iconEl = h('i', {
      class: `codicon codicon-${entry.isDirectory ? 'folder' : iconFor(entry.name)} file-row__icon`,
    })
    const nameEl = h('span', { class: 'file-row__name', title: entry.name }, entry.name)
    const mainEl = h(
      'div',
      {
        class: 'file-row__main',
        // Single click selects and opens a preview tab; double click additionally pins. Both fire —
        // the "open then promote" sequence — via the native click event's own count, not a bug to
        // suppress (survey §2, `FileBrowserView.swift:828-834`). Directories aren't previewable or
        // pinnable at all (`isOpenable`/`!node.isDirectory`), so this click target has no handler for them.
        onClick: entry.isDirectory
          ? null
          : onlyMouse((event) => {
              this.callbacks.onOpen(entry.path)
              if (event.detail === 2) this.callbacks.onOpenPinned(entry.path)
            }),
      },
      iconEl,
      nameEl,
    )

    const copyIconEl = h('i', { class: 'codicon codicon-copy' })
    let copyTimer: ReturnType<typeof setTimeout> | null = null
    const copyEl = h(
      'button',
      {
        class: 'file-row__copy',
        type: 'button',
        title: 'Copy path (Shift for absolute)',
        'aria-label': `Copy path of ${entry.name}`,
        onClick: onlyMouse((event) => {
          event.stopPropagation()
          this.copyToClipboard(copyText(entry.path, root, event.shiftKey))
          copyEl.setAttribute('class', 'file-row__copy file-row__copy--done')
          copyIconEl.setAttribute('class', 'codicon codicon-check')
          if (copyTimer !== null) clearTimeout(copyTimer)
          copyTimer = setTimeout(() => {
            copyEl.setAttribute('class', 'file-row__copy')
            copyIconEl.setAttribute('class', 'codicon codicon-copy')
            copyTimer = null
          }, COPY_RESET_MS)
        }),
      },
      copyIconEl,
    )

    const el = h(
      'div',
      {
        class: 'file-row',
        style: `padding-left: ${ROW_BASE_PADDING_PX + entry.depth * INDENT_PX}px`,
        'data-path': entry.path,
        'data-depth': String(entry.depth),
        onContextmenu: onlyMouse((event) => this.showContextMenu(event, entry, root)),
      },
      twistyEl,
      mainEl,
      copyEl,
    )
    return {
      el,
      dispose: () => {
        if (copyTimer !== null) clearTimeout(copyTimer)
        el.remove()
      },
    }
  }

  private showContextMenu(event: MouseEvent, entry: FlatEntry, root: string): void {
    event.preventDefault()
    this.closeContextMenu()
    const workspaceID = this.workspaceID
    const items: Array<{ label: string; run: () => void }> = [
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
    const menuEl = h(
      'div',
      { class: 'file-tree-menu', role: 'menu', style: `left: ${event.clientX}px; top: ${event.clientY}px` },
      ...items.map((item) =>
        h(
          'div',
          {
            class: 'file-tree-menu__item',
            role: 'menuitem',
            tabindex: 0,
            onClick: onlyMouse(() => {
              item.run()
              this.closeContextMenu()
            }),
          },
          item.label,
        ),
      ),
    )
    document.body.append(menuEl)
    const onOutside = (mouseEvent: Event): void => {
      if (mouseEvent.target instanceof Node && !menuEl.contains(mouseEvent.target)) this.closeContextMenu()
    }
    const onKey = (keyEvent: Event): void => {
      if (keyEvent instanceof KeyboardEvent && keyEvent.key === 'Escape') this.closeContextMenu()
    }
    document.addEventListener('mousedown', onOutside, true)
    document.addEventListener('keydown', onKey, true)
    this.closeMenu = () => {
      menuEl.remove()
      document.removeEventListener('mousedown', onOutside, true)
      document.removeEventListener('keydown', onKey, true)
    }
  }

  private closeContextMenu(): void {
    this.closeMenu?.()
    this.closeMenu = null
  }
}
