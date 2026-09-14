/**
 * Re-runs an action when the app returns to the foreground, throttled so flicking focus in and
 * out doesn't fire on every edge. Port of `RefreshOnActivation.swift`'s `.inactive → active`
 * transition of `controlActiveState`.
 *
 * Electron has no single event for "the app became active" — `app.on('activate')` is only the
 * dock-click/no-windows case, not a foreground return (survey §3). This synthesizes the whole-app
 * inactive→active edge from `browser-window-focus`/`browser-window-blur`, which fire per window:
 * tracking how many windows are currently focused turns that into one app-wide signal, so moving
 * between two StewardX windows (focus count 1 → 1, via a blur then a focus) never counts as a
 * return.
 *
 * A window-to-window switch fires `blur` on the old window and `focus` on the new one as two
 * separate native events, not guaranteed to land in the same JS tick — so `blur` doesn't mark the
 * app inactive immediately. It defers the check (`schedule`, a macrotask by default) to give a
 * same-tick-or-soon `focus` a chance to arrive first and cancel it.
 */
export class RefreshOnActivation {
  private focusedCount = 0
  private inactive = true
  private lastRefresh: number | null = null

  constructor(
    private readonly minIntervalMs: number,
    private readonly action: () => void,
    private readonly schedule: (fn: () => void) => void = (fn) => setImmediate(fn),
    private readonly now: () => number = Date.now,
  ) {}

  windowFocused(): void {
    this.focusedCount += 1
    if (!this.inactive) return
    this.inactive = false
    this.maybeRefresh()
  }

  windowBlurred(): void {
    this.focusedCount = Math.max(0, this.focusedCount - 1)
    // Deferred: a same-app focus event for the window taking over may still be in flight.
    this.schedule(() => {
      if (this.focusedCount === 0) this.inactive = true
    })
  }

  private maybeRefresh(): void {
    const at = this.now()
    // `null` means never refreshed, so the first foreground return always goes through.
    if (this.lastRefresh !== null && at - this.lastRefresh < this.minIntervalMs) return
    this.lastRefresh = at
    this.action()
  }
}
