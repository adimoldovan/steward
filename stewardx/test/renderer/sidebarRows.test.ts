import { describe, expect, it, vi } from 'vitest'
import { groupHeaderRow, workspaceRow, worktreeRow } from '../../src/renderer/sidebarRows.ts'
import type { SidebarItem } from '../../src/shared/sidebarItems.ts'
import type { Workspace } from '../../src/shared/workspace.ts'

function workspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: 'a',
    name: 'steward',
    path: '~/code/steward',
    parentID: null,
    group: null,
    archivedAt: null,
    ...overrides,
  }
}

describe('groupHeaderRow', () => {
  it('shows the name and count, chevron-right when folded', () => {
    const item: SidebarItem = { kind: 'group', name: 'Work', count: 2, needsAttention: false, firstRootID: 'a', id: 'steward.group:Work' }
    const onToggle = vi.fn()
    const row = groupHeaderRow(item, { collapsed: true, onToggle })
    expect(row.el.textContent).toContain('Work (2)')
    expect(row.el.querySelector('.codicon-chevron-right')).not.toBeNull()
    expect(row.el.querySelector('.codicon-chevron-down')).toBeNull()
  })

  it('flips to chevron-down when open, and toggling calls back', () => {
    const item: SidebarItem = { kind: 'group', name: 'Work', count: 2, needsAttention: false, firstRootID: 'a', id: 'steward.group:Work' }
    const onToggle = vi.fn()
    const row = groupHeaderRow(item, { collapsed: false, onToggle })
    expect(row.el.querySelector('.codicon-chevron-down')).not.toBeNull()
    row.el.dispatchEvent(new Event('click', { bubbles: true }))
    expect(onToggle).toHaveBeenCalledOnce()
  })
})

describe('workspaceRow', () => {
  it('shows the name and path, and the name-style class', () => {
    const item: SidebarItem = { kind: 'workspace', workspace: workspace(), id: 'a' }
    const row = workspaceRow(item, { selected: false, isGitRepo: false, style: 'idle', onSelect: vi.fn() })
    expect(row.el.textContent).toContain('steward')
    expect(row.el.textContent).toContain('~/code/steward')
    expect(row.el.querySelector('.name-idle')).not.toBeNull()
    expect(row.el.querySelector('.codicon-source-control')).toBeNull()
  })

  it('shows the git badge only when the workspace is a git repo', () => {
    const item: SidebarItem = { kind: 'workspace', workspace: workspace(), id: 'a' }
    const row = workspaceRow(item, { selected: false, isGitRepo: true, style: 'running', onSelect: vi.fn() })
    expect(row.el.querySelector('.codicon-source-control')).not.toBeNull()
    expect(row.el.querySelector('.name-running')).not.toBeNull()
  })

  it('calls onSelect when clicked', () => {
    const onSelect = vi.fn()
    const item: SidebarItem = { kind: 'workspace', workspace: workspace(), id: 'a' }
    const row = workspaceRow(item, { selected: false, isGitRepo: false, style: 'idle', onSelect })
    row.el.dispatchEvent(new Event('click', { bubbles: true }))
    expect(onSelect).toHaveBeenCalledOnce()
  })
})

describe('worktreeRow', () => {
  it('shows the primary label from worktreeLabels, using the directory name', () => {
    const item: SidebarItem = {
      kind: 'worktree',
      workspace: workspace({ id: 'a1', path: '~/code/steward/fix-thing', parentID: 'a' }),
      id: 'a1',
    }
    const row = worktreeRow(item, { selected: false, isGitRepo: true, style: 'idle', onSelect: vi.fn() })
    expect(row.el.textContent).toContain('fix-thing')
    expect(row.el.querySelector('.codicon-git-branch')).not.toBeNull()
    expect(row.el.querySelector('.name-idle')).not.toBeNull()
  })

  it('uses the files codicon for a non-git worktree', () => {
    const item: SidebarItem = {
      kind: 'worktree',
      workspace: workspace({ id: 'a1', path: '~/code/steward/fix-thing', parentID: 'a' }),
      id: 'a1',
    }
    const row = worktreeRow(item, { selected: false, isGitRepo: false, style: 'attention', onSelect: vi.fn() })
    expect(row.el.querySelector('.codicon-files')).not.toBeNull()
    expect(row.el.querySelector('.name-attention')).not.toBeNull()
  })
})
