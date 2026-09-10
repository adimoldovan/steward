import { h, type View } from './dom.ts'
import { iconFor } from '../shared/fileTree.ts'
import { copyText } from '../shared/filePath.ts'

/** `FileBrowserView.swift:953` — the copy button's checkmark reset delay. */
export const COPY_RESET_MS = 1200
/** No ported constant for this: Steward's indent comes from a native `DisclosureGroup`, which has
 * no fixed px value in the survey. Picked to read like a conventional VS Code-style tree. */
const INDENT_PX = 16
const ROW_BASE_PADDING_PX = 4

/** One row's worth of what `render` needs — the model itself is a flat list, not a tree of containers. */
export interface FlatEntry {
  readonly path: string
  readonly name: string
  readonly depth: number
  readonly isDirectory: boolean
  readonly hasChildren: boolean
  readonly expanded: boolean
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
}

function onlyMouse(handler: (event: MouseEvent) => void): (event: Event) => void {
  return (event) => {
    if (event instanceof MouseEvent) handler(event)
  }
}

/** One 22px row: a twisty (only when the directory actually has something in it), an icon, a name, and a hover-revealed copy button. */
export function fileRow(entry: FlatEntry, options: FileRowOptions): View {
  const twistyEl = entry.hasChildren
    ? h('i', {
        class: `codicon codicon-chevron-${entry.expanded ? 'down' : 'right'} file-row__twisty`,
        onClick: onlyMouse((event) => {
          event.stopPropagation()
          options.onToggle(entry.path)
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

  const el = h(
    'div',
    {
      class: 'file-row',
      style: `padding-left: ${ROW_BASE_PADDING_PX + entry.depth * INDENT_PX}px`,
      'data-path': entry.path,
      'data-depth': String(entry.depth),
      onContextmenu: onlyMouse((event) => options.onContextMenu(event, entry)),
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
