import type { View } from './dom.ts'

export interface RowEntry {
  readonly key: string
  readonly view: View
}

/**
 * A keyed reconcile over a flat row list, not a rebuild: recreating a row's element out from under
 * an in-flight click (e.g. the second click of a double-click) would drop the gesture. Only a row
 * whose key changed gets a new element; the rest are `insertBefore`d into place. Shared by
 * `FileTreeView` and `SidebarView`, which used to carry byte-identical copies of this.
 */
export function reconcileRows<T, K>(
  listEl: HTMLElement,
  previous: ReadonlyMap<K, RowEntry>,
  items: readonly T[],
  idOf: (item: T) => K,
  keyOf: (item: T) => string,
  build: (item: T) => View,
): Map<K, RowEntry> {
  const next = new Map<K, RowEntry>()
  for (const item of items) {
    const id = idOf(item)
    const key = keyOf(item)
    const existing = previous.get(id)
    next.set(id, existing !== undefined && existing.key === key ? existing : { key, view: build(item) })
  }
  for (const [id, row] of previous) {
    if (next.get(id) !== row) row.view.dispose()
  }
  let index = 0
  for (const row of next.values()) {
    if (listEl.children[index] !== row.view.el) listEl.insertBefore(row.view.el, listEl.children[index] ?? null)
    index += 1
  }
  return next
}

export function disposeRows(rows: ReadonlyMap<unknown, RowEntry>): void {
  for (const row of rows.values()) row.view.dispose()
}
