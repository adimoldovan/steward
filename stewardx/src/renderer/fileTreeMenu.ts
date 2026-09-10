import { h, onlyMouse } from './dom.ts'

/** No ported constants — Steward's context menu is a native `Menu`, sized by AppKit. These match `fileTree.css`'s `.file-tree-menu` rule closely enough to keep a menu opened near an edge on screen. */
const MENU_WIDTH_PX = 180
const MENU_ITEM_HEIGHT_PX = 24
const MENU_PADDING_PX = 8

export interface MenuItem {
  readonly label: string
  readonly run: () => void
  /** Greyed out and inert — present in the menu, not clickable. Defaults to enabled. */
  readonly disabled?: boolean
}

/** Keeps the menu's estimated box on screen rather than measuring the real one after layout, so the math is the same in a test as in the app. */
function clampToViewport(x: number, y: number, itemCount: number): { left: number; top: number } {
  const width = MENU_WIDTH_PX
  const height = itemCount * MENU_ITEM_HEIGHT_PX + MENU_PADDING_PX
  return {
    left: Math.max(0, Math.min(x, window.innerWidth - width)),
    top: Math.max(0, Math.min(y, window.innerHeight - height)),
  }
}

/**
 * Opens a small positioned menu at `event`'s location, clamped to the viewport, closed by an
 * outside click, Escape, or picking an item. Returns a closer — idempotent, so the caller can call
 * it freely on teardown without checking whether the menu is still open.
 */
export function openContextMenu(event: MouseEvent, items: readonly MenuItem[]): () => void {
  event.preventDefault()
  const { left, top } = clampToViewport(event.clientX, event.clientY, items.length)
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
    ...items.map((item) =>
      h(
        'div',
        {
          class: `file-tree-menu__item${item.disabled === true ? ' file-tree-menu__item--disabled' : ''}`,
          role: 'menuitem',
          tabindex: item.disabled === true ? -1 : 0,
          'aria-disabled': item.disabled === true ? 'true' : undefined,
          onClick:
            item.disabled === true
              ? null
              : onlyMouse(() => {
                  item.run()
                  close()
                }),
        },
        item.label,
      ),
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
