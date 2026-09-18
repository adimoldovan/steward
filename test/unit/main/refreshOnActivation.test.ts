import { describe, expect, it, vi } from 'vitest'
import { RefreshOnActivation } from '../../../src/main/refreshOnActivation.ts'

/** A `schedule` that runs its callback synchronously — fine whenever no event follows the blur
 * before the deferred check would matter (a genuine backgrounding, or a lone blur/focus). */
function immediate(fn: () => void): void {
  fn()
}

/**
 * A `schedule` that queues instead of running, so a test can simulate a same-app window switch
 * faithfully: call `windowBlurred()` (which queues, does not run), then `windowFocused()` for the
 * window taking over, *then* `flush()` — matching real event ordering, where the next window's
 * `browser-window-focus` arrives before a deferred macrotask does.
 */
function deferredQueue(): { schedule: (fn: () => void) => void; flush: () => void } {
  const pending: Array<() => void> = []
  return {
    schedule: (fn) => pending.push(fn),
    flush: () => {
      const fns = pending.splice(0)
      for (const fn of fns) fn()
    },
  }
}

function clock(start = 0): { now: () => number; advance: (by: number) => void } {
  let time = start
  return { now: () => time, advance: (by: number) => (time += by) }
}

describe('RefreshOnActivation', () => {
  it('refreshes on the first window focus — "never refreshed" always goes through', () => {
    const action = vi.fn()
    const refresher = new RefreshOnActivation(60_000, action, immediate, () => 0)

    refresher.windowFocused()

    expect(action).toHaveBeenCalledTimes(1)
  })

  // MUTATION: dropping the deferred re-check in `windowBlurred` (treating every blur as an
  // immediate inactive) leaves this red — the blur/focus pair of an in-app window switch would
  // then read as inactive→active and refire the action. The clock is advanced past
  // `minIntervalMs` first so a wrongly-fired second refresh cannot hide behind the debounce.
  it('does not refire on a blur/focus pair between two of the app\'s own windows', () => {
    const c = clock()
    const queue = deferredQueue()
    const action = vi.fn()
    const refresher = new RefreshOnActivation(60_000, action, queue.schedule, c.now)
    refresher.windowFocused() // window A gains focus — first-ever edge, refreshes once
    expect(action).toHaveBeenCalledTimes(1)
    c.advance(120_000) // past the debounce, so a wrongful second refresh would be visible

    // Switching from window A to window B: A blurs (queuing its deferred check), then B focuses
    // — before that check ever runs, exactly as the real focus/blur events would arrive.
    refresher.windowBlurred()
    refresher.windowFocused()
    queue.flush()

    expect(action).toHaveBeenCalledTimes(1)
  })

  it('refreshes again once the app is genuinely backgrounded and comes back', () => {
    const c = clock()
    const action = vi.fn()
    const refresher = new RefreshOnActivation(60_000, action, immediate, c.now)
    refresher.windowFocused()
    expect(action).toHaveBeenCalledTimes(1)

    // Every window loses focus — the app goes to the background for real, no focus follows.
    refresher.windowBlurred()
    c.advance(120_000)
    refresher.windowFocused()

    expect(action).toHaveBeenCalledTimes(2)
  })

  it('debounces a second foreground return inside minIntervalMs', () => {
    const c = clock()
    const action = vi.fn()
    const refresher = new RefreshOnActivation(60_000, action, immediate, c.now)
    refresher.windowFocused()
    refresher.windowBlurred()
    c.advance(30_000) // under the 60s minimum
    refresher.windowFocused()

    expect(action).toHaveBeenCalledTimes(1)
  })

  it('lets a foreground return through once minIntervalMs has fully elapsed', () => {
    const c = clock()
    const action = vi.fn()
    const refresher = new RefreshOnActivation(60_000, action, immediate, c.now)
    refresher.windowFocused()
    refresher.windowBlurred()
    c.advance(60_000)
    refresher.windowFocused()

    expect(action).toHaveBeenCalledTimes(2)
  })

  it('a blur with no matching prior focus never drives the count negative', () => {
    const action = vi.fn()
    const refresher = new RefreshOnActivation(60_000, action, immediate, () => 0)
    refresher.windowBlurred()
    refresher.windowBlurred()
    refresher.windowFocused()

    // Still reads as a genuine inactive→active edge — one extra blur doesn't require two focuses.
    expect(action).toHaveBeenCalledTimes(1)
  })

  it('two windows both focused, one blurs — the app stays active, no refire', () => {
    const action = vi.fn()
    const refresher = new RefreshOnActivation(60_000, action, immediate, () => 0)
    refresher.windowFocused()
    expect(action).toHaveBeenCalledTimes(1)
    refresher.windowFocused() // a second window also gains focus
    refresher.windowBlurred() // the first window closes/blurs; one window is still focused

    expect(action).toHaveBeenCalledTimes(1)
  })
})

describe('RefreshOnActivation.onActiveChange', () => {
  it('reports true on every inactive→active edge, even one the refresh throttle suppresses, and false when the app backgrounds', () => {
    const c = clock()
    const refresher = new RefreshOnActivation(60_000, vi.fn(), immediate, c.now)
    const edges: boolean[] = []
    refresher.onActiveChange((active) => edges.push(active))

    refresher.windowFocused()
    refresher.windowBlurred()
    c.advance(1_000)
    refresher.windowFocused()

    expect(edges).toEqual([true, false, true])
  })

  it('reports nothing for a switch between two of the app\'s own windows, or a blur while already inactive', () => {
    const queue = deferredQueue()
    const refresher = new RefreshOnActivation(60_000, vi.fn(), queue.schedule, () => 0)
    const edges: boolean[] = []
    refresher.onActiveChange((active) => edges.push(active))

    refresher.windowBlurred()
    queue.flush()
    refresher.windowFocused()
    refresher.windowBlurred()
    refresher.windowFocused()
    queue.flush()
    refresher.windowFocused()

    expect(edges).toEqual([true])
  })

  it('stops reporting to a listener once it unsubscribes', () => {
    const refresher = new RefreshOnActivation(60_000, vi.fn(), immediate, () => 0)
    const edges: boolean[] = []
    const off = refresher.onActiveChange((active) => edges.push(active))
    off()
    refresher.windowFocused()
    expect(edges).toEqual([])
  })
})
