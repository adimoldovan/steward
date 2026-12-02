import { h, onlyMouse, type View } from './dom.ts'
import { iconClasses } from '../shared/fileTree.ts'
import { copyText, parentOf } from '../shared/filePath.ts'

/** `FileBrowserView.swift:953` — the copy button's checkmark reset delay. */
export const COPY_RESET_MS = 1200
/** No ported constant for this: the Swift app's indent comes from a native `DisclosureGroup`, which has
 * no fixed px value. Picked to read like a conventional VS Code-style tree. */
const INDENT_PX = 16
const ROW_BASE_PADDING_PX = 4

/**
 * A custom MIME type, not a bare `text/plain`, so `dragover` can tell a Steward file row
 * apart from an ordinary Finder file drag (which carries `Files`, never this type) without reading
 * the unreadable-during-dragover payload value — the type list alone is enough, and is all the DnD
 * spec allows at that point.
 */
export const FILE_DRAG_TYPE = 'application/x-steward-file-path'

/** A file row's drop target is its parent directory — "matching how VS Code's explorer drops onto
 * a file"; a folder row targets itself. */
function dropTarget(entry: Pick<FlatEntry, 'path' | 'isDirectory'>): string {
  return entry.isDirectory ? entry.path : parentOf(entry.path)
}

/** One row's worth of what `render` needs — the model itself is a flat list, not a tree of containers. */
export interface FlatEntry {
  readonly path: string
  readonly name: string
  readonly depth: number
  readonly isDirectory: boolean
  readonly hasChildren: boolean
  readonly expanded: boolean
  /** A symlinked directory is `isDirectory`, but trashing it removes only the link. */
  readonly isSymlink: boolean
}

export interface FileRowOptions {
  readonly root: string
  readonly onToggle: (path: string) => void
  /** Single click on a file: select it and open (or reuse) its preview tab. Never called for a directory. */
  readonly onOpen: (path: string) => void
  /** Double click on a file: promote it to a pinned tab. Never called for a directory. */
  readonly onOpenPinned: (path: string) => void
  readonly copyToClipboard: (text: string) => void
  readonly onContextMenu: (event: MouseEvent, entry: FlatEntry) => void
  /** A drop accepted on this row — `source` is the dragged path, `directory` this row's own drop
   * target (`dropTarget` above). Fired only for a drag carrying `FILE_DRAG_TYPE`. */
  readonly onDrop: (source: string, directory: string) => void
}

/** One 22px row: a twisty (only when the directory actually has something in it), an icon, a name, and a hover-revealed copy button. */
export function fileRow(entry: FlatEntry, options: FileRowOptions): View {
  const twistyEl = entry.hasChildren
    ? h('i', {
        class: `codicon codicon-chevron-${entry.expanded ? 'down' : 'right'} file-row__twisty`,
        'aria-hidden': 'true',
        'data-twisty': 'toggle',
        onClick: onlyMouse((event) => {
          event.stopPropagation()
          options.onToggle(entry.path)
        }),
      })
    : h('span', { class: 'file-row__twisty file-row__twisty--empty', 'data-twisty': 'spacer' })

  const iconEl = h('i', { class: iconClasses(entry.name, entry.isDirectory, 'file-row__icon') })
  const nameEl = h('span', { class: 'file-row__name', title: entry.name }, entry.name)
  const mainEl = h(
    'div',
    {
      class: 'file-row__main',
      // Single click selects and opens a preview tab; double click additionally pins. Both fire —
      // the "open then promote" sequence — via the native click event's own count, not a bug to
      // suppress (`FileBrowserView.swift:828-834`). Directories aren't previewable or
      // pinnable at all (`isOpenable`/`!node.isDirectory`), so this click target has no handler for them.
      onClick: entry.isDirectory
        ? null
        : onlyMouse((event) => {
            options.onOpen(entry.path)
            if (event.detail === 2) options.onOpenPinned(entry.path)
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
      // The tree is one Tab stop (roving tabindex on the rows), so the per-row button stays out of the Tab order.
      tabindex: -1,
      title: 'Copy path (Shift for absolute)',
      'aria-label': `Copy path of ${entry.name}`,
      onClick: onlyMouse((event) => {
        event.stopPropagation()
        options.copyToClipboard(copyText(entry.path, options.root, event.shiftKey))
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

  const directory = dropTarget(entry)
  const el = h(
    'div',
    {
      class: 'file-row',
      role: 'treeitem',
      'aria-level': String(entry.depth + 1),
      'aria-expanded': entry.hasChildren ? String(entry.expanded) : null,
      style: `padding-left: ${ROW_BASE_PADDING_PX + entry.depth * INDENT_PX}px`,
      'data-path': entry.path,
      'data-depth': String(entry.depth),
      onContextmenu: onlyMouse((event) => options.onContextMenu(event, entry)),
      draggable: true,
      onDragstart: (event: Event) => {
        const transfer = (event as DragEvent).dataTransfer
        if (!transfer) return
        transfer.effectAllowed = 'move'
        transfer.setData(FILE_DRAG_TYPE, entry.path)
      },
      // Reads only the type list — the payload value is unreadable during dragover by the DnD spec,
      // and the type list alone is enough to reject a foreign (e.g. Finder) drag.
      onDragover: (event: Event) => {
        const transfer = (event as DragEvent).dataTransfer
        if (!transfer?.types.includes(FILE_DRAG_TYPE)) return
        event.preventDefault()
        event.stopPropagation()
        transfer.dropEffect = 'move'
        el.classList.add('file-row--drop-target')
      },
      onDragleave: () => el.classList.remove('file-row--drop-target'),
      onDrop: (event: Event) => {
        const transfer = (event as DragEvent).dataTransfer
        el.classList.remove('file-row--drop-target')
        const source = transfer?.getData(FILE_DRAG_TYPE) ?? ''
        if (source === '') return
        event.preventDefault()
        event.stopPropagation()
        options.onDrop(source, directory)
      },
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
