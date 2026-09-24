/**
 * The one owner of the positioned-overlay machine: clamp to viewport, close on an outside mousedown or Escape,
 * an idempotent close. Escape always closes from the document, not just from an input that still has focus.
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

/**
 * Every live Escape handler, in registration order. One shared document listener walks it, top down;
 * each handler used to add a capture listener of its own, and **every one of them ran on a single
 * keydown**.
 *
 * That was not a theoretical stack. `Delete…` exists only in the archived modal, and a failed
 * `git worktree remove` reports into the sidebar's worktree alert, which is z-1300 against the
 * modal's z-1100 — so the error lands over the modal, and one Escape dismissed the message and
 * closed the list under it. A per-pairing guard would need the modal to know the sidebar's alert is
 * up, a question no component can answer today; last-registered-wins needs no guard at any call
 * site. Every test of this rule points here rather than restating it.
 *
 * **Registration order is not screen order, and nothing here makes it so.** The last handler
 * registered is merely the last, and an overlay mounted under a higher-z scrim would still take the
 * key. Each such pairing has to be closed where it is created: the one this app can produce today
 * — View ▸ Show Archived Worktrees while that alert is up — is refused at its own call site in
 * `main.ts`, rather than mounting a modal the user cannot see.
 */
const escapeHandlers: Array<{ readonly close: () => void; readonly shouldClose: () => boolean }> = []

/**
 * The top-most handler that will take the key runs, and nothing under it does. A handler that
 * *declines* (`shouldClose` false) passes Escape down rather than swallowing it — which is what
 * `settingsPrompt.ts` depends on: `mountOverlay` registers its gated-off handler **after** the
 * prompt's own, so the gated one is on top, and the prompt's handler under it is the one that has to
 * run. Stopping dead at a declining top would leave Escape doing nothing there.
 */
function dispatchEscape(event: Event): void {
  if (!(event instanceof KeyboardEvent) || event.key !== 'Escape') return
  for (let index = escapeHandlers.length - 1; index >= 0; index -= 1) {
    const handler = escapeHandlers[index]!
    if (!handler.shouldClose()) continue
    handler.close()
    return
  }
}

/** Closes on Escape from anywhere in the document, unless something registered later is still up.
 * `shouldClose` lets a handler decline the key and leave it to whatever is under it
 * (`settingsPrompt.ts`'s command editor). Capture still runs outside-in and nothing is stopped, so a
 * focused field's own handler is unaffected. Unregistering is idempotent and removes this handler
 * from wherever in the stack it sits, so one torn down out of order strands nothing under it. */
export function onDocumentEscape(close: () => void, shouldClose: () => boolean = () => true): () => void {
  const handler = { close, shouldClose }
  if (escapeHandlers.length === 0) document.addEventListener('keydown', dispatchEscape, true)
  escapeHandlers.push(handler)
  return () => {
    const index = escapeHandlers.indexOf(handler)
    if (index === -1) return
    escapeHandlers.splice(index, 1)
    if (escapeHandlers.length === 0) document.removeEventListener('keydown', dispatchEscape, true)
  }
}

/** Closes on an outside mousedown. `shouldClose` mirrors `onDocumentEscape`'s — a data-entry modal
 * (`newWorktreeSheet.ts`'s Prompt tab) can decline while it holds something a stray click shouldn't
 * throw away, without losing the outside-click close for every other case. */
function onOutsideMousedown(boundary: HTMLElement, close: () => void, shouldClose: () => boolean = () => true): () => void {
  const onMousedown = (event: Event): void => {
    if (event.target instanceof Node && !boundary.contains(event.target) && shouldClose()) close()
  }
  document.addEventListener('mousedown', onMousedown, true)
  return () => document.removeEventListener('mousedown', onMousedown, true)
}

export interface MountOverlayOptions {
  /** What outside-mousedown-close tests against. Defaults to `el` — pass the inner panel when `el` is a
   * full-screen backdrop (`commandPalette.ts`, `namePrompt.ts`, `settingsPrompt.ts`), so a backdrop click closes. */
  readonly boundary?: HTMLElement
  /** See `onDocumentEscape`. */
  readonly shouldCloseOnEscape?: () => boolean
  /** Gates an outside-mousedown close the same way `shouldCloseOnEscape` gates Escape — defaults to
   * always closing. A modal holding unsaved, hard-to-retype input (typed or file-loaded text, not a
   * quick pick) can return `false` while that's non-empty, so a stray click outside the panel can't
   * discard it; Escape and an explicit Cancel are unaffected. */
  readonly shouldCloseOnOutsideClick?: () => boolean
  /** Called once, after `el` is removed, however the overlay closed. */
  readonly onClose?: () => void
}

/** Appends `el` to the document and wires the shared half of every positioned overlay. Returns an idempotent
 * closer a caller can call freely on teardown. Positioning is the caller's — clamp a menu with
 * `clampToViewport`, or centre a panel inside a full-window scrim and pass the panel as `boundary`. */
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
  const unbindOutside = onOutsideMousedown(options.boundary ?? el, close, options.shouldCloseOnOutsideClick)
  const unbindEscape = onDocumentEscape(close, options.shouldCloseOnEscape)
  document.body.append(el)
  return close
}
