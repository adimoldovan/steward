import { h, type View } from './dom.ts'
import { dragPanelByHeader } from './dragPanel.ts'
import { onDocumentEscape, registerOverlay } from './overlay.ts'
import { ARCHIVE_RETENTION, isArchived, isPurgeableArchive, type Workspace } from '../shared/workspace.ts'
import type { Mutation } from '../shared/workspaceMutate.ts'
import { toReferenceDate } from '../shared/configFile.ts'

/**
 * `View ▸ Show Archived Worktrees` — a modal over the sidebar, as Steward's is (survey §4), not an
 * inline section. Unarchive is a plain config mutation; `Delete…` is not — it runs
 * `WorktreeFlows.permanentlyDeleteWorktree` through `worktrees:delete`, which confirms and then
 * takes the worktree off disk with a non-force `git worktree remove` (task 10, restoring what
 * P5-R20 deferred). Each row carries the retention caption that says when the auto-purge will do
 * the same thing unasked.
 */

/**
 * "Archived <ago> · deletes <when>", a port of `ArchivedWorktreesView.swift:145-156`. Every value
 * here is in reference-date **seconds**, and both halves are differences on that one clock, so
 * nothing has to be converted to a `Date` at all — `Intl.RelativeTimeFormat` takes the delta.
 *
 * P6-R40: built into the runtime, not a date library; the shipped-dependency budget is five and
 * full. The wording can drift a little from `RelativeDateTimeFormatter`'s and that is accepted.
 */
const RELATIVE_UNITS: ReadonlyArray<readonly [Intl.RelativeTimeFormatUnit, number]> = [
  ['year', 365 * 24 * 60 * 60],
  ['month', 30 * 24 * 60 * 60],
  ['week', 7 * 24 * 60 * 60],
  ['day', 24 * 60 * 60],
  ['hour', 60 * 60],
  ['minute', 60],
]

/** `numeric: 'always'` so a day out reads "in 1 day" rather than "tomorrow": the caption is a
 *  deadline, and "tomorrow" alongside "Archived 6 days ago" reads as a different kind of claim. */
const RELATIVE = new Intl.RelativeTimeFormat(undefined, { numeric: 'always', style: 'long' })

/**
 * `seconds` relative to now — negative for the past — in the largest unit that fits. Rounded, not
 * truncated, as `RelativeDateTimeFormatter` is: a deadline seven days out read a millisecond late
 * truncates to "in 6 days", which is a different promise from the one the archive warning made.
 */
function relative(seconds: number): string {
  for (const [unit, size] of RELATIVE_UNITS) {
    if (Math.abs(seconds) >= size) return RELATIVE.format(Math.round(seconds / size), unit)
  }
  // `-0`, not `0`, for a delta that rounds to nothing: `Intl` reads `+0` as the future, so a
  // worktree archived a moment ago would otherwise be captioned "Archived in 0 seconds".
  const rounded = Math.round(seconds)
  return RELATIVE.format(rounded === 0 ? -0 : rounded, 'second')
}

/**
 * `purgeable` is `isPurgeableArchive`'s answer for the same row (P6-R41). A row the purge will never
 * take gets the age and no deadline: a caption must not promise a deletion that will not happen.
 */
export function retentionCaption(
  archivedAt: number,
  now: number,
  purgeable: boolean,
  retention: number = ARCHIVE_RETENTION,
): string {
  const archived = `Archived ${relative(archivedAt - now)}`
  return purgeable ? `${archived} · deletes ${relative(archivedAt + retention - now)}` : archived
}

function failureRow(message: string): HTMLElement {
  return h('div', { class: 'archived-failure' }, h('i', { class: 'codicon codicon-warning' }), h('span', {}, message))
}
export class ArchivedWorktreesView implements View {
  readonly el: HTMLElement
  private readonly listEl: HTMLElement
  private readonly disposers: Array<() => void> = []
  private disposed = false
  /** The same hazard `SidebarView` guards: this subscribes to the same broadcast, so two
   * `config:changed` events in a row start two reads and the first can resolve last. */
  private loadGeneration = 0
  /** Whether anything has been rendered from a read that worked. */
  private rendered = false
  /** The last list rendered, so a `worktrees:state` push can redraw the spinners without a re-read. */
  private workspaces: readonly Workspace[] = []
  /** Mirrors `WorktreeFlowsState.removingIDs` — the rows whose two buttons are a spinner instead. */
  private removingIDs: ReadonlySet<string> = new Set()
  readonly ready: Promise<void>

  constructor(private readonly onClose: () => void) {
    this.listEl = h('div', { class: 'archived-list' })
    const headerEl = h(
      'div',
      { class: 'panel-drag-header' },
      h('div', { class: 'panel-drag-header__title' }, 'Archived Worktrees'),
    )
    const panelEl = h(
      'div',
      { class: 'archived-modal__panel' },
      headerEl,
      h('div', { class: 'panel-body' }, this.listEl),
      h(
        'div',
        { class: 'panel-footer' },
        h(
          'button',
          { class: 'panel-button panel-button--primary archived-modal__done', type: 'button', onClick: () => this.close() },
          'Done',
        ),
      ),
    )
    this.el = h('div', { class: 'archived-modal', role: 'dialog', 'aria-label': 'Archived Worktrees' }, panelEl)
    this.disposers.push(dragPanelByHeader(panelEl, headerEl))
    this.disposers.push(window.stewardx.workspaces.onChanged(() => void this.load()))
    // Disposed on the same path as the rest (§4.4): a delete started here pushes its in-flight set
    // through this channel, and the rows have to follow it.
    this.disposers.push(
      window.stewardx.worktrees.onStateChanged((state) => {
        this.removingIDs = new Set(state.removingIDs)
        if (this.rendered) this.render(this.workspaces)
      }),
    )
    this.disposers.push(registerOverlay())
    this.disposers.push(onDocumentEscape(() => this.close()))
    this.ready = this.load()
  }

  private close(): void {
    this.dispose()
    this.onClose()
  }

  async load(): Promise<void> {
    const generation = (this.loadGeneration += 1)
    const result = await window.stewardx.workspaces.read()
    if (this.disposed || generation !== this.loadGeneration) return
    if (result.ok) {
      this.rendered = true
      this.render(result.workspaces)
      return
    }
    // A failed read leaves what is on screen alone: an emptied list would read as "nothing is
    // archived", which is a different claim. With nothing on screen yet there is nothing to keep,
    // and the sidebar's banner is behind this modal's backdrop — so say it here instead.
    if (!this.rendered) this.renderFailure(result.error)
  }

  private renderFailure(error: string): void {
    this.listEl.replaceChildren(failureRow(error))
  }

  private render(workspaces: readonly Workspace[]): void {
    this.workspaces = workspaces
    const archived = workspaces.filter(isArchived).sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0))
    this.listEl.replaceChildren(
      ...(archived.length === 0
        ? [
            h(
              'div',
              { class: 'archived-empty' },
              h('div', { class: 'archived-empty__title' }, 'No Archived Worktrees'),
              h('div', { class: 'archived-empty__detail' }, 'Archive a worktree from the sidebar to keep it here.'),
            ),
          ]
        : archived.map((worktree) => this.row(worktree, workspaces))),
    )
  }

  private row(worktree: Workspace, workspaces: readonly Workspace[]): HTMLElement {
    const parent = workspaces.find((candidate) => candidate.id === worktree.parentID)
    const removing = this.removingIDs.has(worktree.id)
    return h(
      'div',
      { class: 'archived-row' },
      h(
        'div',
        { class: 'archived-row__main' },
        h('span', { class: 'archived-row__name' }, worktree.name),
        // Nothing at all when the parent is gone — a hand-edited orphan still has to be removable.
        parent === undefined ? null : h('span', { class: 'archived-row__parent' }, parent.name),
        worktree.archivedAt === null
          ? null
          : h(
              'span',
              { class: 'archived-row__retention' },
              retentionCaption(worktree.archivedAt, toReferenceDate(Date.now()), isPurgeableArchive(worktree)),
            ),
      ),
      // Both buttons give way to one spinner while the delete runs (`ArchivedWorktreesView.swift:133-140`),
      // rather than staying clickable: `Delete…` would re-confirm and Unarchive would race the removal.
      ...(removing
        ? [h('span', { class: 'archived-row__spinner', 'aria-hidden': 'true' })]
        : [
            h(
              'button',
              {
                class: 'archived-row__action',
                type: 'button',
                onClick: () => this.mutate({ op: 'unarchive', id: worktree.id }),
              },
              'Unarchive',
            ),
            h(
              'button',
              {
                // Quieter than Unarchive on purpose: one of these two is reversible and the other is not.
                class: 'archived-row__action archived-row__action--secondary',
                type: 'button',
                onClick: () => void this.delete(worktree),
              },
              // P6-R37: this replaces `Remove from StewardX…` rather than sitting beside it — the
              // flow already routes a plain worktree and an orphan straight to dropping the entry,
              // which is all the old button ever did. The ellipsis stays: it always confirms first.
              'Delete…',
            ),
          ]),
    )
  }

  /** The confirmation lives in main (`confirmPermanentDelete`), inside the flow's in-flight gate,
   *  so a second click cannot open a second prompt for one worktree.
   *
   *  A refusal is prepended rather than rendered in the list's place: the rows are still true, so
   *  replacing them with one error line would make a claim about the archive that isn't. The next
   *  successful read clears it. */
  private async delete(worktree: Workspace): Promise<void> {
    const refusal = await window.stewardx.worktrees.delete(worktree.id)
    if (refusal === null || this.disposed) return
    this.listEl.prepend(failureRow(refusal))
  }

  private mutate(mutation: Mutation): void {
    void window.stewardx.workspaces.mutate(mutation).catch((error: unknown) => {
      console.warn('Workspace mutation failed', error)
    })
  }

  dispose(): void {
    this.disposed = true
    for (const dispose of this.disposers) dispose()
    this.disposers.length = 0
    this.el.remove()
  }
}
