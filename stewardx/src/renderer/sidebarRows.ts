import { h, onEnterOrSpace, onlyMouse, type View } from './dom.ts'
import type { AutoPullStatus } from '../shared/autoPull.ts'
import type { SidebarItem } from '../shared/sidebarItems.ts'
import { WORK_STATUS_ICON, WORK_STATUS_LABEL, type NameStyle } from '../shared/status.ts'
import type { WorkStatus } from '../shared/workspace.ts'
import { worktreeLabels } from '../shared/worktreeLabels.ts'

/**
 * The row's work-status marker (survey §3, f-199): a small tinted glyph, not a name color — a third
 * name color would collide with the running/attention channel `nameStyle` already owns. `null` for
 * no status, so `h`'s child filter drops it outright rather than rendering an empty node.
 */
function workStatusBadge(status: WorkStatus | null): HTMLElement | null {
  if (status === null) return null
  return h('i', {
    class: `codicon codicon-${WORK_STATUS_ICON[status]} sidebar-work-status-badge sidebar-work-status-badge--${status}`,
    title: WORK_STATUS_LABEL[status],
  })
}

/**
 * Auto-pull's passive marker (f-171, `AutoPullStatusIndicator`), beside the name: a spinning sync
 * glyph while a pull runs, a warning carrying git's own message in its tooltip after one fails, and
 * nothing when idle. Never an alert — a persistently failing pull is surfaced here instead of
 * leaving the user believing the branch is current.
 */
function autoPullBadge(status: AutoPullStatus | null): HTMLElement | null {
  if (status === null) return null
  if (status.kind === 'inProgress') {
    return h('i', {
      class: 'codicon codicon-sync codicon-modifier-spin sidebar-auto-pull-badge',
      title: 'Auto-pulling this branch from origin…',
      'aria-label': 'Auto-pull in progress',
    })
  }
  return h('i', {
    class: 'codicon codicon-warning sidebar-auto-pull-badge sidebar-auto-pull-badge--failed',
    title: status.message,
    'aria-label': `Auto-pull failed: ${status.message}`,
  })
}

function basicView(el: HTMLElement): View {
  return { el, dispose: () => el.remove() }
}

/** The worktree's own directory leaf — the label's fallback when the branch is unknown. */
function directoryName(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  const slash = trimmed.lastIndexOf('/')
  return slash === -1 ? trimmed : trimmed.slice(slash + 1)
}

export interface GroupHeaderOptions {
  collapsed: boolean
  needsAttention: boolean
  onToggle: () => void
}

export function groupHeaderRow(
  item: Extract<SidebarItem, { kind: 'group' }>,
  options: GroupHeaderOptions,
): View {
  const style: NameStyle = options.needsAttention ? 'attention' : 'idle'
  const el = h(
    'div',
    {
      class: 'sidebar-row sidebar-row--group',
      role: 'button',
      tabindex: 0,
      'aria-expanded': String(!options.collapsed),
      onClick: options.onToggle,
      onKeydown: onEnterOrSpace(options.onToggle),
    },
    h('i', { class: `codicon codicon-chevron-${options.collapsed ? 'right' : 'down'} sidebar-row__icon` }),
    h('span', { class: `sidebar-row__label name-${style}` }, `${item.name} (${item.count})`),
  )
  return basicView(el)
}

/** Port of `WorkspaceListView.swift:588-607`/`addWorktreeButton` (`:1902-1922`), survey-sheet-and-ui
 *  §9. `null` — not a disabled button — while the row can't host one (P5-R19): a disabled "+" would
 *  show an affordance Steward never shows. */
function addWorktreeControl(isGitRepo: boolean, onAddWorktree: ((shiftHeld: boolean) => void) | null, isCreating: boolean): HTMLElement | null {
  if (onAddWorktree === null) return null
  if (isCreating) return h('span', { class: 'sidebar-add-worktree-spinner', 'aria-hidden': 'true' })
  const title = isGitRepo
    ? 'Create a git worktree of this repository (hold ⇧ to skip the picker and make a blank one)'
    : 'Create a parallel worktree that shares this folder — its own terminal, files, and browser (hold ⇧ to skip the picker and make a randomly named one)'
  return h(
    'button',
    {
      class: 'sidebar-add-worktree',
      type: 'button',
      'aria-label': 'Add worktree',
      title,
      // Steward uses `.borderless` so the click hits only the button, not the enclosing selectable
      // row; here that's `stopPropagation` (§4.5) — without it the click both adds a worktree and
      // selects the row, reordering panes underneath the user.
      onClick: (event: Event) => {
        event.stopPropagation()
        onAddWorktree((event as MouseEvent).shiftKey)
      },
    },
    h('i', { class: 'codicon codicon-add' }),
  )
}

export interface WorkspaceRowOptions {
  selected: boolean
  /** Off entirely when reordering is refused (P5-R24); the handlers live on the list, not the row. */
  draggable: boolean
  isGitRepo: boolean
  style: NameStyle
  onSelect: () => void
  onContextMenu: (event: MouseEvent) => void
  /** `shiftHeld` read from the click event, not stored (§4.3). `null` hides the button outright. */
  onAddWorktree: ((shiftHeld: boolean) => void) | null
  /** While true, a spinner takes the button's place — Steward swaps in a `ProgressView`, not a
   *  disabled button. */
  isCreatingWorktree: boolean
  /** This workspace's auto-pull state, or `null` for nothing to show. */
  autoPullStatus: AutoPullStatus | null
}

export function workspaceRow(
  item: Extract<SidebarItem, { kind: 'workspace' }>,
  options: WorkspaceRowOptions,
): View {
  const el = h(
    'div',
    {
      class: `sidebar-row sidebar-row--workspace${options.selected ? ' sidebar-row--selected' : ''}`,
      draggable: options.draggable,
      role: 'button',
      tabindex: 0,
      onClick: options.onSelect,
      onKeydown: onEnterOrSpace(options.onSelect),
      onContextmenu: onlyMouse(options.onContextMenu),
    },
    h(
      'div',
      { class: 'sidebar-row__main' },
      h('span', { class: `sidebar-name name-${options.style}` }, item.workspace.name),
      autoPullBadge(options.autoPullStatus),
      workStatusBadge(item.workspace.workStatus),
      options.isGitRepo ? h('i', { class: 'codicon codicon-source-control sidebar-git-badge' }) : null,
      addWorktreeControl(options.isGitRepo, options.onAddWorktree, options.isCreatingWorktree),
    ),
    h('div', { class: 'sidebar-path' }, item.workspace.displayPath ?? item.workspace.path),
  )
  return basicView(el)
}

export interface WorktreeRowOptions {
  selected: boolean
  style: NameStyle
  /** The worktree's checked-out branch, from the branch cache — `null` before the first refresh
   *  lands, or when the cache holds no answer for this id (a plain worktree, one git couldn't read). */
  branch: string | null
  /** A flow is in flight for this worktree — its archive's dirty check, or a permanent delete.
   *  A trailing spinner, matching the "+"'s: Steward swaps in a `ProgressView` the same way. */
  busy: boolean
  /** This worktree's auto-pull state, or `null` for nothing to show. */
  autoPullStatus: AutoPullStatus | null
  onSelect: () => void
  onContextMenu: (event: MouseEvent) => void
}

export function worktreeRow(
  item: Extract<SidebarItem, { kind: 'worktree' }>,
  options: WorktreeRowOptions,
): View {
  const icon = item.workspace.plainWorktree ? 'files' : 'git-branch'
  const labels = worktreeLabels({ branch: options.branch, directory: directoryName(item.workspace.path) })
  const el = h(
    'div',
    {
      class: `sidebar-row sidebar-row--worktree${options.selected ? ' sidebar-row--selected' : ''}`,
      role: 'button',
      tabindex: 0,
      onClick: options.onSelect,
      onKeydown: onEnterOrSpace(options.onSelect),
      onContextmenu: onlyMouse(options.onContextMenu),
    },
    h(
      'div',
      { class: 'sidebar-row__main' },
      h('i', { class: `codicon codicon-${icon} sidebar-row__icon` }),
      h('span', { class: `sidebar-name name-${options.style}` }, labels.primary),
      autoPullBadge(options.autoPullStatus),
      workStatusBadge(item.workspace.workStatus),
      options.busy ? h('span', { class: 'sidebar-row-spinner', 'aria-hidden': 'true' }) : null,
    ),
    // The worktree's directory, shown only when it no longer matches the branch: a `git branch -m`
    // moves the label off the folder, and this caption is what keeps the folder findable from here.
    labels.secondary !== null ? h('div', { class: 'sidebar-row__secondary' }, labels.secondary) : null,
  )
  return basicView(el)
}
