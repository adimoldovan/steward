import { beforeEach, describe, expect, it, vi } from 'vitest'
import { groupHeaderRow, workspaceRow, worktreeRow, type WorktreeRowOptions } from '../../../src/renderer/sidebarRows.ts'
import type { SidebarItem } from '../../../src/shared/sidebarItems.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'
import type { WorktreePullRequest } from '../../../src/shared/worktreePullRequest.ts'

const NO_PR = { pullRequest: null, ciStatus: null, approval: null, rechecking: false } as const

function workspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: 'a',
    name: 'steward',
    path: '~/code/steward',
    parentID: null,
    group: null,
    archivedAt: null,
    plainWorktree: false,
    claudeCommand: null,
    remoteCommand: null,
    ghCommand: null,
    browserURL: null,
    workStatus: null,
    parked: false,
    autoPullOnActivate: null,
    issuesEnabled: null,
    issueSource: null,
    fizzyBoardID: null,
    pullRequestsEnabled: null,
    pullRequestsFilter: null,
    commands: null,
    ...overrides,
  }
}

describe('groupHeaderRow', () => {
  it('shows the name and count, chevron-right when folded', () => {
    const item: SidebarItem = { kind: 'group', name: 'Work', rootIDs: ['a', 'b'], needsAttention: false, id: 'steward.group:Work' }
    const onToggle = vi.fn()
    const row = groupHeaderRow(item, { collapsed: true, needsAttention: false, draggable: false, onToggle })
    expect(row.el.textContent).toContain('Work (2)')
    expect(row.el.querySelector('.codicon-chevron-right')).not.toBeNull()
    expect(row.el.querySelector('.codicon-chevron-down')).toBeNull()
    expect(row.el.querySelector('.name-idle')).not.toBeNull()
  })

  it('flips to chevron-down when open, and toggling calls back', () => {
    const item: SidebarItem = { kind: 'group', name: 'Work', rootIDs: ['a', 'b'], needsAttention: false, id: 'steward.group:Work' }
    const onToggle = vi.fn()
    const row = groupHeaderRow(item, { collapsed: false, needsAttention: false, draggable: false, onToggle })
    expect(row.el.querySelector('.codicon-chevron-down')).not.toBeNull()
    row.el.dispatchEvent(new Event('click', { bubbles: true }))
    expect(onToggle).toHaveBeenCalledOnce()
  })

  it('carries the attention name-style class when needsAttention is set', () => {
    const item: SidebarItem = { kind: 'group', name: 'Work', rootIDs: ['a', 'b'], needsAttention: true, id: 'steward.group:Work' }
    const row = groupHeaderRow(item, { collapsed: true, needsAttention: true, draggable: false, onToggle: vi.fn() })
    expect(row.el.querySelector('.name-attention')).not.toBeNull()
  })

  it('is focusable via keyboard', () => {
    const row = groupHeaderRow(
      { kind: 'group', name: 'Work', rootIDs: ['a', 'b'], needsAttention: false, id: 'steward.group:Work' },
      { collapsed: true, needsAttention: false, draggable: false, onToggle: vi.fn() },
    )
    expect(row.el.getAttribute('tabindex')).toBe('0')
  })

  it('carries aria-expanded reflecting the collapsed state', () => {
    const item: SidebarItem = { kind: 'group', name: 'Work', rootIDs: ['a', 'b'], needsAttention: false, id: 'steward.group:Work' }
    const collapsed = groupHeaderRow(item, { collapsed: true, needsAttention: false, draggable: false, onToggle: vi.fn() })
    const open = groupHeaderRow(item, { collapsed: false, needsAttention: false, draggable: false, onToggle: vi.fn() })
    expect(collapsed.el.getAttribute('aria-expanded')).toBe('false')
    expect(open.el.getAttribute('aria-expanded')).toBe('true')
  })

  it('toggles on Enter and Space, not on other keys', () => {
    const item: SidebarItem = { kind: 'group', name: 'Work', rootIDs: ['a', 'b'], needsAttention: false, id: 'steward.group:Work' }
    const onToggle = vi.fn()
    const row = groupHeaderRow(item, { collapsed: true, needsAttention: false, draggable: false, onToggle })
    row.el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    row.el.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }))
    row.el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    expect(onToggle).toHaveBeenCalledTimes(2)
  })
})

describe('workspaceRow', () => {
  it('shows the name and path, and the name-style class', () => {
    const item: SidebarItem = { kind: 'workspace', workspace: workspace(), id: 'a', worktreeCount: 0, hiddenAttention: false }
    const row = workspaceRow(item, { draggable: false, selected: false, isGitRepo: false, style: 'idle', onSelect: vi.fn(), onContextMenu: vi.fn(), onAddWorktree: null, isCreatingWorktree: false, autoPullStatus: null, folded: false, onToggleFold: vi.fn(), logoURL: null })
    expect(row.el.textContent).toContain('steward')
    expect(row.el.textContent).toContain('~/code/steward')
    expect(row.el.querySelector('.name-idle')).not.toBeNull()
    expect(row.el.querySelector('.sidebar-git-badge')).toBeNull()
  })

  it('shows displayPath, not the expanded path, when the bridge sends both', () => {
    const item: SidebarItem = {
      kind: 'workspace',
      workspace: workspace({ path: '/Users/adi/code/steward', displayPath: '~/code/steward' }),
      id: 'a',
      worktreeCount: 0,
      hiddenAttention: false,
    }
    const row = workspaceRow(item, { draggable: false, selected: false, isGitRepo: false, style: 'idle', onSelect: vi.fn(), onContextMenu: vi.fn(), onAddWorktree: null, isCreatingWorktree: false, autoPullStatus: null, folded: false, onToggleFold: vi.fn(), logoURL: null })
    expect(row.el.textContent).toContain('~/code/steward')
    expect(row.el.textContent).not.toContain('/Users/adi/code/steward')
  })

  it('shows the git badge only when the workspace is a git repo', () => {
    const item: SidebarItem = { kind: 'workspace', workspace: workspace(), id: 'a', worktreeCount: 0, hiddenAttention: false }
    const row = workspaceRow(item, { draggable: false, selected: false, isGitRepo: true, style: 'running', onSelect: vi.fn(), onContextMenu: vi.fn(), onAddWorktree: null, isCreatingWorktree: false, autoPullStatus: null, folded: false, onToggleFold: vi.fn(), logoURL: null })
    expect(row.el.querySelector('.sidebar-git-badge')).not.toBeNull()
    expect(row.el.querySelector('.name-running')).not.toBeNull()
  })

  it('calls onSelect when clicked', () => {
    const onSelect = vi.fn()
    const item: SidebarItem = { kind: 'workspace', workspace: workspace(), id: 'a', worktreeCount: 0, hiddenAttention: false }
    const row = workspaceRow(item, { draggable: false, selected: false, isGitRepo: false, style: 'idle', onSelect, onContextMenu: vi.fn(), onAddWorktree: null, isCreatingWorktree: false, autoPullStatus: null, folded: false, onToggleFold: vi.fn(), logoURL: null })
    row.el.dispatchEvent(new Event('click', { bubbles: true }))
    expect(onSelect).toHaveBeenCalledOnce()
  })

  it('shows no work-status badge when there is no status', () => {
    const item: SidebarItem = { kind: 'workspace', workspace: workspace(), id: 'a', worktreeCount: 0, hiddenAttention: false }
    const row = workspaceRow(item, { draggable: false, selected: false, isGitRepo: false, style: 'idle', onSelect: vi.fn(), onContextMenu: vi.fn(), onAddWorktree: null, isCreatingWorktree: false, autoPullStatus: null, folded: false, onToggleFold: vi.fn(), logoURL: null })
    expect(row.el.querySelector('.sidebar-work-status-badge')).toBeNull()
  })

  it('shows the work-status badge, tinted per status, with the display name as its tooltip', () => {
    const item: SidebarItem = { kind: 'workspace', workspace: workspace({ workStatus: 'waitingForCI' }), id: 'a', worktreeCount: 0, hiddenAttention: false }
    const row = workspaceRow(item, { draggable: false, selected: false, isGitRepo: false, style: 'idle', onSelect: vi.fn(), onContextMenu: vi.fn(), onAddWorktree: null, isCreatingWorktree: false, autoPullStatus: null, folded: false, onToggleFold: vi.fn(), logoURL: null })
    const badge = row.el.querySelector('.sidebar-work-status-badge')
    expect(badge).not.toBeNull()
    expect(badge?.classList.contains('sidebar-work-status-badge--waitingForCI')).toBe(true)
    expect(badge?.classList.contains('codicon-gear')).toBe(true)
    expect(badge?.getAttribute('title')).toBe('Waiting for CI')
  })

  it('is focusable via keyboard', () => {
    const item: SidebarItem = { kind: 'workspace', workspace: workspace(), id: 'a', worktreeCount: 0, hiddenAttention: false }
    const row = workspaceRow(item, { draggable: false, selected: false, isGitRepo: false, style: 'idle', onSelect: vi.fn(), onContextMenu: vi.fn(), onAddWorktree: null, isCreatingWorktree: false, autoPullStatus: null, folded: false, onToggleFold: vi.fn(), logoURL: null })
    expect(row.el.getAttribute('tabindex')).toBe('0')
  })

  it('calls onSelect on Enter and Space', () => {
    const onSelect = vi.fn()
    const item: SidebarItem = { kind: 'workspace', workspace: workspace(), id: 'a', worktreeCount: 0, hiddenAttention: false }
    const row = workspaceRow(item, { draggable: false, selected: false, isGitRepo: false, style: 'idle', onSelect, onContextMenu: vi.fn(), onAddWorktree: null, isCreatingWorktree: false, autoPullStatus: null, folded: false, onToggleFold: vi.fn(), logoURL: null })
    row.el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    row.el.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }))
    expect(onSelect).toHaveBeenCalledTimes(2)
  })

  // The sidebar "+": a `null` handler renders no button at all — not a
  // disabled one — so a workspace that can't host a worktree shows no affordance for it.
  it('renders no "+" at all when onAddWorktree is null', () => {
    const item: SidebarItem = { kind: 'workspace', workspace: workspace(), id: 'a', worktreeCount: 0, hiddenAttention: false }
    const row = workspaceRow(item, {
      draggable: false,
      autoPullStatus: null,
      selected: false,
      isGitRepo: false,
      style: 'idle',
      onSelect: vi.fn(),
      onContextMenu: vi.fn(),
      onAddWorktree: null,
      isCreatingWorktree: false,
      folded: false,
      logoURL: null,
      onToggleFold: vi.fn(),
    })
    expect(row.el.querySelector('.sidebar-add-worktree')).toBeNull()
    expect(row.el.querySelector('.sidebar-add-worktree-spinner')).toBeNull()
  })

  it('renders the "+" when onAddWorktree is set, with copy that names the git-worktree path', () => {
    const item: SidebarItem = { kind: 'workspace', workspace: workspace(), id: 'a', worktreeCount: 0, hiddenAttention: false }
    const row = workspaceRow(item, {
      draggable: false,
      autoPullStatus: null,
      selected: false,
      isGitRepo: true,
      style: 'idle',
      onSelect: vi.fn(),
      onContextMenu: vi.fn(),
      onAddWorktree: vi.fn(),
      isCreatingWorktree: false,
      folded: false,
      logoURL: null,
      onToggleFold: vi.fn(),
    })
    const button = row.el.querySelector('.sidebar-add-worktree')
    expect(button).not.toBeNull()
    expect(button?.getAttribute('aria-label')).toBe('Add worktree')
    expect(button?.getAttribute('title')).toBe(
      'Create a git worktree of this repository (hold ⇧ to skip the picker and make a blank one)',
    )
  })

  it('uses the non-git worktree copy when isGitRepo is false', () => {
    const item: SidebarItem = { kind: 'workspace', workspace: workspace(), id: 'a', worktreeCount: 0, hiddenAttention: false }
    const row = workspaceRow(item, {
      draggable: false,
      autoPullStatus: null,
      selected: false,
      isGitRepo: false,
      style: 'idle',
      onSelect: vi.fn(),
      onContextMenu: vi.fn(),
      onAddWorktree: vi.fn(),
      isCreatingWorktree: false,
      folded: false,
      logoURL: null,
      onToggleFold: vi.fn(),
    })
    expect(row.el.querySelector('.sidebar-add-worktree')?.getAttribute('title')).toBe(
      'Create a parallel worktree that shares this folder — its own terminal, files, and browser (hold ⇧ to skip the picker and make a randomly named one)',
    )
  })

  // ShiftKey is read off the click event, and the click never reaches the row's own
  // onSelect — without stopPropagation the click would both add a worktree and select the row.
  it('reads shiftKey off the click and does not select the row', () => {
    const onAddWorktree = vi.fn()
    const onSelect = vi.fn()
    const item: SidebarItem = { kind: 'workspace', workspace: workspace(), id: 'a', worktreeCount: 0, hiddenAttention: false }
    const row = workspaceRow(item, {
      draggable: false,
      autoPullStatus: null,
      selected: false,
      isGitRepo: false,
      style: 'idle',
      onSelect,
      onContextMenu: vi.fn(),
      onAddWorktree,
      isCreatingWorktree: false,
      folded: false,
      logoURL: null,
      onToggleFold: vi.fn(),
    })
    const button = row.el.querySelector('.sidebar-add-worktree')!
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))
    expect(onAddWorktree).toHaveBeenCalledWith(true)
    expect(onSelect).not.toHaveBeenCalled()

    button.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: false }))
    expect(onAddWorktree).toHaveBeenLastCalledWith(false)
  })

  it('shows a spinner instead of the "+" while isCreatingWorktree is true', () => {
    const item: SidebarItem = { kind: 'workspace', workspace: workspace(), id: 'a', worktreeCount: 0, hiddenAttention: false }
    const row = workspaceRow(item, {
      draggable: false,
      autoPullStatus: null,
      selected: false,
      isGitRepo: false,
      style: 'idle',
      onSelect: vi.fn(),
      onContextMenu: vi.fn(),
      onAddWorktree: vi.fn(),
      isCreatingWorktree: true,
      folded: false,
      logoURL: null,
      onToggleFold: vi.fn(),
    })
    expect(row.el.querySelector('.sidebar-add-worktree')).toBeNull()
    expect(row.el.querySelector('.sidebar-add-worktree-spinner')).not.toBeNull()
  })
})

/**
 * Auto-pull's passive marker (f-171). A failure is never an alert, so the glyph *and its tooltip*
 * are the whole surface: the message is what tells the user why the branch isn't current.
 */
describe('the auto-pull badge', () => {
  const item: SidebarItem = { kind: 'workspace', workspace: workspace(), id: 'a', worktreeCount: 0, hiddenAttention: false }
  const options = {
    draggable: false as const,
    selected: false,
    isGitRepo: false,
    style: 'idle' as const,
    onSelect: vi.fn(),
    onContextMenu: vi.fn(),
    onAddWorktree: null,
    isCreatingWorktree: false,
    folded: false,
    logoURL: null,
    onToggleFold: vi.fn(),
  }

  it('shows nothing when there is no status', () => {
    const row = workspaceRow(item, { ...options, autoPullStatus: null })
    expect(row.el.querySelector('.sidebar-auto-pull-badge')).toBeNull()
  })

  it('shows a spinning sync glyph while a pull runs', () => {
    const row = workspaceRow(item, { ...options, autoPullStatus: { kind: 'inProgress' } })
    const badge = row.el.querySelector('.sidebar-auto-pull-badge')
    expect(badge?.classList.contains('codicon-sync')).toBe(true)
    expect(badge?.classList.contains('codicon-modifier-spin')).toBe(true)
    expect(badge?.classList.contains('sidebar-auto-pull-badge--failed')).toBe(false)
  })

  it("shows a warning carrying git's own message as the tooltip after a failure", () => {
    const row = workspaceRow(item, {
      ...options,
      autoPullStatus: { kind: 'failed', message: 'Could not pull:\nfatal: refusing to merge' },
    })
    const badge = row.el.querySelector('.sidebar-auto-pull-badge')
    expect(badge?.classList.contains('codicon-warning')).toBe(true)
    expect(badge?.getAttribute('title')).toBe('Could not pull:\nfatal: refusing to merge')
    expect(badge?.getAttribute('aria-label')).toBe('Auto-pull failed: Could not pull:\nfatal: refusing to merge')
  })

  // The two states have to be told apart at a glance, not merely both be "a glyph".
  it('renders a different glyph for in progress and for failed', () => {
    const running = workspaceRow(item, { ...options, autoPullStatus: { kind: 'inProgress' } })
    const failed = workspaceRow(item, { ...options, autoPullStatus: { kind: 'failed', message: 'boom' } })
    expect(running.el.querySelector('.sidebar-auto-pull-badge')!.className).not.toBe(
      failed.el.querySelector('.sidebar-auto-pull-badge')!.className,
    )
  })

  it('shows the badge on a worktree row too', () => {
    const worktreeItem: SidebarItem = {
      kind: 'worktree',
      workspace: workspace({ id: 'a1', path: '~/code/steward/fix-thing', parentID: 'a' }),
      id: 'a1',
    }
    const row = worktreeRow(worktreeItem, { ...NO_PR,
      selected: false,
      style: 'idle',
      busy: false, working: false,
      branch: null,
      onSelect: vi.fn(),
      onContextMenu: vi.fn(),
      autoPullStatus: { kind: 'failed', message: 'boom' },
    })
    expect(row.el.querySelector('.sidebar-auto-pull-badge')?.getAttribute('title')).toBe('boom')
  })
})

describe('worktreeRow', () => {
  // section 8: git-backed is the default, plain (`square.on.square`) is the exception.
  it('pulses the existing icon, with no spinner, only while the worktree is working', () => {
    const item: SidebarItem = { kind: 'worktree', workspace: workspace(), id: 'a' }
    const options = { ...NO_PR, selected: false, style: 'idle' as const, busy: false, autoPullStatus: null, branch: null, onSelect: vi.fn(), onContextMenu: vi.fn() }
    const working = worktreeRow(item, { ...options, working: true })
    expect(working.el.querySelector('.codicon-git-branch.sidebar-row__icon--working')).not.toBeNull()
    expect(working.el.querySelector('.sidebar-row-spinner')).toBeNull()
    expect(worktreeRow(item, { ...options, working: false }).el.querySelector('.sidebar-row__icon--working')).toBeNull()
  })

  it('uses the git-branch codicon for a git-backed worktree', () => {
    const item: SidebarItem = {
      kind: 'worktree',
      workspace: workspace({ id: 'a1', path: '~/code/steward/fix-thing', parentID: 'a', plainWorktree: false }),
      id: 'a1',
    }
    const row = worktreeRow(item, { ...NO_PR, selected: false, style: 'idle', busy: false, working: false, branch: null, onSelect: vi.fn(), onContextMenu: vi.fn(), autoPullStatus: null })
    expect(row.el.textContent).toContain('fix-thing')
    expect(row.el.querySelector('.codicon-git-branch')).not.toBeNull()
    expect(row.el.querySelector('.codicon-files')).toBeNull()
    expect(row.el.querySelector('.name-idle')).not.toBeNull()
  })

  // The branch cache feeds `worktreeLabels` (already tested on its own) through here — this only
  // checks the wiring, not the label rules themselves. Each asserts the *rendered* row, not the
  // options passed in.
  it('labels by the directory name until the branch cache has an answer, with no caption line', () => {
    const item: SidebarItem = {
      kind: 'worktree',
      workspace: workspace({ id: 'a1', path: '~/code/steward/fix-thing', parentID: 'a' }),
      id: 'a1',
    }
    const row = worktreeRow(item, { ...NO_PR, selected: false, style: 'idle', busy: false, working: false, branch: null, onSelect: vi.fn(), onContextMenu: vi.fn(), autoPullStatus: null })
    expect(row.el.querySelector('.sidebar-name')?.textContent).toBe('fix-thing')
    expect(row.el.querySelector('.sidebar-row__secondary')).toBeNull()
  })

  it('shows the branch as the name and the directory as the caption line, once they differ', () => {
    const item: SidebarItem = {
      kind: 'worktree',
      workspace: workspace({ id: 'a1', path: '~/code/steward/fix-thing', parentID: 'a' }),
      id: 'a1',
    }
    const row = worktreeRow(item, { ...NO_PR, selected: false, style: 'idle', busy: false, working: false, branch: 'renamed-branch', onSelect: vi.fn(), onContextMenu: vi.fn(), autoPullStatus: null })
    expect(row.el.querySelector('.sidebar-name')?.textContent).toBe('renamed-branch')
    expect(row.el.querySelector('.sidebar-row__secondary')?.textContent).toBe('fix-thing')
  })

  it('shows no caption line when the branch and the directory happen to be the same string', () => {
    const item: SidebarItem = {
      kind: 'worktree',
      workspace: workspace({ id: 'a1', path: '~/code/steward/fix-thing', parentID: 'a' }),
      id: 'a1',
    }
    const row = worktreeRow(item, { ...NO_PR, selected: false, style: 'idle', busy: false, working: false, branch: 'fix-thing', onSelect: vi.fn(), onContextMenu: vi.fn(), autoPullStatus: null })
    expect(row.el.querySelector('.sidebar-name')?.textContent).toBe('fix-thing')
    expect(row.el.querySelector('.sidebar-row__secondary')).toBeNull()
  })

  it('uses the files codicon for a plain worktree', () => {
    const item: SidebarItem = {
      kind: 'worktree',
      workspace: workspace({ id: 'a1', path: '~/code/steward/fix-thing', parentID: 'a', plainWorktree: true }),
      id: 'a1',
    }
    const row = worktreeRow(item, { ...NO_PR, selected: false, style: 'attention', busy: false, working: false, branch: null, onSelect: vi.fn(), onContextMenu: vi.fn(), autoPullStatus: null })
    expect(row.el.querySelector('.codicon-files')).not.toBeNull()
    expect(row.el.querySelector('.codicon-git-branch')).toBeNull()
    expect(row.el.querySelector('.name-attention')).not.toBeNull()
  })

  it('labels a plain worktree by its name, since its folder is the parent\'s', () => {
    const item: SidebarItem = {
      kind: 'worktree',
      workspace: workspace({ id: 'a1', name: 'fix-thing', path: '~/code/steward', parentID: 'a', plainWorktree: true }),
      id: 'a1',
    }
    const row = worktreeRow(item, { ...NO_PR, selected: false, style: 'idle', busy: false, working: false, branch: null, onSelect: vi.fn(), onContextMenu: vi.fn(), autoPullStatus: null })
    expect(row.el.querySelector('.sidebar-name')?.textContent).toBe('fix-thing')
    expect(row.el.getAttribute('title')).toBe('fix-thing')
    expect(row.el.querySelector('.sidebar-row__secondary')).toBeNull()
  })

  it('shows the work-status badge on a worktree row too', () => {
    const item: SidebarItem = {
      kind: 'worktree',
      workspace: workspace({ id: 'a1', path: '~/code/steward/fix-thing', parentID: 'a', workStatus: 'workOnItLater' }),
      id: 'a1',
    }
    const row = worktreeRow(item, { ...NO_PR, selected: false, style: 'idle', busy: false, working: false, branch: null, onSelect: vi.fn(), onContextMenu: vi.fn(), autoPullStatus: null })
    const badge = row.el.querySelector('.sidebar-work-status-badge')
    expect(badge).not.toBeNull()
    expect(badge?.classList.contains('sidebar-work-status-badge--workOnItLater')).toBe(true)
  })

  it('is focusable via keyboard', () => {
    const item: SidebarItem = {
      kind: 'worktree',
      workspace: workspace({ id: 'a1', path: '~/code/steward/fix-thing', parentID: 'a' }),
      id: 'a1',
    }
    const row = worktreeRow(item, { ...NO_PR, selected: false, style: 'idle', busy: false, working: false, branch: null, onSelect: vi.fn(), onContextMenu: vi.fn(), autoPullStatus: null })
    expect(row.el.getAttribute('tabindex')).toBe('0')
  })

  it('activates on Enter and Space, like the other rows', () => {
    const item: SidebarItem = {
      kind: 'worktree',
      workspace: workspace({ id: 'a1', path: '~/code/steward/fix-thing', parentID: 'a' }),
      id: 'a1',
    }
    const onSelect = vi.fn()
    const row = worktreeRow(item, { ...NO_PR, selected: false, style: 'idle', busy: false, working: false, branch: null, onSelect, onContextMenu: vi.fn(), autoPullStatus: null })
    row.el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    row.el.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }))
    row.el.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }))
    expect(onSelect).toHaveBeenCalledTimes(2)
  })

  // Review Important 1: the leading glyph and the name must share a horizontal
  // container (`.sidebar-row__main`, as workspaceRow already does), not sit as
  // direct children of the row — a column-flex row stacks direct children instead
  // of placing them side by side. This is a structural check because happy-dom
  // does no layout: a textContent assertion cannot see the glyph land above the name.
  it('wraps the icon and name in a shared .sidebar-row__main container', () => {
    const item: SidebarItem = {
      kind: 'worktree',
      workspace: workspace({ id: 'a1', path: '~/code/steward/fix-thing', parentID: 'a' }),
      id: 'a1',
    }
    const row = worktreeRow(item, { ...NO_PR, selected: false, style: 'idle', busy: false, working: false, branch: null, onSelect: vi.fn(), onContextMenu: vi.fn(), autoPullStatus: null })

    expect([...row.el.children].map((child) => child.className)).toEqual(['sidebar-row__main'])
    const main = row.el.querySelector('.sidebar-row__main')!
    expect([...main.children].map((child) => child.tagName)).toEqual(['I', 'SPAN'])
  })
})

describe('worktreeRow — the pull request', () => {
  const item: Extract<SidebarItem, { kind: 'worktree' }> = {
    kind: 'worktree',
    workspace: workspace({ id: 'a1', path: '~/code/steward/fix-thing', parentID: 'a' }),
    id: 'a1',
  }

  function pullRequest(overrides: Partial<WorktreePullRequest> = {}): WorktreePullRequest {
    return {
      number: 42,
      title: 'Add the dot',
      url: 'https://github.com/o/steward/pull/42',
      headRefName: 'fix-thing',
      state: 'OPEN',
      isDraft: false,
      author: { login: 'alice' },
      ...overrides,
    }
  }

  function row(options: Partial<WorktreeRowOptions> = {}, rowItem: Extract<SidebarItem, { kind: 'worktree' }> = item) {
    return worktreeRow(rowItem, {
      ...NO_PR,
      selected: false,
      style: 'running',
      busy: false, working: false,
      branch: 'fix-thing',
      onSelect: vi.fn(),
      onContextMenu: vi.fn(),
      autoPullStatus: null,
      pullRequest: pullRequest(),
      ...options,
    }).el
  }

  it('has no PR line when there is no PR', () => {
    const el = row({ pullRequest: null, ciStatus: 'failed' })
    expect(el.querySelector('.sidebar-row__pr')).toBeNull()
    expect([...el.children].map((child) => child.className)).toEqual(['sidebar-row__main'])
  })

  it('puts the PR line above the branch line, the number in the row name style, then the title', () => {
    const el = row()
    expect([...el.children].map((child) => child.className)).toEqual(['sidebar-row__pr', 'sidebar-row__main', 'sidebar-row__secondary'])
    expect(el.querySelector('.sidebar-pr-number')?.textContent).toBe('#42')
    expect(el.querySelector('.sidebar-pr-number')?.classList.contains('name-running')).toBe(true)
    expect(el.querySelector('.sidebar-pr-title')?.textContent).toBe('Add the dot')
  })

  it('drops a blank title and trims a padded one', () => {
    expect(row({ pullRequest: pullRequest({ title: '   ' }) }).querySelector('.sidebar-pr-title')).toBeNull()
    expect(row({ pullRequest: pullRequest({ title: '  Padded  ' }) }).querySelector('.sidebar-pr-title')?.textContent).toBe('Padded')
  })

  it.each([
    ['passed', 'CI passed'],
    ['running', 'CI running'],
    ['failed', 'CI failed'],
  ] as const)('tints the PR icon %s on an open PR, labelled %s', (ciStatus, label) => {
    const el = row({ ciStatus })
    const icon = el.querySelector('.sidebar-row__main .codicon-git-pull-request')
    expect(icon?.classList.contains(`sidebar-ci-icon--${ciStatus}`)).toBe(true)
    expect(icon?.getAttribute('title')).toBe(label)
    expect(icon?.getAttribute('aria-label')).toBe(label)
    expect(el.querySelector('.codicon-git-branch')).toBeNull()
    expect(el.querySelector('.sidebar-pr-badge')).toBeNull()
  })

  it('shows an untinted PR icon and nothing ahead of the number on an open PR with no CI status', () => {
    const el = row({ ciStatus: null })
    const icon = el.querySelector('.codicon-git-pull-request')
    expect(icon).not.toBeNull()
    expect([...icon!.classList].some((c) => c.startsWith('sidebar-ci-icon--'))).toBe(false)
    expect(icon!.hasAttribute('title')).toBe(false)
    expect(icon!.hasAttribute('aria-label')).toBe(false)
    expect(el.querySelector('.sidebar-row__pr .codicon')).toBeNull()
    expect(el.querySelector('.sidebar-pr-badge')).toBeNull()
  })

  it.each([
    ['MERGED', 'Merged', 'sidebar-pr-badge--merged'],
    ['CLOSED', 'Closed', 'sidebar-pr-badge--closed'],
  ] as const)('shows the %s badge, with no tooltip', (state, text, tint) => {
    const badge = row({ pullRequest: pullRequest({ state }) }).querySelector('.sidebar-row__pr .sidebar-pr-badge')
    expect(badge?.textContent).toBe(text)
    expect(badge?.classList.contains(tint)).toBe(true)
    expect(badge?.hasAttribute('title')).toBe(false)
  })

  it('shows the badge and leaves the PR icon untinted when both are present', () => {
    const el = row({ pullRequest: pullRequest({ state: 'MERGED' }), ciStatus: 'failed' })
    expect(el.querySelector('.sidebar-pr-badge')?.textContent).toBe('Merged')
    expect(el.querySelector('.codicon-git-pull-request')).not.toBeNull()
    expect(el.querySelector('.sidebar-ci-icon--failed')).toBeNull()
  })

  it('puts the author beside the directory caption, with its tooltip and label', () => {
    const el = row({ branch: 'renamed-branch' })
    expect(el.querySelector('.sidebar-row__secondary')?.textContent).toBe('fix-thing · alice')
    const author = el.querySelector('.sidebar-pr-author')
    expect(author?.getAttribute('title')).toBe('Pull request opened by alice')
    expect(author?.getAttribute('aria-label')).toBe('Opened by alice')
    expect(el.querySelector('.sidebar-caption-separator')?.getAttribute('aria-hidden')).toBe('true')
  })

  it('shows the author alone when the directory collapses', () => {
    const el = row({ branch: 'fix-thing' })
    expect(el.querySelector('.sidebar-row__secondary')?.textContent).toBe('alice')
    expect(el.querySelector('.sidebar-caption-separator')).toBeNull()
  })

  it('shows my own login as the author too', () => {
    const el = row({ branch: 'renamed-branch', pullRequest: pullRequest({ author: { login: 'me' } }) })
    expect(el.querySelector('.sidebar-row__secondary')?.textContent).toBe('fix-thing · me')
  })

  it('shows a ghost author as no author', () => {
    expect(row({ pullRequest: pullRequest({ author: null }) }).querySelector('.sidebar-pr-author')).toBeNull()
  })

  it('replaces the work-status glyph with the approval glyph when I approved the PR', () => {
    const approved = { ...item, workspace: { ...item.workspace, workStatus: 'waitingForAuthorReply' as const } }
    const el = row({ approval: 'byViewer' }, approved)
    const glyph = el.querySelector('.sidebar-approval-badge')
    expect(glyph?.classList.contains('codicon-verified-filled')).toBe(true)
    expect(glyph?.classList.contains('sidebar-approval-badge--byViewer')).toBe(true)
    expect(glyph?.getAttribute('title')).toBe('You approved this pull request')
    expect(glyph?.getAttribute('aria-label')).toBe('You approved this pull request')
    expect(el.querySelector('.sidebar-work-status-badge')).toBeNull()
  })

  it('keeps the work-status glyph beside the approval glyph when my own PR is approved', () => {
    const waiting = { ...item, workspace: { ...item.workspace, workStatus: 'waitingForCI' as const } }
    const el = row({ approval: 'ofViewersPullRequest' }, waiting)
    const glyph = el.querySelector('.sidebar-approval-badge')
    expect(glyph?.classList.contains('codicon-verified-filled')).toBe(true)
    expect(glyph?.getAttribute('title')).toBe('Your pull request is approved')
    expect(glyph?.getAttribute('aria-label')).toBe('Your pull request is approved')
    expect(el.querySelector('.sidebar-work-status-badge--waitingForCI')).not.toBeNull()
  })

  it('shows no approval glyph without an approval', () => {
    expect(row({ approval: null }).querySelector('.sidebar-approval-badge')).toBeNull()
  })

  it('shows the recheck spinner while Check PR State runs', () => {
    const spinner = row({ rechecking: true }).querySelector('.sidebar-pr-recheck-spinner')
    expect(spinner?.classList.contains('sidebar-row-spinner')).toBe(true)
    expect(spinner?.getAttribute('title')).toBe('Checking pull request state…')
    expect(spinner?.getAttribute('aria-label')).toBe('Checking pull request state…')
    expect(row({ rechecking: false }).querySelector('.sidebar-row-spinner')).toBeNull()
  })

  it('shows one spinner, not two, while a recheck and an archive overlap', () => {
    expect(row({ rechecking: true, busy: true }).querySelectorAll('.sidebar-row-spinner')).toHaveLength(1)
  })
})

describe('the fold chevron', () => {
  // The mocks below are built once, so a test that reads one without overriding it would see
  // every earlier test's calls too.
  beforeEach(() => {
    vi.clearAllMocks()
  })

  const options = {
    draggable: false,
    selected: false,
    isGitRepo: false,
    style: 'idle' as const,
    onSelect: vi.fn(),
    onContextMenu: vi.fn(),
    onAddWorktree: null,
    isCreatingWorktree: false,
    autoPullStatus: null,
    folded: false,
    logoURL: null,
    onToggleFold: vi.fn(),
  }
  const item: Extract<SidebarItem, { kind: 'workspace' }> = {
    kind: 'workspace',
    workspace: workspace(),
    id: 'a',
    worktreeCount: 2,
    hiddenAttention: false,
  }

  it('is absent when the workspace has no worktrees', () => {
    const row = workspaceRow({ ...item, worktreeCount: 0 }, options)
    expect(row.el.querySelector('.sidebar-fold')).toBeNull()
  })

  // The positive control for the test above: the same options with a count do render one.
  it('is present as soon as the workspace has one', () => {
    const row = workspaceRow({ ...item, worktreeCount: 1 }, options)
    expect(row.el.querySelector('.sidebar-fold')).not.toBeNull()
  })

  it('points down when open and right when folded', () => {
    const open = workspaceRow(item, options)
    const folded = workspaceRow(item, { ...options, folded: true })
    expect(open.el.querySelector('.sidebar-fold .codicon-chevron-down')).not.toBeNull()
    expect(open.el.querySelector('.sidebar-fold')?.getAttribute('aria-expanded')).toBe('true')
    expect(folded.el.querySelector('.sidebar-fold .codicon-chevron-right')).not.toBeNull()
    expect(folded.el.querySelector('.sidebar-fold')?.getAttribute('aria-expanded')).toBe('false')
  })

  it('toggles the fold without selecting the row', () => {
    const onToggleFold = vi.fn()
    const onSelect = vi.fn()
    const row = workspaceRow(item, { ...options, onToggleFold, onSelect })
    row.el.querySelector('.sidebar-fold')!.dispatchEvent(new Event('click', { bubbles: true }))
    expect(onToggleFold).toHaveBeenCalledOnce()
    expect(onSelect).not.toHaveBeenCalled()
  })

  // Enter on the focused chevron used to bubble to the row, whose handler called `preventDefault`
  // — which cancels a `<button>`'s own activation, so the chevron was tabbable and inert while the
  // row acted in its place. The "+" had it too; the guard is on the row, so both are covered.
  it('leaves an Enter on the chevron to the button, rather than selecting the row', () => {
    const onSelect = vi.fn()
    const row = workspaceRow(item, { ...options, onSelect })
    const chevron = row.el.querySelector('.sidebar-fold')!
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    chevron.dispatchEvent(event)
    expect(onSelect).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
  })

  // The positive control for the test above: the same key on the row itself still selects.
  it('still selects on Enter when the key lands on the row', () => {
    const onSelect = vi.fn()
    const row = workspaceRow(item, { ...options, onSelect })
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    row.el.dispatchEvent(event)
    expect(onSelect).toHaveBeenCalledOnce()
    expect(event.defaultPrevented).toBe(true)
  })

  // The positive control for the test above: the same click anywhere else does select.
  it('still selects the row when the click misses the chevron', () => {
    const onSelect = vi.fn()
    const row = workspaceRow(item, { ...options, onSelect })
    row.el.querySelector('.sidebar-name')!.dispatchEvent(new Event('click', { bubbles: true }))
    expect(onSelect).toHaveBeenCalledOnce()
  })

  it('names what it will hide or show, in the singular and the plural', () => {
    const two = workspaceRow(item, options)
    const one = workspaceRow({ ...item, worktreeCount: 1 }, { ...options, folded: true })
    expect(two.el.querySelector('.sidebar-fold')?.getAttribute('title')).toBe('Hide 2 worktrees')
    expect(one.el.querySelector('.sidebar-fold')?.getAttribute('title')).toBe('Show 1 worktree')
  })

  // Whether a hidden worktree's bell reaches the chevron at all is the item's call, proved in
  // `sidebarItems.test.ts`; the row only renders the answer it is handed.
  it('marks the chevron when the item reports a hidden worktree needing attention', () => {
    const marked = workspaceRow({ ...item, hiddenAttention: true }, { ...options, folded: true })
    const plain = workspaceRow(item, { ...options, folded: true })
    expect(marked.el.querySelector('.sidebar-fold')?.classList.contains('sidebar-fold--attention')).toBe(true)
    expect(plain.el.querySelector('.sidebar-fold')?.classList.contains('sidebar-fold--attention')).toBe(false)
  })
})

// The collapsed rail has room for one glyph a row, and it is CSS that picks it: a worktree's own
// codicon, or `data-initial` through a `::before`. Without the attribute every workspace row in the
// rail is blank, and nothing else in the suite would notice.
describe('the collapsed rail glyph', () => {
  it('carries the workspace initial, upper-cased', () => {
    const item: SidebarItem = { kind: 'workspace', workspace: workspace({ name: 'steward' }), id: 'a', worktreeCount: 0, hiddenAttention: false }
    const row = workspaceRow(item, { draggable: false, selected: false, isGitRepo: false, style: 'idle', onSelect: vi.fn(), onContextMenu: vi.fn(), onAddWorktree: null, isCreatingWorktree: false, autoPullStatus: null, folded: false, onToggleFold: vi.fn(), logoURL: null })
    expect(row.el.getAttribute('data-initial')).toBe('S')
    expect(row.el.getAttribute('title')).toBe('steward')
  })

  it('takes the first letter of a name that leads with a space, and falls back to a mark for a blank one', () => {
    const spaced: SidebarItem = { kind: 'workspace', workspace: workspace({ name: '  later' }), id: 'a', worktreeCount: 0, hiddenAttention: false }
    const blank: SidebarItem = { kind: 'workspace', workspace: workspace({ name: '   ' }), id: 'b', worktreeCount: 0, hiddenAttention: false }
    const options = { draggable: false, selected: false, isGitRepo: false, style: 'idle' as const, onSelect: vi.fn(), onContextMenu: vi.fn(), onAddWorktree: null, isCreatingWorktree: false, autoPullStatus: null, folded: false, onToggleFold: vi.fn(), logoURL: null }

    expect(workspaceRow(spaced, options).el.getAttribute('data-initial')).toBe('L')
    expect(workspaceRow(blank, options).el.getAttribute('data-initial')).toBe('•')
  })

  it('names a group row, which is otherwise a bare chevron in the rail', () => {
    const item: SidebarItem = { kind: 'group', name: 'Work', rootIDs: ['a', 'b', 'c'], needsAttention: false, id: 'steward.group:Work' }
    const row = groupHeaderRow(item, { collapsed: false, needsAttention: false, draggable: false, onToggle: vi.fn() })
    expect(row.el.getAttribute('title')).toBe('Work (3)')
  })
})

// The rail's logo, and the two ways it gets out of the way: a workspace with no remote never asks
// for one, and a load that fails removes the image so the `:has()` rule hands back the initial.
//
// One URL per case below, because the set of failed URLs is module-level and nothing resets it: a
// case reusing a URL an earlier one errored would redden somewhere far from itself.
describe('the rail logo', () => {
  const item: SidebarItem = { kind: 'workspace', workspace: workspace({ name: 'steward' }), id: 'a', worktreeCount: 0, hiddenAttention: false }
  const options = { draggable: false, selected: false, isGitRepo: true, style: 'idle' as const, onSelect: vi.fn(), onContextMenu: vi.fn(), onAddWorktree: null, isCreatingWorktree: false, autoPullStatus: null, folded: false, onToggleFold: vi.fn(), logoURL: null }

  it('requests the owner avatar, and leaves the initial in place as the fallback', () => {
    const row = workspaceRow(item, { ...options, logoURL: 'https://github.com/automattic.png' })
    const img = row.el.querySelector('.sidebar-logo')
    expect(img?.getAttribute('src')).toMatch(/^https:\/\/github\.com\/automattic\.png\?size=48&stamp=\d+$/)
    expect(row.el.getAttribute('data-initial')).toBe('S')
  })

  it('renders no image at all when the workspace has no remote', () => {
    expect(workspaceRow(item, options).el.querySelector('.sidebar-logo')).toBeNull()
  })

  it('drops the image when the avatar fails to load', () => {
    const row = workspaceRow(item, { ...options, logoURL: 'https://gitlab.com/nobody.png' })
    const img = row.el.querySelector('.sidebar-logo')!
    img.dispatchEvent(new Event('error'))
    expect(row.el.querySelector('.sidebar-logo')).toBeNull()
  })

  // A row is rebuilt on every selection, branch and PR change. A 404 is not served from the memory
  // cache the way a 200 is, so re-creating the image would re-request it for the window's life.
  it('asks again for nothing once a URL has failed', () => {
    const logoURL = 'https://gitlab.example.com/nobody.png'
    const first = workspaceRow(item, { ...options, logoURL })
    expect(first.el.querySelector('.sidebar-logo')).not.toBeNull()
    first.el.querySelector('.sidebar-logo')!.dispatchEvent(new Event('error'))

    const rebuilt = workspaceRow(item, { ...options, logoURL })
    expect(rebuilt.el.querySelector('.sidebar-logo')).toBeNull()
    // The suppression is per URL, not global: another workspace's logo still loads.
    expect(
      workspaceRow(item, { ...options, logoURL: 'https://github.com/still-fine.png' }).el.querySelector('.sidebar-logo'),
    ).not.toBeNull()
  })

  // `error` cannot tell a 404 from a dead connection, so a launch on sleeping wifi would otherwise
  // write off every avatar until the app restarts.
  it('asks again once the network comes back', () => {
    const logoURL = 'https://github.com/offline-for-now.png'
    const first = workspaceRow(item, { ...options, logoURL })
    first.el.querySelector('.sidebar-logo')!.dispatchEvent(new Event('error'))
    expect(workspaceRow(item, { ...options, logoURL }).el.querySelector('.sidebar-logo')).toBeNull()

    window.dispatchEvent(new Event('online'))
    expect(workspaceRow(item, { ...options, logoURL }).el.querySelector('.sidebar-logo')).not.toBeNull()
  })

  // The logo hangs left of both text lines, so the name and the path have to be one column beside
  // it. Flattened back into the row, the logo would stack above the name instead.
  it('puts the name and the path in one column beside the logo', () => {
    const row = workspaceRow(item, { ...options, logoURL: 'https://github.com/one-column.png' })
    const text = row.el.querySelector('.sidebar-row__text')

    // Asserted before it is read, not with `?.`: an optional chain off a missing element yields
    // `undefined`, and `expect(undefined).not.toBeNull()` passes — the renamed-class mutation of
    // this very test went green that way.
    expect(text).not.toBeNull()
    expect(text!.querySelector('.sidebar-row__main')).not.toBeNull()
    expect(text!.querySelector('.sidebar-path')).not.toBeNull()
    // A sibling of that column, not inside it: inside, it would sit on the name line alone.
    expect(row.el.querySelector('.sidebar-logo')!.parentElement).toBe(row.el)
  })

  it('keeps the avatar host out of the referrer', () => {
    const row = workspaceRow(item, { ...options, logoURL: 'https://github.com/automattic.png' })
    expect(row.el.querySelector('.sidebar-logo')?.getAttribute('referrerpolicy')).toBe('no-referrer')
  })
})
