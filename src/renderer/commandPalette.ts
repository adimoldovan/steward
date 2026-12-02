import { display as shortcutDisplay, parsedShortcut } from '../shared/commandShortcut.ts'
import { fileName, results as paletteResults, type PaletteFileMatch, type PaletteResults } from '../shared/commandPalette.ts'
import { iconClasses } from '../shared/fileTree.ts'
import { commandList, type Workspace, type WorkspaceCommand } from '../shared/workspace.ts'
import { h } from './dom.ts'
import { mountOverlay } from './overlay.ts'

/** Matches `resultsHeight`'s cap in `CommandPaletteView.swift` (`maxResultsHeight`). */
const MAX_RESULTS_HEIGHT_PX = 360
const SELECTED_ROW_CLASS = 'command-palette__row--selected'

type Row = { kind: 'command'; command: WorkspaceCommand } | { kind: 'file'; file: PaletteFileMatch }

export interface CommandPaletteOptions {
  /** Open and pin a file — the same path as the file browser's double-click. */
  readonly onOpenFile: (path: string) => void
  /** Run a workspace command in its own tab — `WorkspacePanesView.runCommand`. */
  readonly onRunCommand: (command: WorkspaceCommand) => void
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

/**
 * ⌘K's command palette: the workspace's custom commands, and — once the query is
 * non-empty — its files, matched and ranked by `results()`.
 *
 * Follows `namePrompt.ts`/`fileTreeMenu.ts`'s overlay shape: a function that mounts one element
 * and returns an idempotent closer, not a `View`. Nothing owns it past one opening — it is built
 * fresh by the ⌘K toggle in `main.ts` and thrown away on close.
 */
export function openCommandPalette(workspace: Workspace, options: CommandPaletteOptions): () => void {
  let closed = false
  let query = ''
  let selection = 0
  let files: PaletteFileMatch[] = []
  /** The row elements `render` last built, in row order — headers excluded, so this indexes exactly
   * like `selection` does (`rows()`'s flat list), unlike `resultsEl.children`. */
  let rowEls: HTMLElement[] = []

  const currentResults = (): PaletteResults => paletteResults(query, commandList(workspace), files)

  const activate = (row: Row): void => {
    if (row.kind === 'command') options.onRunCommand(row.command)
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

  /** Hover-to-select patches just the previous and new row's class — a mouse sweeping across the
   * list must not rebuild it on every row, the way arrow-key navigation's `move()` does. */
  const selectRow = (index: number): void => {
    if (selection === index) return
    rowEls[selection]?.classList.remove(SELECTED_ROW_CLASS)
    rowEls[selection]?.setAttribute('aria-selected', 'false')
    selection = index
    rowEls[index]?.classList.add(SELECTED_ROW_CLASS)
    rowEls[index]?.setAttribute('aria-selected', 'true')
    markActive()
  }

  /** Focus stays in the field, so this is how a screen reader learns which row the arrows reached. */
  const markActive = (): void => {
    const active = rowEls[selection]
    if (active === undefined) fieldEl.removeAttribute('aria-activedescendant')
    else fieldEl.setAttribute('aria-activedescendant', active.id)
  }

  const commandRow = (row: Row & { kind: 'command' }, index: number): HTMLElement => {
    const shortcut = parsedShortcut(row.command)
    const id = crypto.randomUUID()
    return h(
      'div',
      {
        class: `command-palette__row${index === selection ? ' ' + SELECTED_ROW_CLASS : ''}`,
        id,
        role: 'option',
        'aria-labelledby': `${id}-title`,
        'aria-describedby': `${id}-subtitle`,
        'aria-selected': String(index === selection),
        onMouseenter: () => selectRow(index),
        onClick: () => activate(row),
      },
      h('i', { class: 'codicon codicon-terminal command-palette__row-icon' }),
      h(
        'div',
        { class: 'command-palette__row-text' },
        h('div', { class: 'command-palette__row-title', id: `${id}-title` }, row.command.name),
        h('div', { class: 'command-palette__row-subtitle', id: `${id}-subtitle` }, row.command.command),
      ),
      shortcut === null ? null : h('div', { class: 'command-palette__row-shortcut' }, shortcutDisplay(shortcut)),
    )
  }

  const fileRow = (row: Row & { kind: 'file' }, index: number): HTMLElement => {
    const name = fileName(row.file)
    const id = crypto.randomUUID()
    return h(
      'div',
      {
        class: `command-palette__row${index === selection ? ' ' + SELECTED_ROW_CLASS : ''}`,
        id,
        role: 'option',
        'aria-labelledby': `${id}-title`,
        'aria-describedby': `${id}-subtitle`,
        'aria-selected': String(index === selection),
        onMouseenter: () => selectRow(index),
        onClick: () => activate(row),
      },
      h('i', { class: iconClasses(row.file.relativePath, false, 'command-palette__row-icon') }),
      h(
        'div',
        { class: 'command-palette__row-text' },
        h('div', { class: 'command-palette__row-title', id: `${id}-title` }, name),
        h('div', { class: 'command-palette__row-subtitle', id: `${id}-subtitle` }, row.file.relativePath),
      ),
    )
  }

  const render = (): void => {
    const current = currentResults()
    const list = rows(current)
    resultsEl.hidden = list.length === 0
    emptyEl.hidden = list.length > 0
    fieldEl.setAttribute('aria-expanded', String(list.length > 0))
    if (list.length === 0) {
      rowEls = []
      resultsEl.replaceChildren()
      emptyEl.textContent =
        query.trim() === '' ? 'No commands — add one with +. Start typing to search files, too.' : 'No matching commands or files.'
      markActive()
      return
    }
    const children: HTMLElement[] = []
    const built: HTMLElement[] = []
    let section: HTMLElement | null = null
    // The flat row list, built once — a row index lines up with `selection` and with the section
    // headers, exactly as `CommandPaletteView.rows(from:)`/`header(before:in:)` do.
    list.forEach((row, index) => {
      const title = index === 0 && current.commands.length > 0 ? 'Commands' : index === current.commands.length && current.files.length > 0 ? 'Files' : null
      if (title !== null) {
        section = h('div', { role: 'group', 'aria-label': title }, h('div', { class: 'command-palette__header', 'aria-hidden': 'true' }, title))
        children.push(section)
      }
      const rowEl = row.kind === 'command' ? commandRow(row, index) : fileRow(row, index)
      if (section === null) children.push(rowEl)
      else section.append(rowEl)
      built.push(rowEl)
    })
    rowEls = built
    resultsEl.replaceChildren(...children)
    markActive()
  }

  const onFieldKeydown = (event: Event): void => {
    if (!(event instanceof KeyboardEvent)) return
    if (event.key === 'Enter') {
      event.preventDefault()
      activateSelection()
    } else if (event.key === 'ArrowDown') {
      event.preventDefault()
      move(1)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      move(-1)
    }
  }

  const resultsID = crypto.randomUUID()
  const fieldEl = h('input', {
    class: 'command-palette__field',
    type: 'text',
    placeholder: 'Search commands & files',
    'aria-label': 'Search commands & files',
    role: 'combobox',
    'aria-controls': resultsID,
    'aria-autocomplete': 'list',
    onInput: () => {
      query = fieldEl.value
      selection = 0
      render()
    },
    onKeydown: onFieldKeydown,
  })
  const resultsEl = h('div', { id: resultsID, class: 'command-palette__results', role: 'listbox', 'aria-label': 'Results', style: `max-height: ${MAX_RESULTS_HEIGHT_PX}px` })
  const emptyEl = h('div', { class: 'command-palette__empty' })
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
    emptyEl,
  )
  const el = h('div', { class: 'command-palette', role: 'dialog', 'aria-label': 'Command Palette' }, panelEl)

  const close = mountOverlay(el, {
    boundary: panelEl,
    onClose: () => {
      closed = true
      options.onClose()
    },
  })

  render()
  fieldEl.focus()

  // Files are enumerated lazily on each open and cached for that one opening — typing re-filters
  // this array in memory, it never re-fetches.
  void window.steward.files
    .enumerate(workspace.id)
    .catch((): PaletteFileMatch[] => [])
    .then((matches) => {
      if (closed) return
      files = matches
      render()
    })

  return close
}
