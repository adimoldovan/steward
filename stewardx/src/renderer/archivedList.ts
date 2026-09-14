import { h, type View } from './dom.ts'
import { isArchived, type Workspace } from '../shared/workspace.ts'
import type { Mutation } from '../shared/workspaceMutate.ts'

/**
 * `View ▸ Show Archived Worktrees` — a modal over the sidebar, as Steward's is (survey §4), not an
 * inline section. Unarchive and Remove are both config-only: P5-R20 drops Steward's permanent
 * delete and its one-week purge, so there is no retention caption to show and nothing here runs
 * `git worktree remove`.
 */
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
  readonly ready: Promise<void>

  constructor(private readonly onClose: () => void) {
    this.listEl = h('div', { class: 'archived-list' })
    this.el = h(
      'div',
      { class: 'archived-modal', role: 'dialog', 'aria-label': 'Archived Worktrees' },
      h(
        'div',
        { class: 'archived-modal__panel' },
        h('div', { class: 'archived-modal__title' }, 'Archived Worktrees'),
        this.listEl,
        h(
          'div',
          { class: 'archived-modal__footer' },
          h('button', { class: 'archived-modal__done', type: 'button', onClick: () => this.close() }, 'Done'),
        ),
      ),
    )
    this.disposers.push(window.stewardx.workspaces.onChanged(() => void this.load()))
    document.addEventListener('keydown', this.onKey, true)
    this.disposers.push(() => document.removeEventListener('keydown', this.onKey, true))
    this.ready = this.load()
  }

  private readonly onKey = (event: Event): void => {
    if (event instanceof KeyboardEvent && event.key === 'Escape') this.close()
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
    this.listEl.replaceChildren(
      h(
        'div',
        { class: 'archived-failure' },
        h('i', { class: 'codicon codicon-warning' }),
        h('span', {}, error),
      ),
    )
  }

  private render(workspaces: readonly Workspace[]): void {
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
    return h(
      'div',
      { class: 'archived-row' },
      h(
        'div',
        { class: 'archived-row__main' },
        h('span', { class: 'archived-row__name' }, worktree.name),
        // Nothing at all when the parent is gone — a hand-edited orphan still has to be removable.
        parent === undefined ? null : h('span', { class: 'archived-row__parent' }, parent.name),
      ),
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
          onClick: () => void this.confirmRemove(worktree),
        },
        'Remove from StewardX…',
      ),
    )
  }

  private async confirmRemove(worktree: Workspace): Promise<void> {
    if (!(await window.stewardx.workspaces.confirmRemove(worktree.id))) return
    this.mutate({ op: 'remove', ids: [worktree.id] })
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
