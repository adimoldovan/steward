import { formatRelative } from './relativeTime.ts'
import { h, type View } from './dom.ts'
import { ARCHIVE_RETENTION, isArchived, isPurgeableArchive, type Workspace } from '../shared/workspace.ts'
import type { Mutation } from '../shared/workspaceMutate.ts'
import { toReferenceDate } from '../shared/configFile.ts'

/**
 * The home view's Archived Worktrees section, which `View ▸ Show Archived Worktrees` scrolls to. Unarchive is a plain config mutation; `Delete…` is not — it runs
 * `WorktreeFlows.permanentlyDeleteWorktree` through `worktrees:delete`, which confirms and then
 * takes the worktree off disk with a non-force `git worktree remove`. Each row carries the
 * retention caption that says when the auto-purge will do
 * the same thing unasked.
 */

/**
 * "Archived <ago> · deletes <when>", a port of `ArchivedWorktreesView.swift:145-156`. Every value
 * here is in reference-date **seconds**, and both halves are differences on that one clock, so
 * nothing has to be converted to a `Date` at all — `Intl.RelativeTimeFormat` takes the delta.
 *
 * Built into the runtime, not a date library; the shipped-dependency budget is five and
 * full. The wording can drift a little from `RelativeDateTimeFormatter`'s and that is accepted.
 *
 * `numeric: 'always'` so a day out reads "in 1 day" rather than "tomorrow": the caption is a
 * deadline, and "tomorrow" alongside "Archived 6 days ago" reads as a different kind of claim. */
const RELATIVE = new Intl.RelativeTimeFormat(undefined, { numeric: 'always', style: 'long' })

/**
 * `purgeable` is `isPurgeableArchive`'s answer for the same row. A row the purge will never
 * take gets the age and no deadline: a caption must not promise a deletion that will not happen.
 */
export function retentionCaption(
  archivedAt: number,
  now: number,
  purgeable: boolean,
  retention: number = ARCHIVE_RETENTION,
): string {
  const archived = `Archived ${formatRelative(archivedAt - now, RELATIVE)}`
  if (!purgeable) return archived
  const remaining = archivedAt + retention - now
  // Past the deadline the next purge pass takes it; "deletes 2 hours ago" would read as done.
  return remaining > 0 ? `${archived} · deletes ${formatRelative(remaining, RELATIVE)}` : `${archived} · deletion pending`
}

/** How many archived rows show at first, and how many more each Load More adds. */
export const ARCHIVED_PAGE_SIZE = 10

function failureRow(message: string): HTMLElement {
  return h('div', { class: 'archived-failure', role: 'alert' }, h('i', { class: 'codicon codicon-warning' }), h('span', {}, message))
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
  /** How many of the newest archived rows render; Load More raises it. */
  private limit = ARCHIVED_PAGE_SIZE
  readonly ready: Promise<void>

  /** `onRead` gets every list this renders, so the home view's counts come from the same read. */
  constructor(private readonly onRead: (workspaces: readonly Workspace[]) => void = () => {}) {
    this.listEl = h('div', { class: 'archived-list' })
    this.el = h(
      'section',
      { class: 'archived-section', role: 'region', 'aria-label': 'Archived Worktrees' },
      h('h2', { class: 'home-view__heading' }, 'Archived Worktrees'),
      this.listEl,
    )
    this.disposers.push(window.steward.workspaces.onChanged(() => void this.load()))
    // Disposed on the same path as the rest: a delete started here pushes its in-flight set
    // through this channel, and the rows have to follow it.
    this.disposers.push(
      window.steward.worktrees.onStateChanged((state) => {
        this.removingIDs = new Set(state.removingIDs)
        if (this.rendered) this.render(this.workspaces)
      }),
    )
    this.ready = this.load()
  }

  async load(): Promise<void> {
    const generation = (this.loadGeneration += 1)
    const result = await window.steward.workspaces.read()
    if (this.disposed || generation !== this.loadGeneration) return
    if (result.ok) {
      this.rendered = true
      this.render(result.workspaces)
      return
    }
    // A failed read leaves what is on screen alone: an emptied list would read as "nothing is
    // archived", which is a different claim. With nothing on screen yet there is nothing to keep,
    // and the sidebar's banner says nothing about this section — so say it here instead.
    if (!this.rendered) this.renderFailure(result.error)
  }

  private renderFailure(error: string): void {
    this.listEl.replaceChildren(failureRow(error))
  }

  private render(workspaces: readonly Workspace[]): void {
    this.workspaces = workspaces
    this.onRead(workspaces)
    const archived = workspaces.filter(isArchived).sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0))
    this.listEl.replaceChildren(
      ...(archived.length === 0
        ? [
            h(
              'div',
              { class: 'archived-empty' },
              h('div', { class: 'archived-empty__title', role: 'heading', 'aria-level': 3 }, 'No Archived Worktrees'),
              h('div', { class: 'archived-empty__detail' }, 'Archive a worktree from the sidebar to keep it here.'),
            ),
          ]
        : archived.slice(0, this.limit).map((worktree) => this.row(worktree, workspaces))),
      ...(archived.length > this.limit
        ? [h(
            'button',
            {
              class: 'panel-button archived-more',
              type: 'button',
              onClick: () => {
                const firstNew = this.limit
                this.limit += ARCHIVED_PAGE_SIZE
                this.render(this.workspaces)
                // The render replaced the focused button; keep a keyboard user's place.
                const next =
                  this.listEl.querySelector<HTMLElement>('.archived-more') ??
                  [...this.listEl.querySelectorAll('.archived-row')]
                    .slice(firstNew)
                    .map((row) => row.querySelector<HTMLElement>('button'))
                    .find((button) => button !== null)
                next?.focus()
              },
            },
            `Load More (${archived.length - this.limit} left)`,
          )]
        : []),
    )
  }

  private row(worktree: Workspace, workspaces: readonly Workspace[]): HTMLElement {
    const parent = workspaces.find((candidate) => candidate.id === worktree.parentID)
    const removing = this.removingIDs.has(worktree.id)
    const nameID = crypto.randomUUID()
    return h(
      'div',
      { class: 'archived-row', role: 'group', 'aria-labelledby': nameID },
      h(
        'div',
        { class: 'archived-row__main' },
        h('span', { class: 'archived-row__name', id: nameID }, worktree.name),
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
              // The ellipsis stays: it always confirms first.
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
    const refusal = await window.steward.worktrees.delete(worktree.id)
    if (refusal === null || this.disposed) return
    this.listEl.prepend(failureRow(refusal))
  }

  private mutate(mutation: Mutation): void {
    void window.steward.workspaces.mutate(mutation).catch((error: unknown) => {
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
