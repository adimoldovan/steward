import { beforeEach, describe, expect, it, vi } from 'vitest'
import { dragPanelByHeader } from '../../../src/renderer/dragPanel.ts'

const PANEL = { left: 500, top: 300, width: 600, height: 400 }

/**
 * happy-dom does no layout, so the panel's box is injected. It answers with the offset the
 * transform has applied, exactly as a real box would, so the helper's own arithmetic is exercised.
 */
function mount(): { panel: HTMLElement; header: HTMLElement; dispose: () => void } {
  const panel = document.createElement('div')
  const header = document.createElement('div')
  panel.append(header)
  document.body.append(panel)
  panel.getBoundingClientRect = () => {
    const [x, y] = offsetOf(panel)
    return { left: PANEL.left + x, top: PANEL.top + y, width: PANEL.width, height: PANEL.height } as DOMRect
  }
  header.setPointerCapture = vi.fn()
  header.releasePointerCapture = vi.fn()
  return { panel, header, dispose: dragPanelByHeader(panel, header) }
}

function offsetOf(panel: HTMLElement): [number, number] {
  const match = /translate\((-?\d+(?:\.\d+)?)px, (-?\d+(?:\.\d+)?)px\)/.exec(panel.style.transform)
  return match === null ? [0, 0] : [Number(match[1]), Number(match[2])]
}

function drag(header: HTMLElement, from: [number, number], ...to: Array<[number, number]>): void {
  header.dispatchEvent(new PointerEvent('pointerdown', { clientX: from[0], clientY: from[1], pointerId: 1, bubbles: true }))
  for (const [clientX, clientY] of to) {
    header.dispatchEvent(new PointerEvent('pointermove', { clientX, clientY, pointerId: 1, bubbles: true }))
  }
  const last = to.at(-1) ?? from
  header.dispatchEvent(new PointerEvent('pointerup', { clientX: last[0], clientY: last[1], pointerId: 1, bubbles: true }))
}

beforeEach(() => {
  document.body.replaceChildren()
  vi.stubGlobal('innerWidth', 1600)
  vi.stubGlobal('innerHeight', 1000)
})

describe('dragPanelByHeader', () => {
  it('starts with no transform at all, so the overlay keeps the panel centred', () => {
    const { panel } = mount()
    expect(panel.style.transform).toBe('')
  })

  it('moves the panel by the distance the pointer moved', () => {
    const { panel, header } = mount()

    drag(header, [600, 320], [680, 380])

    expect(offsetOf(panel)).toEqual([80, 60])
  })

  it('carries the offset over from one drag to the next rather than jumping', () => {
    const { panel, header } = mount()

    drag(header, [600, 320], [680, 380])
    drag(header, [600, 320], [620, 340])

    expect(offsetOf(panel)).toEqual([100, 80])
  })

  it('keeps the panel on screen, and never lets the header above the top edge', () => {
    const { panel, header } = mount()

    drag(header, [600, 320], [9000, 9000])
    const [farX, farY] = offsetOf(panel)
    expect(PANEL.left + farX).toBeLessThanOrEqual(1600 - 64)
    expect(PANEL.top + farY).toBeLessThanOrEqual(1000 - 64)

    drag(header, [600, 320], [-9000, -9000])
    const [nearX, nearY] = offsetOf(panel)
    expect(PANEL.left + nearX + PANEL.width).toBeGreaterThanOrEqual(64)
    expect(PANEL.top + nearY).toBe(0)
  })

  it('ignores a pointer that never pressed the header', () => {
    const { panel, header } = mount()

    header.dispatchEvent(new PointerEvent('pointermove', { clientX: 900, clientY: 900, pointerId: 1, bubbles: true }))

    expect(panel.style.transform).toBe('')
  })

  it('leaves a press on a control inside the header to that control', () => {
    const { panel, header } = mount()
    const button = document.createElement('button')
    header.append(button)

    button.dispatchEvent(new PointerEvent('pointerdown', { clientX: 600, clientY: 320, pointerId: 1, bubbles: true }))
    header.dispatchEvent(new PointerEvent('pointermove', { clientX: 700, clientY: 400, pointerId: 1, bubbles: true }))

    expect(panel.style.transform).toBe('')
  })

  it('puts the panel back in the middle on a double click', () => {
    const { panel, header } = mount()

    drag(header, [600, 320], [680, 380])
    header.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))

    expect(panel.style.transform).toBe('')
  })

  it('stops moving the panel once disposed', () => {
    const { panel, header, dispose } = mount()

    dispose()
    drag(header, [600, 320], [680, 380])

    expect(panel.style.transform).toBe('')
  })

  // A system gesture can take the pointer mid-drag. The UA has released the capture by then, so
  // `releasePointerCapture` would throw `NotFoundError` — the stub below throws exactly that, which
  // is what makes this a guard against re-adding the call rather than a restatement of the code.
  // The panel must keep where it was dragged to, and let go of the pointer for the next drag.
  it('keeps the panel where a cancelled drag left it, and starts the next drag clean', () => {
    const { panel, header } = mount()
    header.releasePointerCapture = vi.fn(() => {
      throw new DOMException('no such pointer', 'NotFoundError')
    })

    header.dispatchEvent(new PointerEvent('pointerdown', { clientX: 600, clientY: 320, pointerId: 1, bubbles: true }))
    header.dispatchEvent(new PointerEvent('pointermove', { clientX: 680, clientY: 380, pointerId: 1, bubbles: true }))
    header.dispatchEvent(new PointerEvent('pointercancel', { clientX: 680, clientY: 380, pointerId: 1, bubbles: true }))

    expect(panel.style.transform).toBe('translate(80px, 60px)')

    // The cancel ended the drag, so a bare move must not still be dragging the panel.
    header.dispatchEvent(new PointerEvent('pointermove', { clientX: 900, clientY: 900, pointerId: 1, bubbles: true }))

    expect(panel.style.transform).toBe('translate(80px, 60px)')
  })
})
