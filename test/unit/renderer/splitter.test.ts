import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clampRatio, tracksTemplate, SplitterView, type SplitterOptions } from '../../../src/renderer/splitter.ts'

const HEIGHT = 600
const DIVIDER = 6
const MIN_RATIO = 120 / (HEIGHT - DIVIDER)

/** happy-dom does no layout, so both the container's geometry and its resizes are injected. */
const resizeCallbacks: Array<() => void> = []

class FakeResizeObserver {
  constructor(private readonly callback: () => void) {}
  observe(): void {
    resizeCallbacks.push(this.callback)
  }
  disconnect(): void {
    const index = resizeCallbacks.indexOf(this.callback)
    if (index !== -1) resizeCallbacks.splice(index, 1)
  }
}

function resizeTo(splitter: SplitterView, height: number): void {
  splitter.el.getBoundingClientRect = () => ({ top: 0, left: 0, height, width: 800 }) as DOMRect
  for (const callback of resizeCallbacks) callback()
}

function mount(
  ratio: number,
  onCommit: (ratio: number) => void = () => {},
  height = HEIGHT,
  options: SplitterOptions = {},
): SplitterView {
  const splitter = new SplitterView(
    document.createElement('div'),
    document.createElement('div'),
    ratio,
    onCommit,
    options,
  )
  document.body.append(splitter.el)
  resizeTo(splitter, height)
  return splitter
}

function divider(splitter: SplitterView): HTMLElement {
  const el = splitter.el.querySelector('.splitter__divider')
  if (!(el instanceof HTMLElement)) throw new Error('no divider')
  el.setPointerCapture = vi.fn()
  el.releasePointerCapture = vi.fn()
  return el
}

function drag(splitter: SplitterView, ...positions: number[]): void {
  const el = divider(splitter)
  el.dispatchEvent(new PointerEvent('pointerdown', { clientY: positions[0], pointerId: 1, bubbles: true }))
  for (const clientY of positions) {
    el.dispatchEvent(new PointerEvent('pointermove', { clientY, pointerId: 1, bubbles: true }))
  }
  el.dispatchEvent(new PointerEvent('pointerup', { clientY: positions.at(-1), pointerId: 1, bubbles: true }))
}

function topFraction(splitter: SplitterView): number {
  const template = splitter.el.style.gridTemplateRows
  const first = template.split(' ')[0] ?? ''
  return Number(first.replace('fr', ''))
}

beforeEach(() => {
  resizeCallbacks.length = 0
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  document.body.replaceChildren()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('tracksTemplate', () => {
  it('maps a ratio onto the two flexible tracks either side of the divider', () => {
    expect(tracksTemplate(0.5)).toBe('0.5fr 6px 0.5fr')
    expect(tracksTemplate(0.25)).toBe('0.25fr 6px 0.75fr')
  })
})

describe('clampRatio', () => {
  it('leaves a ratio that keeps both panes above the minimum alone', () => {
    expect(clampRatio(0.4, HEIGHT)).toBe(0.4)
  })

  it('clamps at the top pane minimum', () => {
    expect(clampRatio(0.01, HEIGHT)).toBeCloseTo(MIN_RATIO, 10)
  })

  it('clamps at the bottom pane minimum', () => {
    expect(clampRatio(0.99, HEIGHT)).toBeCloseTo(1 - MIN_RATIO, 10)
  })

  it('falls back to an even split when the container cannot hold two minimum panes', () => {
    expect(clampRatio(0.2, 200)).toBe(0.5)
    expect(clampRatio(0.2, 0)).toBe(0.5)
    expect(clampRatio(0.2, -50)).toBe(0.5)
  })

  it('falls back to an even split for a ratio that is not a number', () => {
    for (const ratio of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(clampRatio(ratio, 1000, 200, 200)).toBe(0.5)
    }
  })
})

/** The markdown preview's split: 200 px each side, measured on the space the divider leaves. */
describe('clampRatio for the markdown preview split', () => {
  const MIN = 200
  /** A container whose flexible space, divider excluded, is `flexible` px. */
  const clamp = (ratio: number, flexible: number): number => clampRatio(ratio, flexible + DIVIDER, MIN, MIN)

  it('leaves a share that keeps both sides above the minimum alone', () => {
    for (const ratio of [0.5, 0.25, 0.75]) expect(clamp(ratio, 1000)).toBe(ratio)
    expect(clamp(0.9, 401)).toBeCloseTo(1 - 200 / 401, 10)
  })

  it('clamps a share to leave both sides at their minimum', () => {
    expect(clamp(0.05, 1000)).toBeCloseTo(0.2, 10)
    expect(clamp(0.95, 1000)).toBeCloseTo(0.8, 10)
    expect(clamp(-3, 1000)).toBeCloseTo(0.2, 10)
    expect(clamp(4, 1000)).toBeCloseTo(0.8, 10)
  })

  it('honours a share exactly at the minimum', () => {
    expect(clamp(0.2, 1000)).toBeCloseTo(0.2, 10)
    expect(clamp(0.8, 1000)).toBeCloseTo(0.8, 10)
  })

  it('falls back to an even split when both minimums do not fit', () => {
    for (const flexible of [300, 399, 400]) expect(clamp(0.2, flexible)).toBe(0.5)
  })

  it('always has somewhere to drag to once both minimums fit with room to spare', () => {
    for (let flexible = 380; flexible <= 420; flexible++) {
      if (flexible > 2 * MIN) expect(clamp(0.9, flexible)).not.toBe(clamp(0.1, flexible))
      else expect(clamp(0.9, flexible)).toBe(clamp(0.1, flexible))
    }
  })
})

describe('SplitterView', () => {
  it('renders the starting ratio', () => {
    expect(mount(0.3).el.style.gridTemplateRows).toBe('0.3fr 6px 0.7fr')
  })

  it('tracks the pointer during a drag', () => {
    const splitter = mount(0.5)
    drag(splitter, 300, 240)
    // 240 is the divider's centre, so the top pane is 237 of the 594 flexible pixels.
    expect(topFraction(splitter)).toBeCloseTo(237 / (HEIGHT - DIVIDER), 10)
  })

  it('stops at the minimum rather than inverting when dragged past the top', () => {
    const splitter = mount(0.5)
    drag(splitter, 300, -400)
    expect(topFraction(splitter)).toBeCloseTo(MIN_RATIO, 10)
  })

  it('stops at the minimum rather than inverting when dragged past the bottom', () => {
    const splitter = mount(0.5)
    drag(splitter, 300, 1200)
    expect(topFraction(splitter)).toBeCloseTo(1 - MIN_RATIO, 10)
  })

  it('keeps the minimum when the container shrinks under a legal ratio', () => {
    const splitter = mount(0.9, () => {}, 1400)
    expect(topFraction(splitter)).toBe(0.9)

    resizeTo(splitter, 300)
    // the bottom pane is the one at its minimum now, so the top keeps the rest
    expect(topFraction(splitter)).toBeCloseTo(1 - 120 / (300 - DIVIDER), 10)
  })

  it('restores the asked-for ratio when the container grows back', () => {
    const splitter = mount(0.9, () => {}, 1400)
    resizeTo(splitter, 300)
    resizeTo(splitter, 1400)
    expect(topFraction(splitter)).toBe(0.9)
  })

  it('clamps a stored ratio the container cannot honour, without a drag', () => {
    expect(topFraction(mount(0.999))).toBeCloseTo(1 - MIN_RATIO, 10)
  })

  it('applies a ratio that arrives after construction', () => {
    const splitter = mount(0.5)
    splitter.setRatio(0.25)
    expect(splitter.el.style.gridTemplateRows).toBe('0.25fr 6px 0.75fr')
  })

  it('commits the ratio once, on release', () => {
    const onCommit = vi.fn()
    const splitter = mount(0.5, onCommit)
    drag(splitter, 300, 280, 240)
    expect(onCommit.mock.calls).toEqual([[topFraction(splitter)]])
  })

  // The divider binds `pointercancel` to the same handler, and a system gesture can take the
  // pointer mid-drag. By then the UA has released the capture, so `releasePointerCapture` would
  // throw `NotFoundError` — the stub below throws exactly that, which is what makes this a guard
  // against re-adding the call rather than a restatement of the code. Without it, the dragged
  // ratio would be on screen but never written, and the next workspace switch would snap it back.
  it('commits the ratio when the drag is cancelled rather than released', () => {
    const onCommit = vi.fn()
    const splitter = mount(0.5, onCommit)
    const el = splitter.el.querySelector('.splitter__divider')!
    el.releasePointerCapture = vi.fn(() => {
      throw new DOMException('no such pointer', 'NotFoundError')
    })

    el.dispatchEvent(new PointerEvent('pointerdown', { clientY: 300, pointerId: 1, bubbles: true }))
    el.dispatchEvent(new PointerEvent('pointermove', { clientY: 240, pointerId: 1, bubbles: true }))
    el.dispatchEvent(new PointerEvent('pointercancel', { clientY: 240, pointerId: 1, bubbles: true }))

    expect(onCommit.mock.calls).toEqual([[topFraction(splitter)]])

    // The cancel ended the drag, so a bare move must not still be resizing.
    const settled = topFraction(splitter)
    el.dispatchEvent(new PointerEvent('pointermove', { clientY: 100, pointerId: 1, bubbles: true }))
    expect(topFraction(splitter)).toBe(settled)
  })

  it('commits nothing for a press that moves nothing, so a double-click writes only its reset', () => {
    const onCommit = vi.fn()
    const splitter = mount(0.3, onCommit, HEIGHT, { resetRatio: 0.5 })
    const el = divider(splitter)
    for (let press = 0; press < 2; press++) {
      el.dispatchEvent(new PointerEvent('pointerdown', { clientY: 180, pointerId: 1, bubbles: true }))
      el.dispatchEvent(new PointerEvent('pointerup', { clientY: 180, pointerId: 1, bubbles: true }))
    }
    expect(onCommit).not.toHaveBeenCalled()
    el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    expect(onCommit.mock.calls).toEqual([[0.5]])
  })

  it('neither moves nor commits when the container cannot hold both minimums with room to spare', () => {
    // 120 + 120 + the divider: both minimums fit exactly, so there is nowhere to drag to.
    for (const height of [200, 246]) {
      const onCommit = vi.fn()
      const splitter = mount(0.3, onCommit, height)
      expect(splitter.el.style.gridTemplateRows).toBe('0.5fr 6px 0.5fr')
      drag(splitter, height / 2, 10)
      expect(splitter.el.style.gridTemplateRows, `at ${height}px`).toBe('0.5fr 6px 0.5fr')
      expect(onCommit, `at ${height}px`).not.toHaveBeenCalled()
      resizeTo(splitter, HEIGHT)
      expect(topFraction(splitter), `the stored ratio survived at ${height}px`).toBe(0.3)
      splitter.dispose()
    }
  })

  it('ignores pointer movement that is not part of a drag', () => {
    const splitter = mount(0.5)
    divider(splitter).dispatchEvent(new PointerEvent('pointermove', { clientY: 100, pointerId: 1, bubbles: true }))
    expect(splitter.el.style.gridTemplateRows).toBe('0.5fr 6px 0.5fr')
  })

  it('returns to its reset ratio on a double-click, and commits it', () => {
    const onCommit = vi.fn()
    const splitter = mount(0.3, onCommit, HEIGHT, { resetRatio: 0.5 })
    divider(splitter).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    expect(splitter.el.style.gridTemplateRows).toBe('0.5fr 6px 0.5fr')
    expect(onCommit.mock.calls).toEqual([[0.5]])
  })

  it('drags a column split to the pointer and stops at each side\'s minimum', () => {
    const splitter = new SplitterView(document.createElement('div'), document.createElement('div'), 0.35, () => {}, {
      axis: 'columns',
      minStart: 200,
      minEnd: 200,
    })
    document.body.append(splitter.el)
    splitter.el.getBoundingClientRect = () => ({ top: 0, left: 0, height: 600, width: 806 }) as DOMRect
    for (const callback of resizeCallbacks) callback()
    const leftFraction = (): number => Number((splitter.el.style.gridTemplateColumns.split(' ')[0] ?? '').replace('fr', ''))
    expect(leftFraction()).toBe(0.35)
    const dragTo = (clientX: number): void => {
      const el = divider(splitter)
      el.dispatchEvent(new PointerEvent('pointerdown', { clientX: 283, pointerId: 1, bubbles: true }))
      el.dispatchEvent(new PointerEvent('pointermove', { clientX, pointerId: 1, bubbles: true }))
      el.dispatchEvent(new PointerEvent('pointerup', { clientX, pointerId: 1, bubbles: true }))
    }
    dragTo(483)
    expect(leftFraction()).toBeCloseTo(0.6, 10)
    dragTo(-900)
    expect(leftFraction()).toBeCloseTo(0.25, 10)
    dragTo(1900)
    expect(leftFraction()).toBeCloseTo(0.75, 10)
  })

  it('ignores a double-click when it has no reset ratio', () => {
    const onCommit = vi.fn()
    const splitter = mount(0.3, onCommit)
    divider(splitter).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    expect(splitter.el.style.gridTemplateRows).toBe('0.3fr 6px 0.7fr')
    expect(onCommit).not.toHaveBeenCalled()
  })

  it('shows an even split for a stored ratio that is not a number', () => {
    expect(mount(Number.NaN).el.style.gridTemplateRows).toBe('0.5fr 6px 0.5fr')
  })

  // `setEndCollapsed` is what shows and hides a column now that nothing is built or torn down
  // around the file viewer, so the template it writes is the whole of that behaviour: the first
  // child has to take the box, and the ratio the reader dragged has to come back with the column.
  it('gives the whole box to the first child while the end is collapsed, then restores the dragged ratio', () => {
    const onCommit = vi.fn()
    const splitter = mount(0.5, onCommit)
    drag(splitter, 300, 450)
    const dragged = splitter.el.style.gridTemplateRows
    expect(dragged).not.toBe('1fr 0px 0px')

    splitter.setEndCollapsed(true)
    expect(splitter.el.style.gridTemplateRows).toBe('1fr 0px 0px')
    expect(splitter.el.classList.contains('splitter--collapsed')).toBe(true)

    splitter.setEndCollapsed(false)
    expect(splitter.el.style.gridTemplateRows).toBe(dragged)
    expect(splitter.el.classList.contains('splitter--collapsed')).toBe(false)
  })

  it('keeps a ratio set while it is collapsed, and applies it on the way back', () => {
    const splitter = mount(0.5)
    splitter.setEndCollapsed(true)
    splitter.setRatio(0.25)
    expect(splitter.el.style.gridTemplateRows).toBe('1fr 0px 0px')
    splitter.setEndCollapsed(false)
    expect(splitter.el.style.gridTemplateRows).toBe(tracksTemplate(0.25))
  })

  // Pointer capture bypasses hit testing, so the hidden divider would otherwise still be dragged.
  it('drops a drag that is under way when the end collapses, committing nothing', () => {
    const onCommit = vi.fn()
    const splitter = mount(0.5, onCommit)
    const el = divider(splitter)
    el.dispatchEvent(new PointerEvent('pointerdown', { clientY: 300, pointerId: 1, bubbles: true }))
    splitter.setEndCollapsed(true)
    el.dispatchEvent(new PointerEvent('pointermove', { clientY: 450, pointerId: 1, bubbles: true }))
    el.dispatchEvent(new PointerEvent('pointerup', { clientY: 450, pointerId: 1, bubbles: true }))
    expect(onCommit).not.toHaveBeenCalled()
    splitter.setEndCollapsed(false)
    expect(splitter.el.style.gridTemplateRows).toBe(tracksTemplate(0.5))
  })

  it('removes its element on dispose', () => {
    const splitter = mount(0.5)
    splitter.dispose()
    expect(document.body.children).toHaveLength(0)
  })
})
