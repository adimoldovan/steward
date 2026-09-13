import { h, type View } from './dom.ts'
import { isArchived, type Workspace } from '../shared/workspace.ts'
import type { Mutation } from '../shared/workspaceMutate.ts'

/**
 * `View ▸ Archived Worktrees…` — a modal over the sidebar, as Steward's is (survey §4), not an
 * inline section. Unarchive and Remove are both config-only: P5-R20 drops Steward's permanent
 * delete and its one-week purge, so there is no retention caption to show and nothing here runs
 * `git worktree remove`.
 */
export class ArchivedWorktreesView implements View {
  readonly el: HTMLElement
  private readonly listEl: HTMLElement
  private readonly disposers: Array<() => void> = []
  private disposed = false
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
    const result = await window.stewardx.workspaces.read()
    // A failed read leaves the list as it stands: the sidebar's banner already reports it, and an
    // emptied modal would read as "nothing is archived", which is a different claim.
    if (this.disposed || !result.ok) return
    this.render(result.workspaces)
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
          class: 'archived-row__action',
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
