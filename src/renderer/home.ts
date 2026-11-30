import { h, type View } from './dom.ts'
import { AppSettingsView } from './appSettings.ts'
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
  private readonly settings: AppSettingsView

  constructor(onAddWorkspace: () => void, onClaudeCommandSaved: () => void, onTasksFolderSaved: () => void = () => undefined) {
    this.settings = new AppSettingsView(onClaudeCommandSaved, onTasksFolderSaved)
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
      { class: 'home-view', role: 'region', 'aria-label': 'Home' },
      h(
        'div',
        { class: 'home-view__content' },
        h('h1', { class: 'home-view__title' }, 'Welcome to Steward'),
        h(
          'button',
          { type: 'button', class: 'panel-button panel-button--primary home-view__add', onClick: onAddWorkspace },
          'Add Workspace…',
        ),
        statsEl,
        h('div', { class: 'home-view__columns' }, this.settings.el, this.archived.el),
      ),
    )
  }

  /** Re-reads each time Home comes back: it lives as long as the window, and the retention captions
   *  are relative to now, so a list rendered hours ago would show a deadline that is no longer true. */
  show(): void {
    void this.archived.load()
    void this.settings.load().catch(() => {})
  }

  /** Blurs a focused field, so its `change` saves it: hiding the field or quitting fires no blur. */
  commitEdits(): void {
    const focused = document.activeElement
    if (focused instanceof HTMLElement && this.el.contains(focused)) focused.blur()
  }

  /** Focuses after the read, since a read leaves a focused field alone. */
  showSettings(): void {
    void this.archived.load()
    this.settings.el.scrollIntoView({ block: 'start' })
    void this.settings
      .load()
      .catch(() => {})
      .then(() => this.settings.focus())
  }

  showArchived(): void {
    this.show()
    this.archived.el.scrollIntoView({ block: 'start' })
  }

  dispose(): void {
    this.archived.dispose()
    this.settings.dispose()
    this.el.remove()
  }
}
