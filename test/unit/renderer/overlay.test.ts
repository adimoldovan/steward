import { afterEach, describe, expect, it, vi } from 'vitest'
import { onDocumentEscape } from '../../../src/renderer/overlay.ts'

/** Every disposer a test opened, run in `afterEach` whether or not the test got that far — a handler
 *  left in the shared stack would sit on top of the next test's and swallow its Escape. */
const unbind: Array<() => void> = []

function escape(): void {
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
}

function register(close: () => void, shouldClose?: () => boolean): () => void {
  const dispose = shouldClose === undefined ? onDocumentEscape(close) : onDocumentEscape(close, shouldClose)
  unbind.push(dispose)
  return dispose
}

afterEach(() => {
  for (const dispose of unbind.splice(0)) dispose()
})

// P6-R44. Why the stack exists, and what it does not claim, is in `overlay.ts`'s own comment.
describe('onDocumentEscape', () => {
  it('runs only the last handler registered, not every one of them', () => {
    const under = vi.fn()
    const over = vi.fn()
    register(under)
    register(over)

    escape()

    expect(over).toHaveBeenCalledTimes(1)
    expect(under).not.toHaveBeenCalled()
  })

  it('hands the key back to the one underneath once the top unregisters', () => {
    const under = vi.fn()
    const over = vi.fn()
    register(under)
    const disposeOver = register(over)

    disposeOver()
    escape()

    expect(under).toHaveBeenCalledTimes(1)
    expect(over).not.toHaveBeenCalled()
  })

  // Out-of-order teardown is the ordinary case, not a corner: `mountOverlay` registers an
  // outside-click closer and an Escape closer, and a view can dispose its own handler while another
  // component's is still up.
  it('removes a handler from the middle of the stack without stranding the ones under it', () => {
    const bottom = vi.fn()
    const middle = vi.fn()
    const top = vi.fn()
    register(bottom)
    const disposeMiddle = register(middle)
    const disposeTop = register(top)

    disposeMiddle()
    escape()
    expect(top).toHaveBeenCalledTimes(1)

    disposeTop()
    escape()

    expect(bottom).toHaveBeenCalledTimes(1)
    expect(middle).not.toHaveBeenCalled()
  })

  // The middle of three is the one index a swap-remove and a splice agree on, so the case above
  // cannot tell them apart. Removing the **bottom** separates them: a swap-remove would drop the top
  // into the vacated slot and leave the survivors in the wrong order, so the *middle* handler would
  // answer the first Escape instead of the top one.
  it('keeps the survivors in registration order when the bottom of the stack is removed', () => {
    const bottom = vi.fn()
    const middle = vi.fn()
    const top = vi.fn()
    const disposeBottom = register(bottom)
    register(middle)
    const disposeTop = register(top)

    disposeBottom()
    escape()
    expect(top).toHaveBeenCalledTimes(1)
    expect(middle).not.toHaveBeenCalled()

    disposeTop()
    escape()

    expect(middle).toHaveBeenCalledTimes(1)
    expect(bottom).not.toHaveBeenCalled()
  })

  it('is idempotent: a disposer called twice does not remove someone else', () => {
    const under = vi.fn()
    const over = vi.fn()
    register(under)
    const disposeOver = register(over)

    disposeOver()
    disposeOver()
    escape()

    expect(under).toHaveBeenCalledTimes(1)
  })

  // What `settingsPrompt.ts` depends on: `mountOverlay` registers its gated-off handler *after* the
  // prompt's own, so the gated one is on top and the prompt's handler underneath is the one that has
  // to run. A top-of-stack rule that stopped dead at a declining handler would leave Escape doing
  // nothing in the settings prompt.
  it('passes the key down when the top handler declines it', () => {
    const under = vi.fn()
    const declining = vi.fn()
    register(under)
    register(declining, () => false)

    escape()

    expect(under).toHaveBeenCalledTimes(1)
    expect(declining).not.toHaveBeenCalled()
  })

  it('ignores a key that is not Escape', () => {
    const close = vi.fn()
    register(close)

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))

    expect(close).not.toHaveBeenCalled()
  })

  it('does nothing once every handler has unregistered', () => {
    const close = vi.fn()
    register(close)()

    escape()

    expect(close).not.toHaveBeenCalled()
  })
})
