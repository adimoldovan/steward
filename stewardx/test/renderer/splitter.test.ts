import { beforeEach, describe, expect, it, vi } from 'vitest'
import { clampRatio, rowsTemplate, SplitterView } from '../../src/renderer/splitter.ts'

const HEIGHT = 600
const DIVIDER = 6
const MIN_RATIO = 120 / (HEIGHT - DIVIDER)

/** happy-dom does no layout, so the container's geometry is injected rather than measured. */
function mount(ratio: number, onCommit: (ratio: number) => void = () => {}): SplitterView {
  const splitter = new SplitterView(
    document.createElement('div'),
    document.createElement('div'),
    ratio,
    onCommit,
  )
  splitter.el.getBoundingClientRect = () =>
    ({ top: 0, left: 0, height: HEIGHT, width: 800 }) as DOMRect
  document.body.append(splitter.el)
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
  document.body.replaceChildren()
})

describe('rowsTemplate', () => {
  it('maps a ratio onto the two flexible tracks either side of the divider', () => {
    expect(rowsTemplate(0.5)).toBe('0.5fr 6px 0.5fr')
    expect(rowsTemplate(0.25)).toBe('0.25fr 6px 0.75fr')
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
