import { h } from './dom.ts'
import { clampSidebarWidth, SIDEBAR_DEFAULT_PX } from '../shared/sidebarWidth.ts'

export interface SidebarResizer {
  readonly el: HTMLElement
  /**
   * For the persisted width, which arrives after the layout is built. A no-op once the handle has
   * committed a width of its own: a drag inside that round trip is already on its way to disk, and
   * letting the older answer win would put the screen and the file out of step until the next
   * launch (`workspaceColumns.ts` guards its ratios the same way).
   */
  setWidth(px: number): void
}

/**
 * The handle between the sidebar and the panes. `SplitterView` divides its two children by a
 * ratio, which is wrong here: a sidebar keeps the width it was given when the window is resized.
 * So this one writes a px width to `--sidebar-width` on the layout instead. A double-click
 * returns to the default.
 */
export function sidebarResizer(layout: HTMLElement, onCommit: (px: number) => void): SidebarResizer {
  let width = SIDEBAR_DEFAULT_PX
  let dragging = false
  let widthAtPointerDown = 0
  let committed = false

  const apply = (px: number): void => {
    width = clampSidebarWidth(px)
    layout.style.setProperty('--sidebar-width', `${width}px`)
  }

  const commit = (): void => {
    committed = true
    onCommit(width)
  }

  const el = h('div', {
    class: 'sidebar-resizer',
    role: 'separator',
    'aria-orientation': 'vertical',
    onPointerdown: ((event: PointerEvent) => {
      dragging = true
      widthAtPointerDown = width
      el.setPointerCapture(event.pointerId)
      event.preventDefault()
    }) as EventListener,
    onPointermove: ((event: PointerEvent) => {
      if (dragging) apply(event.clientX - layout.getBoundingClientRect().left)
    }) as EventListener,
    onDblclick: (() => {
      apply(SIDEBAR_DEFAULT_PX)
      commit()
    }) as EventListener,
  })

  // A press that moves nothing commits nothing, as the splitter's drag does. And nothing here
  // releases the capture: both `pointerup` and `pointercancel` release it implicitly, and
  // `releasePointerCapture` on a pointer the UA has already dropped throws `NotFoundError` — which,
  // called before the commit, would cost a cancelled drag its width.
  const endDrag = (): void => {
    if (!dragging) return
    dragging = false
    if (width !== widthAtPointerDown) commit()
  }
  el.addEventListener('pointerup', endDrag as EventListener)
  el.addEventListener('pointercancel', endDrag as EventListener)

  apply(width)
  return {
    el,
    setWidth: (px: number) => {
      if (!committed) apply(px)
    },
  }
}
