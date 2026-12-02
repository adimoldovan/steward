import { workspaceResults, type WorkspaceMatch } from '../shared/commandPalette.ts'
import type { Workspace } from '../shared/workspace.ts'
import { h } from './dom.ts'
import { mountOverlay } from './overlay.ts'

const MAX_RESULTS_HEIGHT_PX = 360
const SELECTED_ROW_CLASS = 'command-palette__row--selected'

interface Row extends WorkspaceMatch {
  parked: boolean
  worktree: boolean
}

export interface WorkspaceSwitcherOptions {
  readonly onOpen: (id: string) => void
  /** Fires once, however the switcher closed. */
  readonly onClose: () => void
}

function toRows(workspaces: readonly Workspace[]): Row[] {
  const byID = new Map(workspaces.map((workspace) => [workspace.id, workspace]))
  return workspaces.map((workspace) => {
    const parent = workspace.parentID === null ? undefined : byID.get(workspace.parentID)
    return {
      id: workspace.id,
      name: workspace.name,
      detail: parent?.name ?? workspace.path,
      parked: workspace.parked || parent?.parked === true,
      worktree: parent !== undefined,
    }
  })
}

/**
 * ⌘O: every workspace the sidebar can show, the filter's hidden ones too, searched by name. Built
 * on `commandPalette.ts`'s look and keys; thrown away on close.
 */
export function openWorkspaceSwitcher(workspaces: readonly Workspace[], options: WorkspaceSwitcherOptions): () => void {
  const all = toRows(workspaces)
  let list = all
  let selection = 0
  let rowEls: HTMLElement[] = []

  const activate = (row: Row | undefined): void => {
    if (row === undefined) return
    close()
    options.onOpen(row.id)
  }

  const selectRow = (index: number): void => {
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

  /** Arrow keys only: a hover that scrolled would put the pointer on the next row, and select that one. */
  const move = (index: number): void => {
    selectRow(index)
    rowEls[index]?.scrollIntoView({ block: 'nearest' })
  }

  const render = (): void => {
    resultsEl.hidden = list.length === 0
    emptyEl.hidden = list.length > 0
    fieldEl.setAttribute('aria-expanded', String(list.length > 0))
    if (list.length === 0) {
      rowEls = []
      resultsEl.replaceChildren()
      emptyEl.textContent = fieldEl.value.trim() === '' ? 'No workspaces.' : 'No matching workspaces.'
      markActive()
      return
    }
    rowEls = list.map((row, index) => {
      const id = crypto.randomUUID()
      return h(
        'div',
        {
          class: `command-palette__row${index === selection ? ' ' + SELECTED_ROW_CLASS : ''}`,
          id,
          role: 'option',
          'aria-labelledby': `${id}-title`,
          'aria-describedby': row.parked ? `${id}-subtitle ${id}-parked` : `${id}-subtitle`,
          'aria-selected': String(index === selection),
          onMouseenter: () => selectRow(index),
          onClick: () => activate(row),
        },
        h('i', { class: `codicon ${row.worktree ? 'codicon-git-branch' : 'codicon-repo'} command-palette__row-icon` }),
        h(
          'div',
          { class: 'command-palette__row-text' },
          h('div', { class: 'command-palette__row-title', id: `${id}-title` }, row.name),
          h('div', { class: 'command-palette__row-subtitle', id: `${id}-subtitle` }, row.detail),
        ),
        row.parked ? h('div', { class: 'command-palette__row-shortcut', id: `${id}-parked` }, 'Parked') : null,
      )
    })
    resultsEl.replaceChildren(...rowEls)
    markActive()
  }

  const resultsID = crypto.randomUUID()
  const fieldEl = h('input', {
    class: 'command-palette__field',
    type: 'text',
    placeholder: 'Open workspace',
    'aria-label': 'Open workspace',
    role: 'combobox',
    'aria-controls': resultsID,
    'aria-autocomplete': 'list',
    onInput: () => {
      list = workspaceResults(fieldEl.value, all)
      selection = 0
      render()
    },
    onKeydown: (event: Event) => {
      if (!(event instanceof KeyboardEvent)) return
      if (event.key === 'Enter') activate(list[selection])
      else if (event.key === 'ArrowDown' && selection < list.length - 1) move(selection + 1)
      else if (event.key === 'ArrowUp' && selection > 0) move(selection - 1)
      else return
      event.preventDefault()
    },
  })
  const resultsEl = h('div', { id: resultsID, class: 'command-palette__results', role: 'listbox', 'aria-label': 'Workspaces', style: `max-height: ${MAX_RESULTS_HEIGHT_PX}px` })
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
  const el = h(
    'div',
    { class: 'command-palette workspace-switcher', role: 'dialog', 'aria-label': 'Open Workspace' },
    panelEl,
  )
  const close = mountOverlay(el, { boundary: panelEl, onClose: options.onClose })

  render()
  fieldEl.focus()
  return close
}
