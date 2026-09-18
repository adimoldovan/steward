/** However far a panel is dragged, this much of it stays inside the window. */
const KEPT_ON_SCREEN_PX = 64

/** Controls inside a header are the control's to handle, never a drag handle. */
const CONTROLS = 'button, input, textarea, select, a'

/**
 * Lets a centred sheet or modal be moved by its header. The overlay centres the panel itself, so
 * this is an offset on top of that — a transform, not a `left`/`top` — and nothing has to know
 * where the centre was. A double-click on the header drops the offset — back to the middle for a
 * centred sheet, back to its anchor for the settings prompt, which places itself with `left`/`top`.
 *
 * This is not `-webkit-app-region: drag`, which moves the *window*: `.titlebar` uses that one.
 */
export function dragPanelByHeader(panel: HTMLElement, header: HTMLElement): () => void {
  let dragging = false
  let offsetX = 0
  let offsetY = 0
  let grabX = 0
  let grabY = 0

  const apply = (): void => {
    panel.style.transform = offsetX === 0 && offsetY === 0 ? '' : `translate(${offsetX}px, ${offsetY}px)`
  }

  /** The panel's box with the current offset taken back out, so the bounds do not drift as it moves. */
  const untranslated = (): { left: number; top: number; width: number; height: number } => {
    const rect = panel.getBoundingClientRect()
    return { left: rect.left - offsetX, top: rect.top - offsetY, width: rect.width, height: rect.height }
  }

  const onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) return
    if (event.target instanceof Element && event.target.closest(CONTROLS) !== null) return
    dragging = true
    grabX = event.clientX - offsetX
    grabY = event.clientY - offsetY
    header.setPointerCapture(event.pointerId)
    event.preventDefault()
  }

  const onPointerMove = (event: PointerEvent): void => {
    if (!dragging) return
    const box = untranslated()
    const keptX = Math.min(KEPT_ON_SCREEN_PX, box.width)
    const keptY = Math.min(KEPT_ON_SCREEN_PX, box.height)
    // The top edge never goes above the window: a header dragged off the top cannot be grabbed back.
    offsetX = clamp(event.clientX - grabX, keptX - box.left - box.width, window.innerWidth - keptX - box.left)
    offsetY = clamp(event.clientY - grabY, -box.top, window.innerHeight - keptY - box.top)
    apply()
  }

  // No explicit release: `pointerup` and `pointercancel` both release the capture implicitly, and
  // `releasePointerCapture` on a pointer the UA has already dropped throws `NotFoundError`.
  const onPointerUp = (): void => {
    if (!dragging) return
    dragging = false
  }

  const onDoubleClick = (): void => {
    offsetX = 0
    offsetY = 0
    apply()
  }

  header.addEventListener('pointerdown', onPointerDown)
  header.addEventListener('pointermove', onPointerMove)
  header.addEventListener('pointerup', onPointerUp)
  header.addEventListener('pointercancel', onPointerUp)
  header.addEventListener('dblclick', onDoubleClick)

  return () => {
    header.removeEventListener('pointerdown', onPointerDown)
    header.removeEventListener('pointermove', onPointerMove)
    header.removeEventListener('pointerup', onPointerUp)
    header.removeEventListener('pointercancel', onPointerUp)
    header.removeEventListener('dblclick', onDoubleClick)
  }
}

function clamp(value: number, low: number, high: number): number {
  if (low > high) return 0
  return Math.min(Math.max(value, low), high)
}
