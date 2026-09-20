/** A component owns its element and disposes what it made. That is the entire contract. */
export interface View {
  readonly el: HTMLElement
  dispose(): void
}

type Child = Node | string | null | undefined
type Attrs = Record<string, string | number | boolean | EventListener | null | undefined>

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Attrs = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag)
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null || value === false) continue
    if (typeof value === 'function') el.addEventListener(key.slice(2).toLowerCase(), value)
    else el.setAttribute(key, String(value))
  }
  for (const child of children) if (child != null) el.append(child)
  return el
}

/** One theme token, as the stylesheet defines it. `undefined` when nothing defines it. */
export function themeValue(name: string): string | undefined {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
  return value === '' ? undefined : value
}

/** Filters a DOM listener down to real mouse events — `h`'s `Attrs` type takes a plain `EventListener`. */
export function onlyMouse(handler: (event: MouseEvent) => void): (event: Event) => void {
  return (event) => {
    if (event instanceof MouseEvent) handler(event)
  }
}

/**
 * A `role="button"` element's keyboard equivalent of a click: Enter or Space activates it.
 *
 * Only when the key landed on that element itself. A row carrying this also carries buttons of its
 * own — the sidebar's fold chevron and its "+" — and a keydown on one of those bubbles here; the
 * `preventDefault` below then cancels the button's own activation, so it is tabbable, announces
 * itself, and does nothing while the row underneath it acts instead.
 */
export function onEnterOrSpace(handler: () => void): (event: Event) => void {
  return (event) => {
    if (!(event instanceof KeyboardEvent)) return
    if (event.target !== event.currentTarget) return
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    handler()
  }
}
