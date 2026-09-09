import { h, type View } from './dom.ts'

const DIVIDER_PX = 6
/** Steward's `minThickness` for a terminal pane (survey §5). */
const MIN_PANE_PX = 120

export function rowsTemplate(ratio: number): string {
  return `${ratio}fr ${DIVIDER_PX}px ${1 - ratio}fr`
}

/** Falls back to an even split whenever the container cannot hold two minimum-sized panes. */
export function clampRatio(ratio: number, height: number): number {
  const min = MIN_PANE_PX / (height - DIVIDER_PX)
  if (!(min > 0 && min < 0.5)) return 0.5
  return Math.min(Math.max(ratio, min), 1 - min)
}

/** Two stacked children and one draggable divider. The ratio is the top child's share. */
export class SplitterView implements View {
  readonly el: HTMLElement
  private readonly divider: HTMLElement
  private readonly observer: ResizeObserver
  /** What the user asked for. What is applied is this, clamped to the height of the moment. */
  private ratio: number
  private dragging = false

  constructor(
    top: HTMLElement,
    bottom: HTMLElement,
    ratio: number,
    private readonly onCommit: (ratio: number) => void,
  ) {
    this.ratio = ratio
    this.divider = h('div', {
      class: 'splitter__divider',
      role: 'separator',
      'aria-orientation': 'horizontal',
      onPointerdown: this.onPointerDown as EventListener,
      onPointermove: this.onPointerMove as EventListener,
      onPointerup: this.onPointerUp as EventListener,
      onPointercancel: this.onPointerUp as EventListener,
    })
    this.el = h('div', { class: 'splitter' }, top, this.divider, bottom)
    this.observer = new ResizeObserver(() => this.apply())
    this.observer.observe(this.el)
    this.apply()
  }

  /** For a ratio that arrives after construction — the persisted one, read over IPC. */
  setRatio(ratio: number): void {
    this.ratio = ratio
    this.apply()
  }

  private readonly onPointerDown = (event: PointerEvent): void => {
    this.dragging = true
    this.divider.setPointerCapture(event.pointerId)
    event.preventDefault()
  }

  private readonly onPointerMove = (event: PointerEvent): void => {
    if (!this.dragging) return
    const rect = this.el.getBoundingClientRect()
    if (rect.height === 0) return
    const topHeight = event.clientY - rect.top - DIVIDER_PX / 2
    this.ratio = clampRatio(topHeight / (rect.height - DIVIDER_PX), rect.height)
    this.apply()
  }

  private readonly onPointerUp = (event: PointerEvent): void => {
    if (!this.dragging) return
    this.dragging = false
    this.divider.releasePointerCapture(event.pointerId)
    this.onCommit(this.ratio)
  }

  private apply(): void {
    const height = this.el.getBoundingClientRect().height
    this.el.style.gridTemplateRows = rowsTemplate(clampRatio(this.ratio, height))
  }

  dispose(): void {
    this.observer.disconnect()
    this.el.remove()
  }
}
