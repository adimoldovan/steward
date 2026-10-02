import { h, type View } from './dom.ts'
import { ArchivedWorktreesView } from './archivedList.ts'
import { rootWorkspaces, worktreesOf, type Workspace } from '../shared/workspace.ts'

export interface WorkspaceStats {
  readonly workspaces: number
  readonly worktrees: number
  readonly parked: number
}

/** Counts the rows the sidebar draws, through the same two functions: a root is counted even when
 *  archived by hand, since the sidebar still draws it, and an archived worktree is not. */
export function workspaceStats(list: readonly Workspace[]): WorkspaceStats {
  const roots = rootWorkspaces(list)
  const worktrees = roots.flatMap((root) => worktreesOf(list, root.id))
  return {
    workspaces: roots.length,
    worktrees: worktrees.length,
    parked: [...roots, ...worktrees].filter((workspace) => workspace.parked).length,
  }
}

function stat(label: string, value: number): HTMLElement {
  return h('div', { class: 'home-stat' }, h('dt', { class: 'home-stat__label' }, label), h('dd', { class: 'home-stat__value' }, String(value)))
}

/** What the main area shows while no workspace is selected. */
export class HomeView implements View {
  readonly el: HTMLElement
  private readonly archived: ArchivedWorktreesView

  constructor(onAddWorkspace: () => void) {
    const statsEl = h('dl', { class: 'home-stats' })
    this.archived = new ArchivedWorktreesView((workspaces) => {
      const stats = workspaceStats(workspaces)
      statsEl.replaceChildren(
        stat('Workspaces', stats.workspaces),
        stat('Worktrees', stats.worktrees),
        stat('Parked', stats.parked),
      )
    })
    this.el = h(
      'div',
      { class: 'home-view' },
      h(
        'div',
        { class: 'home-view__content' },
        h('h1', { class: 'home-view__title' }, 'Welcome to StewardX'),
        h(
          'button',
          { type: 'button', class: 'panel-button panel-button--primary home-view__add', onClick: onAddWorkspace },
          'Add Workspace…',
        ),
        statsEl,
        this.archived.el,
      ),
    )
  }

  /** Re-reads each time Home comes back: it lives as long as the window, and the retention captions
   *  are relative to now, so a list rendered hours ago would show a deadline that is no longer true. */
  show(): void {
    void this.archived.load()
  }

  showArchived(): void {
    this.show()
    this.archived.el.scrollIntoView({ block: 'start' })
  }

  dispose(): void {
    this.archived.dispose()
    this.el.remove()
  }
}
