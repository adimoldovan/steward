import { h, type View } from './dom.ts'

export const DIVIDER_PX = 6
/** Steward's `minThickness` for a terminal pane (survey §5). */
const MIN_PANE_PX = 120

/** `rows` stacks its children, `columns` sits them side by side. The template string is the same either way. */
export type SplitterAxis = 'rows' | 'columns'

export interface SplitterOptions {
  readonly axis?: SplitterAxis
  /** Minimum px for the first child, and for the second. The three columns each have their own (plan Architecture). */
  readonly minStart?: number
  readonly minEnd?: number
  /** A double-click on the divider returns to this ratio and commits it. No reset when absent. */
  readonly resetRatio?: number
}

export function tracksTemplate(ratio: number): string {
  return `${ratio}fr ${DIVIDER_PX}px ${1 - ratio}fr`
}

/** Falls back to an even split whenever the container cannot hold both minimum-sized panes. */
export function clampRatio(
  ratio: number,
  size: number,
  minStart: number = MIN_PANE_PX,
  minEnd: number = MIN_PANE_PX,
): number {
  const flexible = size - DIVIDER_PX
  if (!(flexible > 0) || !Number.isFinite(ratio)) return 0.5
  const low = minStart / flexible
  const high = 1 - minEnd / flexible
  if (low > high) return 0.5
  return Math.min(Math.max(ratio, low), high)
}

/**
 * Two children and one draggable divider. The ratio is the first child's share. `rows` stacks them
 * (Phase 2's claude-over-shell); `columns` sits them side by side, which is how the three columns
 * right of the sidebar are nested — `split(tree, split(viewer, terminals))`.
 */
export class SplitterView implements View {
  readonly el: HTMLElement
  private readonly divider: HTMLElement
  private readonly observer: ResizeObserver
  private readonly axis: SplitterAxis
  private readonly minStart: number
  private readonly minEnd: number
  /** What the user asked for. What is applied is this, clamped to the size of the moment. */
  private ratio: number
  private dragging = false
  /** The ratio at pointer-down, so a press that moves nothing commits nothing. */
  private dragStartRatio = 0

  constructor(
    start: HTMLElement,
    end: HTMLElement,
    ratio: number,
    private readonly onCommit: (ratio: number) => void,
    options: SplitterOptions = {},
  ) {
    this.ratio = ratio
    this.axis = options.axis ?? 'rows'
    this.minStart = options.minStart ?? MIN_PANE_PX
    this.minEnd = options.minEnd ?? MIN_PANE_PX
    const columns = this.axis === 'columns'
    this.divider = h('div', {
      class: 'splitter__divider',
      role: 'separator',
      'aria-orientation': columns ? 'vertical' : 'horizontal',
      onPointerdown: this.onPointerDown as EventListener,
      onPointermove: this.onPointerMove as EventListener,
      onPointerup: this.onPointerUp as EventListener,
      onPointercancel: this.onPointerUp as EventListener,
    })
    const resetRatio = options.resetRatio
    if (resetRatio !== undefined) {
      this.divider.addEventListener('dblclick', () => {
        this.ratio = resetRatio
        this.apply()
        this.onCommit(resetRatio)
      })
    }
    this.el = h('div', { class: columns ? 'splitter splitter--columns' : 'splitter' }, start, this.divider, end)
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
    this.dragStartRatio = this.ratio
    this.divider.setPointerCapture(event.pointerId)
    event.preventDefault()
  }

  private readonly onPointerMove = (event: PointerEvent): void => {
    if (!this.dragging) return
    const rect = this.el.getBoundingClientRect()
    const size = this.axis === 'columns' ? rect.width : rect.height
    // Too narrow for both minimums: the split shows an even fallback, and a nudge must not move it or store it.
    if (!this.resizable(size)) return
    const pointer = this.axis === 'columns' ? event.clientX - rect.left : event.clientY - rect.top
    const startSize = pointer - DIVIDER_PX / 2
    this.ratio = this.clamp(startSize / (size - DIVIDER_PX), size)
    this.apply()
  }

  private readonly onPointerUp = (): void => {
    if (!this.dragging) return
    this.dragging = false
    // Nothing releases the capture: `pointerup` and `pointercancel` — both bound above — release it
    // implicitly, and `releasePointerCapture` on a pointer the UA has already dropped throws
    // `NotFoundError`, which here would cost a cancelled drag the commit on the next line.
    if (this.ratio !== this.dragStartRatio) this.onCommit(this.ratio)
  }

  private size(): number {
    const rect = this.el.getBoundingClientRect()
    return this.axis === 'columns' ? rect.width : rect.height
  }

  private resizable(size: number): boolean {
    return size - DIVIDER_PX > this.minStart + this.minEnd
  }

  private clamp(ratio: number, size: number): number {
    return clampRatio(ratio, size, this.minStart, this.minEnd)
  }

  private apply(): void {
    const template = tracksTemplate(this.clamp(this.ratio, this.size()))
    if (this.axis === 'columns') this.el.style.gridTemplateColumns = template
    else this.el.style.gridTemplateRows = template
  }

  dispose(): void {
    this.observer.disconnect()
    this.el.remove()
  }
}
