import { commandRoot, rootedCommand } from '../shared/commandLine.ts'
import { display as shortcutDisplay, parsedShortcut } from '../shared/commandShortcut.ts'
import { results as paletteResults, type PaletteFileMatch, type PaletteResults } from '../shared/commandPalette.ts'
import { iconFor } from '../shared/fileTree.ts'
import { sessionKey } from '../shared/session.ts'
import { commandList, type Workspace, type WorkspaceCommand } from '../shared/workspace.ts'
import { h } from './dom.ts'

/** Matches `resultsHeight`'s cap in `CommandPaletteView.swift` (`maxResultsHeight`). */
const MAX_RESULTS_HEIGHT_PX = 360

type Row = { kind: 'command'; command: WorkspaceCommand } | { kind: 'file'; file: PaletteFileMatch }

export interface CommandPaletteOptions {
  /** Open and pin a file — the same path as the file browser's double-click. */
  readonly onOpenFile: (path: string) => void
  /** Fires once, however the palette closed (Escape, an outside click, activating a row, or the
   * ⌘K toggle's own close call) — the caller's cue to forget its handle. */
  readonly onClose: () => void
}

/** `results.commands` then `results.files`, flattened — a row index lines up with the highlight and
 * the section headers, mirroring `CommandPaletteView.rows(from:)`. */
function rows(results: PaletteResults): Row[] {
  return [
    ...results.commands.map((command): Row => ({ kind: 'command', command })),
    ...results.files.map((file): Row => ({ kind: 'file', file })),
  ]
}

function runInShell(workspace: Workspace, command: WorkspaceCommand): void {
  const root = commandRoot(workspace.remoteCommand, workspace.path)
  const line = rootedCommand(command.command, root)
  window.stewardx.terminals.write(sessionKey(workspace.id, 'shell'), `${line}\n`)
}

/**
 * ⌘K's command palette (#87 port): the workspace's custom commands (#29), and — once the query is
 * non-empty — its files, matched and ranked by `results()` (Task 8). A centered modal (P5-R46)
 * rather than Steward's toolbar popover: there is no `.popover` focus fight to dodge in the DOM, so
 * the query field can live in the modal itself and stay focused throughout.
 *
 * Follows `namePrompt.ts`/`fileTreeMenu.ts`'s overlay shape — a function that mounts one element and
 * returns an idempotent closer, rather than a `View` — since, like them, nothing owns this past one
 * opening: it is built fresh by the ⌘K toggle in `main.ts` and thrown away on close.
 */
export function openCommandPalette(workspace: Workspace, options: CommandPaletteOptions): () => void {
  let closed = false
  let query = ''
  let selection = 0
  let files: PaletteFileMatch[] = []
  /** The row elements `render` last built, in row order — headers excluded, so this indexes exactly
   * like `selection` does (`rows()`'s flat list), unlike `resultsEl.children`. */
  let rowEls: HTMLElement[] = []

  const close = (): void => {
    if (closed) return
    closed = true
    el.remove()
    document.removeEventListener('mousedown', onOutside, true)
    options.onClose()
  }

  const currentResults = (): PaletteResults => paletteResults(query, commandList(workspace), files)

  const activate = (row: Row): void => {
    if (row.kind === 'command') runInShell(workspace, row.command)
    else options.onOpenFile(row.file.path)
    close()
  }

  const activateSelection = (): void => {
    const list = rows(currentResults())
    const row = list[selection]
    if (row !== undefined) activate(row)
  }

  const move = (delta: number): void => {
    const count = rows(currentResults()).length
    if (count === 0) return
    const clamped = Math.min(Math.max(selection + delta, 0), count - 1)
    if (clamped === selection) return
    selection = clamped
    render()
    rowEls[selection]?.scrollIntoView({ block: 'nearest' })
  }

  const commandRow = (row: Row & { kind: 'command' }, index: number): HTMLElement => {
    const shortcut = parsedShortcut(row.command)
    return h(
      'div',
      {
        class: `command-palette__row${index === selection ? ' command-palette__row--selected' : ''}`,
        onMouseenter: () => {
          if (selection === index) return
          selection = index
          render()
        },
        onClick: () => activate(row),
      },
      h('i', { class: 'codicon codicon-terminal command-palette__row-icon' }),
      h(
        'div',
        { class: 'command-palette__row-text' },
        h('div', { class: 'command-palette__row-title' }, row.command.name),
        h('div', { class: 'command-palette__row-subtitle' }, row.command.command),
      ),
      shortcut === null ? null : h('div', { class: 'command-palette__row-shortcut' }, shortcutDisplay(shortcut)),
    )
  }

  const fileRow = (row: Row & { kind: 'file' }, index: number): HTMLElement => {
    const name = row.file.relativePath.slice(row.file.relativePath.lastIndexOf('/') + 1)
    return h(
      'div',
      {
        class: `command-palette__row${index === selection ? ' command-palette__row--selected' : ''}`,
        onMouseenter: () => {
          if (selection === index) return
          selection = index
          render()
        },
        onClick: () => activate(row),
      },
      h('i', { class: `codicon codicon-${iconFor(row.file.relativePath)} command-palette__row-icon` }),
      h(
        'div',
        { class: 'command-palette__row-text' },
        h('div', { class: 'command-palette__row-title' }, name),
        h('div', { class: 'command-palette__row-subtitle' }, row.file.relativePath),
      ),
    )
  }

  const render = (): void => {
    const current = currentResults()
    const list = rows(current)
    if (list.length === 0) {
      rowEls = []
      resultsEl.replaceChildren(
        h(
          'div',
          { class: 'command-palette__empty' },
          query.trim() === ''
            ? 'No commands yet — add one in workspaces.json. Start typing to search files, too.'
            : 'No matching commands or files.',
        ),
      )
      return
    }
    const children: HTMLElement[] = []
    const built: HTMLElement[] = []
    // The flat row list, built once — a row index lines up with `selection` and with the section
    // headers, exactly as `CommandPaletteView.rows(from:)`/`header(before:in:)` do.
    list.forEach((row, index) => {
      if (index === 0 && current.commands.length > 0) {
        children.push(h('div', { class: 'command-palette__header' }, 'Commands'))
      } else if (index === current.commands.length && current.files.length > 0) {
        children.push(h('div', { class: 'command-palette__header' }, 'Files'))
      }
      const rowEl = row.kind === 'command' ? commandRow(row, index) : fileRow(row, index)
      children.push(rowEl)
      built.push(rowEl)
    })
    rowEls = built
    resultsEl.replaceChildren(...children)
  }

  const onFieldKeydown = (event: Event): void => {
    if (!(event instanceof KeyboardEvent)) return
    if (event.key === 'Enter') {
      event.preventDefault()
      activateSelection()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      close()
    } else if (event.key === 'ArrowDown') {
      event.preventDefault()
      move(1)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      move(-1)
    }
  }

  const fieldEl = h('input', {
    class: 'command-palette__field',
    type: 'text',
    placeholder: 'Search commands & files',
    onInput: () => {
      query = fieldEl.value
      selection = 0
      render()
    },
    onKeydown: onFieldKeydown,
  })
  const resultsEl = h('div', { class: 'command-palette__results', style: `max-height: ${MAX_RESULTS_HEIGHT_PX}px` })
  const panelEl = h(
    'div',
    { class: 'command-palette__panel' },
    h(
      'div',
      { class: 'command-palette__search' },
      h('i', { class: 'codicon codicon-search command-palette__search-icon' }),
      fieldEl,
    ),
    resultsEl,
  )
  const el = h('div', { class: 'command-palette', role: 'dialog', 'aria-label': 'Command Palette' }, panelEl)

  const onOutside = (event: Event): void => {
    if (event.target instanceof Node && !panelEl.contains(event.target)) close()
  }
  document.addEventListener('mousedown', onOutside, true)

  render()
  document.body.append(el)
  fieldEl.focus()

  // Files are enumerated lazily on each open and cached for that one opening — typing re-filters
  // this array in memory, it never re-fetches.
  void window.stewardx.files
    .enumerate(workspace.id)
    .catch((): PaletteFileMatch[] => [])
    .then((matches) => {
      if (closed) return
      files = matches
      render()
    })

  return close
}
