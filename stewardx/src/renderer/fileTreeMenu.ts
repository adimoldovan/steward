import { h, onlyMouse } from './dom.ts'

/** No ported constants — Steward's context menu is a native `Menu`, sized by AppKit. These match `fileTree.css`'s `.file-tree-menu` rule closely enough to keep a menu opened near an edge on screen. */
const MENU_WIDTH_PX = 180
const MENU_ITEM_HEIGHT_PX = 24
const MENU_PADDING_PX = 8

export interface MenuItem {
  readonly label: string
  /** Handed the click that picked the item, so an item that opens a second menu can position it. */
  readonly run: (event: MouseEvent) => void
  /** Greyed out and inert — present in the menu, not clickable. Defaults to enabled. */
  readonly disabled?: boolean
  /** A radio mark, for a menu that shows which of several values is the current one. */
  readonly checked?: boolean
}

/** A divider line. Steward's menus group their items with `Divider()`; this is that, as a value. */
export type MenuEntry = MenuItem | 'separator'

/** Keeps the menu's estimated box on screen rather than measuring the real one after layout, so the math is the same in a test as in the app. */
function clampToViewport(x: number, y: number, itemCount: number): { left: number; top: number } {
  const width = MENU_WIDTH_PX
  const height = itemCount * MENU_ITEM_HEIGHT_PX + MENU_PADDING_PX
  return {
    left: Math.max(0, Math.min(x, window.innerWidth - width)),
    top: Math.max(0, Math.min(y, window.innerHeight - height)),
  }
}

function itemElement(item: MenuItem, close: () => void): HTMLElement {
  return h(
    'div',
    {
      class: `file-tree-menu__item${item.disabled === true ? ' file-tree-menu__item--disabled' : ''}`,
      role: 'menuitem',
      tabindex: item.disabled === true ? -1 : 0,
      'aria-disabled': item.disabled === true ? 'true' : undefined,
      'aria-checked': item.checked === undefined ? undefined : String(item.checked),
      onClick:
        item.disabled === true
          ? null
          : onlyMouse((event) => {
              item.run(event)
              close()
            }),
    },
    item.checked === true ? h('i', { class: 'codicon codicon-check file-tree-menu__check' }) : null,
    item.label,
  )
}

/**
 * Opens a small positioned menu at `event`'s location, clamped to the viewport, closed by an
 * outside click, Escape, or picking an item. Returns a closer — idempotent, so the caller can call
 * it freely on teardown without checking whether the menu is still open.
 */
export function openContextMenu(event: MouseEvent, entries: readonly MenuEntry[]): () => void {
  event.preventDefault()
  const { left, top } = clampToViewport(event.clientX, event.clientY, entries.length)
  let closed = false
  const close = (): void => {
    if (closed) return
    closed = true
    menuEl.remove()
    document.removeEventListener('mousedown', onOutside, true)
    document.removeEventListener('keydown', onKey, true)
  }
  const menuEl = h(
    'div',
    { class: 'file-tree-menu', role: 'menu', style: `left: ${left}px; top: ${top}px` },
    ...entries.map((entry) =>
      entry === 'separator'
        ? h('div', { class: 'file-tree-menu__separator', role: 'separator' })
        : itemElement(entry, close),
    ),
  )
  document.body.append(menuEl)
  const onOutside = (mouseEvent: Event): void => {
    if (mouseEvent.target instanceof Node && !menuEl.contains(mouseEvent.target)) close()
  }
  const onKey = (keyEvent: Event): void => {
    if (keyEvent instanceof KeyboardEvent && keyEvent.key === 'Escape') close()
  }
  document.addEventListener('mousedown', onOutside, true)
  document.addEventListener('keydown', onKey, true)
  return close
}
