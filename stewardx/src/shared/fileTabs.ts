import { isDiffTab, parseDiffTab } from './diffTab.ts'
import { displayName, standardize } from './filePath.ts'

/**
 * One open tab: a file path and whether it occupies the single reusable preview slot. Ported
 * from `FileTabs.Tab` (survey §2) with the diff and `specialTab` variants dropped. The Browser and
 * Pull Request views are never a `Tab`: they are a mode beside the tab set (`SpecialTab` in
 * `src/renderer/fileViewer.ts`).
 */
export interface Tab {
  readonly url: string
  readonly isPreview: boolean
}

/** One workspace's open-tab set: left-to-right order plus which tab, if any, is active. */
export interface TabsState {
  readonly tabs: readonly Tab[]
  readonly active: string | null
}

export const emptyTabs: TabsState = { tabs: [], active: null }

/** The active tab's url, or `null` when nothing is selected. */
export function activeURL(state: TabsState): string | null {
  return state.active
}

function withTab(state: TabsState, url: string, mapTab: (tab: Tab) => Tab): TabsState {
  return { tabs: state.tabs.map((tab) => (tab.url === url ? mapTab(tab) : tab)), active: state.active }
}

/**
 * Backs a single-click open. At most one tab is ever a preview: a file already open (preview or
 * pinned) is just activated; otherwise the file takes the preview slot, replacing whatever was
 * there. `keepDisplaced` decides the displaced preview's fate — production passes "is it dirty" —
 * and only its answer, never document state, reaches this module.
 *
 * Returns the displaced url so the caller can forget its buffer, or `null` when nothing was
 * displaced (already open, no preview existed yet, or the displaced tab was pinned instead).
 */
export function replacePreview(
  state: TabsState,
  url: string,
  keepDisplaced: (displacedURL: string) => boolean,
): { state: TabsState; displaced: string | null } {
  if (state.tabs.some((tab) => tab.url === url)) {
    return { state: { ...state, active: url }, displaced: null }
  }

  const previewTab = state.tabs.find((tab) => tab.isPreview)
  if (previewTab === undefined) {
    return { state: { tabs: [...state.tabs, { url, isPreview: true }], active: url }, displaced: null }
  }

  if (keepDisplaced(previewTab.url)) {
    const pinned = withTab(state, previewTab.url, (tab) => ({ ...tab, isPreview: false }))
    const tabs = [...pinned.tabs, { url, isPreview: true }]
    return { state: { tabs, active: url }, displaced: null }
  }

  const replaced = withTab(state, previewTab.url, () => ({ url, isPreview: true }))
  return { state: { ...replaced, active: url }, displaced: previewTab.url }
}

/**
 * Backs "open in new tab" (double-click, or open-beside). A file already open is promoted to
 * pinned in place, never moved; otherwise it's appended already pinned.
 */
export function openInNewTab(state: TabsState, url: string): TabsState {
  const existing = state.tabs.find((tab) => tab.url === url)
  if (existing === undefined) {
    return { tabs: [...state.tabs, { url, isPreview: false }], active: url }
  }
  return { ...withTab(state, url, (tab) => ({ ...tab, isPreview: false })), active: url }
}

/** No-op if `url` isn't open; otherwise pins it in place and activates it — same transform as opening it in a new tab. */
export function pin(state: TabsState, url: string): TabsState {
  if (!state.tabs.some((tab) => tab.url === url)) return state
  return openInNewTab(state, url)
}

/** No-op if `url` isn't open; otherwise activates it without changing order or pin state. */
export function activate(state: TabsState, url: string): TabsState {
  if (!state.tabs.some((tab) => tab.url === url)) return state
  return { ...state, active: url }
}

/**
 * Sets the active url directly. `null` clears the selection; a url with no open tab leaves the
 * selection unchanged rather than opening one.
 */
export function setActiveURL(state: TabsState, url: string | null): TabsState {
  if (url === null) return { ...state, active: null }
  return activate(state, url)
}

/**
 * Closing a non-active tab leaves `active` untouched. Closing the active tab activates whatever
 * slid into the same index, clamped to the new last tab; closing the only tab clears the
 * selection.
 */
export function close(state: TabsState, url: string): TabsState {
  const index = state.tabs.findIndex((tab) => tab.url === url)
  if (index === -1) return state

  const tabs = state.tabs.filter((tab) => tab.url !== url)
  if (state.active !== url) return { tabs, active: state.active }
  if (tabs.length === 0) return { tabs, active: null }

  const nextTab = tabs[Math.min(index, tabs.length - 1)]
  return { tabs, active: nextTab === undefined ? null : nextTab.url }
}

/**
 * The base file name, disambiguated with `" — " + parent directory name` when another open tab
 * shares the same base name — one level only, and never when the parent is the root or empty.
 */
export function displayTitle(url: string, openURLs: readonly string[]): string {
  // `DiffSource.title` (survey-diff §8): the file name plus which side, so a file's two diffs read
  // as different tabs. The side is spelled the way the pane's own groups and Steward's empty-state
  // message spell it. A diff never takes part in the parent-directory disambiguation below — the
  // suffix already tells it apart from the file tab for the same path.
  const ref = parseDiffTab(url)
  if (ref !== null) return `${displayName(ref.path)} (${ref.staged ? 'staged' : 'unstaged'})`

  const base = displayName(url)
  const collides = openURLs.some((other) => other !== url && !isDiffTab(other) && displayName(other) === base)
  if (!collides) return base

  const components = standardize(url)
  components.pop()
  const parent = components[components.length - 1]
  if (parent === undefined) return base
  return `${base} — ${parent}`
}

/** The persisted shape: open tabs in order plus the active url, restore's input. */
export interface TabsSnapshot {
  readonly openFiles: readonly Tab[]
  readonly activeURL: string | null
}

/**
 * Diff tabs are dropped: a persisted one would come back naming a change that may well have been
 * committed since, and `restore` would open a tab for a diff of nothing. The active url goes with
 * them when it names one, so a restore is never asked to activate a tab it was not given.
 */
export function snapshot(state: TabsState): TabsSnapshot {
  const active = state.active
  return {
    openFiles: state.tabs.filter((tab) => !isDiffTab(tab.url)),
    activeURL: active !== null && isDiffTab(active) ? null : active,
  }
}

/**
 * Replays a persisted snapshot: `open` for preview entries, `openInNewTab` for pinned ones, in
 * order, so the at-most-one-preview invariant holds by construction. A no-op if any tab is
 * already open, so a workspace already in use is never clobbered by a stale restore.
 *
 * A `null` active url means "no preference", and leaves the replay's own last tab active. Clearing
 * it instead would produce open tabs with nothing active — a state nothing else here can reach,
 * and one the viewer reads as an empty column whose Cmd-W closes the window.
 */
export function restore(state: TabsState, snapshotToRestore: TabsSnapshot): TabsState {
  if (state.tabs.length > 0) return state

  let next = state
  for (const tab of snapshotToRestore.openFiles) {
    next = tab.isPreview ? replacePreview(next, tab.url, () => false).state : openInNewTab(next, tab.url)
  }
  if (snapshotToRestore.activeURL === null) return next
  return setActiveURL(next, snapshotToRestore.activeURL)
}
