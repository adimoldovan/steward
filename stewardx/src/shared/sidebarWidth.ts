/**
 * The sidebar's width in pixels, not a ratio: a sidebar keeps the width it was given when the
 * window is resized. Both sides clamp — the renderer while dragging, main before it writes.
 */
export const SIDEBAR_DEFAULT_PX = 260
export const SIDEBAR_MIN_PX = 180
export const SIDEBAR_MAX_PX = 600

export function clampSidebarWidth(px: unknown): number {
  if (typeof px !== 'number' || !Number.isFinite(px)) return SIDEBAR_DEFAULT_PX
  return Math.min(Math.max(Math.round(px), SIDEBAR_MIN_PX), SIDEBAR_MAX_PX)
}
