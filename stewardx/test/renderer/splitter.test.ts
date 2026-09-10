import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clampRatio, tracksTemplate, SplitterView } from '../../src/renderer/splitter.ts'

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

function mount(ratio: number, onCommit: (ratio: number) => void = () => {}, height = HEIGHT): SplitterView {
  const splitter = new SplitterView(
    document.createElement('div'),
    document.createElement('div'),
    ratio,
    onCommit,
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

  it('ignores pointer movement that is not part of a drag', () => {
    const splitter = mount(0.5)
    divider(splitter).dispatchEvent(new PointerEvent('pointermove', { clientY: 100, pointerId: 1, bubbles: true }))
    expect(splitter.el.style.gridTemplateRows).toBe('0.5fr 6px 0.5fr')
  })

  it('removes its element on dispose', () => {
    const splitter = mount(0.5)
    splitter.dispose()
    expect(document.body.children).toHaveLength(0)
  })
})
