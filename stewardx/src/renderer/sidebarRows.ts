import { h, type View } from './dom.ts'
import type { SidebarItem } from '../shared/sidebarItems.ts'
import type { NameStyle } from '../shared/status.ts'
import { worktreeLabels } from '../shared/worktreeLabels.ts'

function basicView(el: HTMLElement): View {
  return { el, dispose: () => el.remove() }
}

/** Phase 1 has no git data on the worktree itself, only the directory name from its path. */
function directoryName(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  const slash = trimmed.lastIndexOf('/')
  return slash === -1 ? trimmed : trimmed.slice(slash + 1)
}

export interface GroupHeaderOptions {
  collapsed: boolean
  onToggle: () => void
}

export function groupHeaderRow(
  item: Extract<SidebarItem, { kind: 'group' }>,
  options: GroupHeaderOptions,
): View {
  const el = h(
    'div',
    { class: 'sidebar-row sidebar-row--group', role: 'button', onClick: options.onToggle },
    h('i', { class: `codicon codicon-chevron-${options.collapsed ? 'right' : 'down'} sidebar-row__icon` }),
    h('span', { class: 'sidebar-row__label' }, `${item.name} (${item.count})`),
  )
  return basicView(el)
}

export interface RowOptions {
  selected: boolean
  isGitRepo: boolean
  style: NameStyle
  onSelect: () => void
}

export function workspaceRow(
  item: Extract<SidebarItem, { kind: 'workspace' }>,
  options: RowOptions,
): View {
  const el = h(
    'div',
    {
      class: `sidebar-row sidebar-row--workspace${options.selected ? ' sidebar-row--selected' : ''}`,
      role: 'button',
      onClick: options.onSelect,
    },
    h(
      'div',
      { class: 'sidebar-row__main' },
      h('span', { class: `sidebar-name name-${options.style}` }, item.workspace.name),
      options.isGitRepo ? h('i', { class: 'codicon codicon-source-control sidebar-git-badge' }) : null,
    ),
    h('div', { class: 'sidebar-path' }, item.workspace.path),
  )
  return basicView(el)
}

export function worktreeRow(item: Extract<SidebarItem, { kind: 'worktree' }>, options: RowOptions): View {
  const icon = options.isGitRepo ? 'git-branch' : 'files'
  const labels = worktreeLabels({ branch: null, directory: directoryName(item.workspace.path) })
  const el = h(
    'div',
    {
      class: `sidebar-row sidebar-row--worktree${options.selected ? ' sidebar-row--selected' : ''}`,
      role: 'button',
      onClick: options.onSelect,
    },
    h('i', { class: `codicon codicon-${icon} sidebar-row__icon` }),
    h('span', { class: `sidebar-name name-${options.style}` }, labels.primary),
  )
  return basicView(el)
}
