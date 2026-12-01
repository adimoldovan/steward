import { h, type View } from './dom.ts'
import { AppSettingsView } from './appSettings.ts'
import { ArchivedWorktreesView } from './archivedList.ts'
import { rootWorkspaces, worktreesOf, type Workspace } from '../shared/workspace.ts'
import type { TerminalState } from '../shared/session.ts'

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

/** "Good afternoon, Adi" for the account `adi`, or no name when there is none. */
export function greeting(hour: number, user: string = ''): string {
  const time = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening'
  return user === '' ? time : `${time}, ${user.charAt(0).toUpperCase()}${user.slice(1)}`
}

/** The line under the greeting: how many agents work, and how many wait for an answer. */
export function agentSummary(working: number, waiting: number): string {
  const parts = [working === 0 ? 'No agent is working' : `${working} ${working === 1 ? 'agent' : 'agents'} working`]
  if (waiting > 0) parts.push(`${waiting} waiting for your answer`)
  return parts.join(' · ')
}

function stat(label: string, value: number, live = false): HTMLElement {
  return h(
    'div',
    { class: 'home-stat' },
    h('dt', { class: 'home-stat__label' }, label),
    h('dd', { class: 'home-stat__value' }, String(value), live ? h('span', { class: 'home-stat__live', 'aria-hidden': 'true' }) : null),
  )
}

/** What the main area shows while no workspace is selected. */
export class HomeView implements View {
  readonly el: HTMLElement
  private readonly archived: ArchivedWorktreesView
  private readonly settings: AppSettingsView
  private readonly title = h('h1', { class: 'home-view__title' }, greeting(new Date().getHours(), window.steward.user))
  private readonly summary = h('p', { class: 'home-view__summary' })
  private readonly statsEl = h('dl', { class: 'home-stats' })
  private stats: WorkspaceStats = { workspaces: 0, worktrees: 0, parked: 0 }
  private agents: TerminalState = { running: [], attention: [], working: [], done: [], messages: {} }
  private sawAgentPush = false
  private readonly unsubscribe: () => void

  constructor(onAddWorkspace: () => void, onClaudeCommandSaved: () => void, onTasksFolderSaved: () => void = () => undefined) {
    this.settings = new AppSettingsView(onClaudeCommandSaved, onTasksFolderSaved)
    this.archived = new ArchivedWorktreesView((workspaces) => {
      this.stats = workspaceStats(workspaces)
      this.renderStats()
    })
    this.unsubscribe = window.steward.terminals.onState((state) => {
      this.sawAgentPush = true
      this.setAgents(state)
    })
    // A push that arrived while this read was out is newer, so the answer is dropped.
    window.steward.terminals
      .state()
      .then((state) => {
        if (!this.sawAgentPush) this.setAgents(state)
      })
      .catch(() => {})
    this.el = h(
      'div',
      { class: 'home-view', role: 'region', 'aria-label': 'Home' },
      h(
        'div',
        { class: 'home-view__content' },
        h(
          'div',
          { class: 'home-view__header' },
          h('div', { class: 'home-view__greeting' }, this.title, this.summary),
          h(
            'button',
            { type: 'button', class: 'panel-button panel-button--primary home-view__add', onClick: onAddWorkspace },
            h('i', { class: 'codicon codicon-add' }),
            'Add Workspace…',
          ),
        ),
        this.statsEl,
        h('div', { class: 'home-view__columns' }, this.settings.el, this.archived.el),
      ),
    )
    this.renderStats()
  }

  private setAgents(state: TerminalState): void {
    this.agents = state
    this.renderStats()
  }

  private renderStats(): void {
    const working = this.agents.working.length
    this.summary.textContent = agentSummary(working, this.agents.attention.length)
    this.statsEl.replaceChildren(
      stat('Workspaces', this.stats.workspaces),
      stat('Worktrees', this.stats.worktrees),
      stat('Parked', this.stats.parked),
      stat('Agents working', working, working > 0),
    )
  }

  /** Re-reads each time Home comes back: it lives as long as the window, and the retention captions
   *  are relative to now, so a list rendered hours ago would show a deadline that is no longer true. */
  show(): void {
    this.title.textContent = greeting(new Date().getHours(), window.steward.user)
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
    this.unsubscribe()
    this.archived.dispose()
    this.settings.dispose()
    this.el.remove()
  }
}
