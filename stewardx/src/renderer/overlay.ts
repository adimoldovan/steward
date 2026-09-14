/**
 * The one owner of the positioned-overlay machine — clamp to viewport, close on an outside mousedown or Escape,
 * idempotent close — that `fileTreeMenu.ts`, `namePrompt.ts`, `settingsPrompt.ts` and `commandPalette.ts` used to
 * each hand-roll. Escape now always closes from the document, not just from an input that still has focus.
 */

/** Clamps a `width`×`height` box anchored at `(x, y)` into the viewport. */
export function clampToViewport(x: number, y: number, width: number, height: number): { left: number; top: number } {
  return {
    left: Math.max(0, Math.min(x, window.innerWidth - width)),
    top: Math.max(0, Math.min(y, window.innerHeight - height)),
  }
}

/** How many overlays registered here are open — replaces `commandShortcuts.ts`'s old hand-maintained CSS selector,
 * which had already drifted (missed `.file-tree-menu` and the archived-worktrees modal). A counter can't drift. */
let openOverlays = 0

/** Registers one open overlay. Call the returned function exactly once, when it closes. */
export function registerOverlay(): () => void {
  openOverlays += 1
  let unregistered = false
  return () => {
    if (unregistered) return
    unregistered = true
    openOverlays -= 1
  }
}

export function isOverlayOpen(): boolean {
  return openOverlays > 0
}

/** Closes on Escape from anywhere in the document. `shouldClose` lets a nested sub-editor take the key for itself
 * instead (`settingsPrompt.ts`'s command editor): the document listener fires first regardless (capture runs
 * outside-in), but does nothing while `shouldClose` is false, leaving the field's own handler free to run. */
export function onDocumentEscape(close: () => void, shouldClose: () => boolean = () => true): () => void {
  const onKeydown = (event: Event): void => {
    if (event instanceof KeyboardEvent && event.key === 'Escape' && shouldClose()) close()
  }
  document.addEventListener('keydown', onKeydown, true)
  return () => document.removeEventListener('keydown', onKeydown, true)
}

function onOutsideMousedown(boundary: HTMLElement, close: () => void): () => void {
  const onMousedown = (event: Event): void => {
    if (event.target instanceof Node && !boundary.contains(event.target)) close()
  }
  document.addEventListener('mousedown', onMousedown, true)
  return () => document.removeEventListener('mousedown', onMousedown, true)
}

export interface MountOverlayOptions {
  /** What outside-mousedown-close tests against. Defaults to `el` — pass the inner panel when `el` is a
   * full-screen backdrop (`commandPalette.ts`), so a backdrop click closes. */
  readonly boundary?: HTMLElement
  /** See `onDocumentEscape`. */
  readonly shouldCloseOnEscape?: () => boolean
  /** Called once, after `el` is removed, however the overlay closed. */
  readonly onClose?: () => void
}

/** Appends `el` to the document and wires the shared half of every positioned overlay. Returns an idempotent
 * closer a caller can call freely on teardown. Positioning is the caller's — clamp with `clampToViewport`
 * before building `el`. */
export function mountOverlay(el: HTMLElement, options: MountOverlayOptions = {}): () => void {
  let closed = false
  const unregister = registerOverlay()
  const close = (): void => {
    if (closed) return
    closed = true
    unregister()
    el.remove()
    unbindOutside()
    unbindEscape()
    options.onClose?.()
  }
  const unbindOutside = onOutsideMousedown(options.boundary ?? el, close)
  const unbindEscape = onDocumentEscape(close, options.shouldCloseOnEscape)
  document.body.append(el)
  return close
}
