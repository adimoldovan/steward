/**
 * The headless close/confirm decision for file tabs. Ported from `FileTabCloser` (survey §3):
 * clean closes now, dirty asks, and a bulk close advances its queue one prompt at a time,
 * re-checking dirtiness on every pop. Actually saving, closing the tab, and forgetting the
 * buffer are the caller's job — this module only decides what should happen and reports which
 * urls to close now.
 *
 * The SwiftUI alert-dismissal workaround (`scheduleAdvanceBulk`) has no counterpart here: nothing
 * defers a turn, an alert dismissal doesn't race a state write outside SwiftUI.
 */

/** At most one of `pendingClose` / `pendingSaveConflict` is set at a time. */
export interface CloseState {
  readonly pendingClose: string | null
  readonly pendingSaveConflict: string | null
  readonly pendingBulk: readonly string[]
}

export const emptyCloseState: CloseState = { pendingClose: null, pendingSaveConflict: null, pendingBulk: [] }

export interface CloseResult {
  readonly state: CloseState
  /** Urls the caller should close (tab + buffer) now, in order. */
  readonly toClose: readonly string[]
  /** Set when a save just failed and the caller should report it. The tab stays open and dirty. */
  readonly reportFailure: string | null
}

function noAction(state: CloseState): CloseResult {
  return { state, toClose: [], reportFailure: null }
}

function abortBulk(state: CloseState): CloseState {
  return { ...state, pendingBulk: [] }
}

/** Clears both pendings — every path that actually closes a tab goes through this first. */
function clearPendings(state: CloseState): CloseState {
  return { ...state, pendingClose: null, pendingSaveConflict: null }
}

function hasPending(state: CloseState): boolean {
  return state.pendingClose !== null || state.pendingSaveConflict !== null
}

/** Pops the bulk queue, re-checking dirtiness on each entry: a file saved or closed while queued is dropped silently. */
export function advanceBulk(state: CloseState, isDirty: (url: string) => boolean): CloseResult {
  let bulk = state.pendingBulk
  while (bulk.length > 0) {
    const [next, ...rest] = bulk
    if (next === undefined) break
    if (isDirty(next)) {
      return noAction({ ...state, pendingClose: next, pendingBulk: rest })
    }
    bulk = rest
  }
  return noAction({ ...state, pendingBulk: [] })
}

/** Ignored while either alert is already pending. Otherwise: dirty asks, clean closes now. */
export function requestClose(state: CloseState, url: string, isDirty: boolean): CloseResult {
  if (hasPending(state)) return noAction(state)
  if (isDirty) return noAction({ ...state, pendingClose: url })
  return { state: clearPendings(state), toClose: [url], reportFailure: null }
}

/** Ignored while either alert is already pending. Closes every clean file at once; queues the dirty ones and starts the prompts. */
export function requestCloseMany(
  state: CloseState,
  urls: readonly string[],
  isDirty: (url: string) => boolean,
): CloseResult {
  if (hasPending(state)) return noAction(state)

  const clean: string[] = []
  const dirty: string[] = []
  for (const url of urls) {
    if (isDirty(url)) dirty.push(url)
    else clean.push(url)
  }

  const advanced = advanceBulk({ ...state, pendingBulk: dirty }, isDirty)
  return { state: advanced.state, toClose: clean, reportFailure: null }
}

/**
 * Save button on the close-confirmation alert. `written` closes and advances the bulk queue;
 * `conflict` opens the save-conflict alert instead, leaving the tab open; `failed` abandons the
 * bulk and reports the failure, leaving the tab open and dirty.
 */
export function saveAndClose(
  state: CloseState,
  url: string,
  outcome: 'written' | 'conflict' | 'failed',
  isDirty: (url: string) => boolean,
): CloseResult {
  const cleared: CloseState = { ...state, pendingClose: null }

  if (outcome === 'conflict') {
    return noAction({ ...cleared, pendingSaveConflict: url })
  }
  if (outcome === 'failed') {
    return { state: abortBulk(cleared), toClose: [], reportFailure: url }
  }

  const advanced = advanceBulk(clearPendings(cleared), isDirty)
  return { state: advanced.state, toClose: [url], reportFailure: null }
}

/** Don't Save button: closes without saving, discarding edits, then advances the bulk queue. */
export function dontSaveAndClose(
  state: CloseState,
  url: string,
  isDirty: (url: string) => boolean,
): CloseResult {
  const advanced = advanceBulk(clearPendings(state), isDirty)
  return { state: advanced.state, toClose: [url], reportFailure: null }
}

/** Cancel on the close-confirmation alert: one cancel stops the whole bulk. */
export function cancelClose(state: CloseState): CloseResult {
  return noAction(abortBulk({ ...state, pendingClose: null }))
}

/**
 * Overwrite button on the save-conflict alert. `written` closes and advances the bulk queue;
 * `failed` abandons the bulk and reports the failure, leaving the tab open.
 */
export function overwriteAndClose(
  state: CloseState,
  url: string,
  outcome: 'written' | 'failed',
  isDirty: (url: string) => boolean,
): CloseResult {
  if (outcome === 'failed') {
    return { state: abortBulk(state), toClose: [], reportFailure: url }
  }
  const advanced = advanceBulk(clearPendings(state), isDirty)
  return { state: advanced.state, toClose: [url], reportFailure: null }
}

/** Keep Disk Version button: closes, forgetting the buffer's edits — disk is untouched — then advances the bulk queue. */
export function discardChangesAndClose(
  state: CloseState,
  url: string,
  isDirty: (url: string) => boolean,
): CloseResult {
  const advanced = advanceBulk(clearPendings(state), isDirty)
  return { state: advanced.state, toClose: [url], reportFailure: null }
}

/** Cancel on the save-conflict alert: one cancel stops the whole bulk. */
export function cancelSaveConflict(state: CloseState): CloseResult {
  return noAction(abortBulk({ ...state, pendingSaveConflict: null }))
}
