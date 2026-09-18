import { describe, expect, it, vi } from 'vitest'
import { sidebarResizer } from '../../../src/renderer/sidebarResizer.ts'
import { SIDEBAR_DEFAULT_PX, SIDEBAR_MAX_PX, SIDEBAR_MIN_PX } from '../../../src/shared/sidebarWidth.ts'

/** happy-dom does no layout, so the layout's own geometry is injected. The sidebar starts at x=0. */
function mount(onCommit: (px: number) => void = () => {}): { layout: HTMLElement; handle: HTMLElement } {
  const layout = document.createElement('div')
  layout.getBoundingClientRect = () => ({ top: 0, left: 0, width: 1600, height: 1000 }) as DOMRect
  const resizer = sidebarResizer(layout, onCommit)
  const handle = resizer.el
  handle.setPointerCapture = vi.fn()
  handle.releasePointerCapture = vi.fn()
  layout.append(handle)
  document.body.append(layout)
  return { layout, handle }
}

function width(layout: HTMLElement): string {
  return layout.style.getPropertyValue('--sidebar-width')
}

function drag(handle: HTMLElement, ...positions: number[]): void {
  handle.dispatchEvent(new PointerEvent('pointerdown', { clientX: positions[0], pointerId: 1, bubbles: true }))
  for (const clientX of positions) {
    handle.dispatchEvent(new PointerEvent('pointermove', { clientX, pointerId: 1, bubbles: true }))
  }
  handle.dispatchEvent(new PointerEvent('pointerup', { clientX: positions.at(-1), pointerId: 1, bubbles: true }))
}

describe('sidebarResizer', () => {
  it('starts at the default width', () => {
    const { layout } = mount()
    expect(width(layout)).toBe(`${SIDEBAR_DEFAULT_PX}px`)
  })

  it('follows the pointer and commits the width once the drag ends', () => {
    const onCommit = vi.fn()
    const { layout, handle } = mount(onCommit)

    drag(handle, 260, 300, 340)

    expect(width(layout)).toBe('340px')
    expect(onCommit.mock.calls).toEqual([[340]])
  })

  it('refuses a width outside the bounds, so the sidebar cannot be dragged shut or over the panes', () => {
    const { layout, handle } = mount()

    drag(handle, 260, 10)
    expect(width(layout)).toBe(`${SIDEBAR_MIN_PX}px`)

    drag(handle, 260, 1500)
    expect(width(layout)).toBe(`${SIDEBAR_MAX_PX}px`)
  })

  it('commits nothing when the press moves nothing', () => {
    const onCommit = vi.fn()
    const { handle } = mount(onCommit)

    drag(handle, SIDEBAR_DEFAULT_PX)

    expect(onCommit).not.toHaveBeenCalled()
  })

  it('does not follow a pointer that never pressed the handle', () => {
    const { layout, handle } = mount()

    handle.dispatchEvent(new PointerEvent('pointermove', { clientX: 400, pointerId: 1, bubbles: true }))

    expect(width(layout)).toBe(`${SIDEBAR_DEFAULT_PX}px`)
  })

  it('returns to the default on a double click, and commits it', () => {
    const onCommit = vi.fn()
    const { layout, handle } = mount(onCommit)

    drag(handle, 260, 400)
    onCommit.mockClear()
    handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))

    expect(width(layout)).toBe(`${SIDEBAR_DEFAULT_PX}px`)
    expect(onCommit.mock.calls).toEqual([[SIDEBAR_DEFAULT_PX]])
  })

  it('applies a persisted width that arrives after the layout is built', () => {
    const layout = document.createElement('div')
    const resizer = sidebarResizer(layout, () => {})

    resizer.setWidth(320)

    expect(width(layout)).toBe('320px')
  })

  // The persisted width is read over IPC, so a slow answer can land after the user has already
  // grabbed the handle. Letting it win would snap the sidebar back over a width that is on its way
  // to disk — `workspaceColumns.ts` guards its ratios with `ratiosTouched` for the same reason.
  it('ignores a persisted width that arrives after a drag has committed one', () => {
    const layout = document.createElement('div')
    layout.getBoundingClientRect = () => ({ top: 0, left: 0, width: 1600, height: 1000 }) as DOMRect
    const resizer = sidebarResizer(layout, () => {})
    resizer.el.setPointerCapture = vi.fn()

    drag(resizer.el, 260, 400)
    resizer.setWidth(320)

    expect(width(layout)).toBe('400px')
  })

  it('ignores a persisted width after a double click has reset one', () => {
    const layout = document.createElement('div')
    const resizer = sidebarResizer(layout, () => {})

    resizer.el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    resizer.setWidth(320)

    expect(width(layout)).toBe(`${SIDEBAR_DEFAULT_PX}px`)
  })

  // A cancelled drag (a system gesture takes the pointer away) must still keep the width the user
  // dragged to: the UA has released the capture by then, so this path must not touch it.
  it('commits the width when the drag is cancelled rather than released', () => {
    const onCommit = vi.fn()
    const { layout, handle } = mount(onCommit)
    handle.releasePointerCapture = vi.fn(() => {
      throw new DOMException('no such pointer', 'NotFoundError')
    })

    handle.dispatchEvent(new PointerEvent('pointerdown', { clientX: 260, pointerId: 1, bubbles: true }))
    handle.dispatchEvent(new PointerEvent('pointermove', { clientX: 420, pointerId: 1, bubbles: true }))
    handle.dispatchEvent(new PointerEvent('pointercancel', { clientX: 420, pointerId: 1, bubbles: true }))

    expect(width(layout)).toBe('420px')
    expect(onCommit.mock.calls).toEqual([[420]])
  })
})
