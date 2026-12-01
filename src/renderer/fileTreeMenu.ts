import { h, onlyMouse } from './dom.ts'
import { clampToViewport, mountOverlay } from './overlay.ts'

/** No ported constants — the Swift app's context menu is a native `Menu`, sized by AppKit. These match `fileTree.css`'s `.file-tree-menu` rule closely enough to keep a menu opened near an edge on screen. */
const MENU_WIDTH_PX = 220
const MENU_ITEM_HEIGHT_PX = 28
const MENU_PADDING_PX = 12

export interface MenuItem {
  readonly label: string
  /** Handed the click that picked the item, so an item that opens a second menu can position it. */
  readonly run: (event: MouseEvent) => void
  /** Greyed out and inert — present in the menu, not clickable. Defaults to enabled. */
  readonly disabled?: boolean
  /** A radio mark, for a menu that shows which of several values is the current one. */
  readonly checked?: boolean
  /** Drawn in the danger colour: an item that takes the row away. */
  readonly danger?: boolean
}

/** A divider line. The Swift app's menus group their items with `Divider()`; this is that, as a value. */
export type MenuEntry = MenuItem | 'separator'

/** The menu's estimated box, rather than measuring the real one after layout, so the math is the
 * same in a test as in the app. */
function clampMenuToViewport(x: number, y: number, itemCount: number): { left: number; top: number } {
  return clampToViewport(x, y, MENU_WIDTH_PX, itemCount * MENU_ITEM_HEIGHT_PX + MENU_PADDING_PX)
}

function itemElement(item: MenuItem, close: () => void): HTMLElement {
  return h(
    'div',
    {
      class: `file-tree-menu__item${item.disabled === true ? ' file-tree-menu__item--disabled' : ''}${item.danger === true ? ' file-tree-menu__item--danger' : ''}`,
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
    item.checked === true ? h('i', { class: 'codicon codicon-check file-tree-menu__check', 'aria-hidden': 'true' }) : null,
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
  const { left, top } = clampMenuToViewport(event.clientX, event.clientY, entries.length)
  const menuEl: HTMLElement = h(
    'div',
    { class: 'file-tree-menu', role: 'menu', style: `left: ${left}px; top: ${top}px` },
    ...entries.map((entry) =>
      entry === 'separator'
        ? h('div', { class: 'file-tree-menu__separator', role: 'separator' })
        : itemElement(entry, () => close()),
    ),
  )
  const close = mountOverlay(menuEl)
  return close
}
