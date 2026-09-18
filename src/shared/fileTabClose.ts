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

/**
 * At most one alert is ever up at a time, so it's one field, not two independently-nullable
 * ones: `kind` says which alert `url` belongs to.
 */
export interface CloseState {
  readonly pending: { readonly kind: 'close' | 'saveConflict'; readonly url: string } | null
  readonly pendingBulk: readonly string[]
}

export const emptyCloseState: CloseState = { pending: null, pendingBulk: [] }

export interface CloseResult {
  readonly state: CloseState
  /** Urls the caller should close (tab + buffer) now, in order. */
  readonly toClose: readonly string[]
  /** Set when a save just failed and the caller should report it. The tab stays open and dirty. */
  readonly reportFailure: string | null
}

/** Nothing for the caller to close or report — only `state` may have changed. */
function stateOnly(state: CloseState): CloseResult {
  return { state, toClose: [], reportFailure: null }
}

function abortBulk(state: CloseState): CloseState {
  return { ...state, pendingBulk: [] }
}

function clearPending(state: CloseState): CloseState {
  return { ...state, pending: null }
}

/** Pops the bulk queue, re-checking dirtiness on each entry: a file saved or closed while queued is dropped silently. */
function advanceBulk(state: CloseState, isDirty: (url: string) => boolean): CloseResult {
  let bulk = state.pendingBulk
  while (bulk.length > 0) {
    const [next, ...rest] = bulk
    if (next === undefined) break
    if (isDirty(next)) {
      return stateOnly({ ...state, pending: { kind: 'close', url: next }, pendingBulk: rest })
    }
    bulk = rest
  }
  return stateOnly({ ...state, pendingBulk: bulk })
}

/** Ignored while an alert is already pending. Otherwise: dirty asks, clean closes now. */
export function requestClose(state: CloseState, url: string, isDirty: boolean): CloseResult {
  if (state.pending !== null) return stateOnly(state)
  if (isDirty) return stateOnly({ ...state, pending: { kind: 'close', url } })
  return { state, toClose: [url], reportFailure: null }
}

/** Ignored while an alert is already pending. Closes every clean file at once; queues the dirty ones and starts the prompts. */
export function requestCloseMany(
  state: CloseState,
  urls: readonly string[],
  isDirty: (url: string) => boolean,
): CloseResult {
  if (state.pending !== null) return stateOnly(state)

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
 * `conflict` opens the save-conflict alert instead, leaving the tab open and the bulk queue
 * untouched; `failed` abandons the bulk and reports the failure, leaving the tab open and dirty.
 */
export function saveAndClose(
  state: CloseState,
  url: string,
  outcome: 'written' | 'conflict' | 'failed',
  isDirty: (url: string) => boolean,
): CloseResult {
  const cleared = clearPending(state)

  if (outcome === 'conflict') {
    return stateOnly({ ...cleared, pending: { kind: 'saveConflict', url } })
  }
  if (outcome === 'failed') {
    return { state: abortBulk(cleared), toClose: [], reportFailure: url }
  }

  const advanced = advanceBulk(cleared, isDirty)
  return { state: advanced.state, toClose: [url], reportFailure: null }
}

/** Don't Save button: closes without saving, discarding edits, then advances the bulk queue. */
export function dontSaveAndClose(
  state: CloseState,
  url: string,
  isDirty: (url: string) => boolean,
): CloseResult {
  const advanced = advanceBulk(clearPending(state), isDirty)
  return { state: advanced.state, toClose: [url], reportFailure: null }
}

/** Cancel on the close-confirmation alert: one cancel stops the whole bulk. */
export function cancelClose(state: CloseState): CloseResult {
  return stateOnly(abortBulk(clearPending(state)))
}

/**
 * Overwrite button on the save-conflict alert. `written` closes and advances the bulk queue;
 * `failed` abandons the bulk and reports the failure, leaving the tab open — and, like every
 * other button, dismisses the alert that fired it either way.
 */
export function overwriteAndClose(
  state: CloseState,
  url: string,
  outcome: 'written' | 'failed',
  isDirty: (url: string) => boolean,
): CloseResult {
  const cleared = clearPending(state)
  if (outcome === 'failed') {
    return { state: abortBulk(cleared), toClose: [], reportFailure: url }
  }
  const advanced = advanceBulk(cleared, isDirty)
  return { state: advanced.state, toClose: [url], reportFailure: null }
}

/** Keep Disk Version button: closes, forgetting the buffer's edits — disk is untouched — then advances the bulk queue. */
export function discardChangesAndClose(
  state: CloseState,
  url: string,
  isDirty: (url: string) => boolean,
): CloseResult {
  const advanced = advanceBulk(clearPending(state), isDirty)
  return { state: advanced.state, toClose: [url], reportFailure: null }
}

/** Cancel on the save-conflict alert: one cancel stops the whole bulk. */
export function cancelSaveConflict(state: CloseState): CloseResult {
  return stateOnly(abortBulk(clearPending(state)))
}
