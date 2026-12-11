import { formatRelative } from './relativeTime.ts'
import { h, type View } from './dom.ts'
import { ARCHIVE_RETENTION, isArchived, isPurgeableArchive, type Workspace } from '../shared/workspace.ts'
import type { Mutation } from '../shared/workspaceMutate.ts'
import { toReferenceDate } from '../shared/configFile.ts'

/**
 * The home view's Archived Worktrees section, which `View ▸ Show Archived Worktrees` scrolls to. Restore is a plain config mutation; `Delete…` is not — it runs
 * `WorktreeFlows.permanentlyDeleteWorktree` through `worktrees:delete`, which confirms and then
 * takes the worktree off disk with a non-force `git worktree remove`. If git refuses, the error
 * alert can offer Force Delete. Each row carries the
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

/** "archived 2 days ago": the age half of a row's caption. */
export function archivedAge(archivedAt: number, now: number): string {
  return `archived ${formatRelative(archivedAt - now, RELATIVE)}`
}

/** A deadline this close or closer draws its pill in the warning colour. */
const SOON = 2 * 24 * 60 * 60

/**
 * The deletion pill. `purgeable` is `isPurgeableArchive`'s answer for the same row: a row the purge
 * will never take gets no pill, since it must not promise a deletion that will not happen.
 */
export function deletionPill(
  archivedAt: number,
  now: number,
  purgeable: boolean,
  retention: number = ARCHIVE_RETENTION,
): { text: string; soon: boolean } | null {
  if (!purgeable) return null
  const remaining = archivedAt + retention - now
  // Past the deadline the next purge pass takes it; "deletes 2 hours ago" would read as done.
  if (remaining <= 0) return { text: 'Deletion pending', soon: true }
  return { text: `Deletes ${formatRelative(remaining, RELATIVE)}`, soon: remaining <= SOON }
}

/** How many archived rows show at first, and how many more each Show More adds. */
export const ARCHIVED_PAGE_SIZE = 10

function failureRow(message: string): HTMLElement {
  return h('div', { class: 'archived-failure', role: 'alert' }, h('i', { class: 'codicon codicon-warning' }), h('span', {}, message))
}
export class ArchivedWorktreesView implements View {
  readonly el: HTMLElement
  private readonly listEl: HTMLElement
  private readonly totalEl = h('span', { class: 'home-card__count' })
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
  /** How many of the newest archived rows render; Show More raises it. */
  private limit = ARCHIVED_PAGE_SIZE
  readonly ready: Promise<void>

  /** `onRead` gets every list this renders, so the home view's counts come from the same read. */
  constructor(private readonly onRead: (workspaces: readonly Workspace[]) => void = () => {}) {
    this.listEl = h('div', { class: 'archived-list' })
    this.el = h(
      'section',
      { class: 'home-card archived-section', role: 'region', 'aria-label': 'Archived Worktrees' },
      h(
        'div',
        { class: 'home-card__header' },
        h(
          'div',
          { class: 'home-card__titles' },
          h('h2', { class: 'home-card__title' }, 'Archived Worktrees'),
          h('p', { class: 'home-card__subtitle' }, `Deleted from disk ${ARCHIVE_RETENTION / (24 * 60 * 60)} days after archiving.`),
        ),
        this.totalEl,
      ),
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
    this.totalEl.textContent = archived.length === 0 ? '' : `${archived.length} total`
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
              class: 'archived-more',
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
            `Show ${Math.min(ARCHIVED_PAGE_SIZE, archived.length - this.limit)} more`,
          )]
        : []),
    )
  }

  private row(worktree: Workspace, workspaces: readonly Workspace[]): HTMLElement {
    const parent = workspaces.find((candidate) => candidate.id === worktree.parentID)
    const removing = this.removingIDs.has(worktree.id)
    const nameID = crypto.randomUUID()
    const now = toReferenceDate(Date.now())
    const pill = worktree.archivedAt === null ? null : deletionPill(worktree.archivedAt, now, isPurgeableArchive(worktree))
    const meta = [parent?.name, worktree.archivedAt === null ? undefined : archivedAge(worktree.archivedAt, now)].filter((part) => part !== undefined)
    return h(
      'div',
      {
        class: 'archived-row',
        role: 'group',
        'aria-labelledby': nameID,
        'aria-describedby': [meta.length > 0 && `${nameID}-meta`, pill !== null && `${nameID}-pill`].filter(Boolean).join(' ') || null,
      },
      h(
        'div',
        { class: 'archived-row__main' },
        h('span', { class: 'archived-row__name', id: nameID }, worktree.name),
        // No parent name when the parent is gone — a hand-edited orphan still has to be removable.
        meta.length === 0 ? null : h('span', { class: 'archived-row__meta', id: `${nameID}-meta` }, meta.join(' · ')),
      ),
      pill === null ? null : h('span', { class: 'archived-row__pill', id: `${nameID}-pill`, 'data-soon': pill.soon }, pill.text),
      // Both buttons give way to one spinner while the delete runs (`ArchivedWorktreesView.swift:133-140`),
      // rather than staying clickable: `Delete…` would re-confirm and Restore would race the removal.
      ...(removing
        ? [h('span', { class: 'archived-row__spinner', role: 'progressbar', 'aria-label': 'Deleting' })]
        : [
            h(
              'button',
              {
                class: 'archived-row__action',
                type: 'button',
                onClick: () => this.mutate({ op: 'unarchive', id: worktree.id }),
              },
              'Restore',
            ),
            h(
              'button',
              {
                // Quieter than Restore on purpose: one of these two is reversible and the other is not.
                class: 'archived-row__delete',
                type: 'button',
                // The ellipsis stays: it always confirms first.
                'aria-label': 'Delete…',
                title: 'Delete…',
                onClick: () => void this.delete(worktree),
              },
              h('i', { class: 'codicon codicon-trash' }),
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
