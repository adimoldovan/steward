import { beforeEach, describe, expect, it, vi } from 'vitest'
import { groupHeaderRow, workspaceRow, worktreeRow, type WorktreeRowOptions } from '../../../src/renderer/sidebarRows.ts'
import { getByLabel, getByRole, getByText, queryAllByRole, queryByLabel, queryByRole, queryByText } from '../helpers/query.ts'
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
    expect(row.el.getAttribute('aria-expanded')).toBe('false')
    expect(row.el.querySelector('.codicon-chevron-right')).not.toBeNull()
    expect(row.el.querySelector('.codicon-chevron-down')).toBeNull()
    expect(getByText(row.el, 'Work (2)').dataset.state).toBe('idle')
  })

  it('flips to chevron-down when open, and toggling calls back', () => {
    const item: SidebarItem = { kind: 'group', name: 'Work', rootIDs: ['a', 'b'], needsAttention: false, id: 'steward.group:Work' }
    const onToggle = vi.fn()
    const row = groupHeaderRow(item, { collapsed: false, needsAttention: false, draggable: false, onToggle })
    expect(row.el.getAttribute('aria-expanded')).toBe('true')
    expect(row.el.querySelector('.codicon-chevron-down')).not.toBeNull()
    row.el.dispatchEvent(new Event('click', { bubbles: true }))
    expect(onToggle).toHaveBeenCalledOnce()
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
  it('shows the name, keeps the path in the tooltip, and sets the name-style class', () => {
    const item: SidebarItem = { kind: 'workspace', workspace: workspace(), id: 'a', worktreeCount: 0, hiddenAttention: false }
    const row = workspaceRow(item, { draggable: false, selected: false, isGitRepo: false, style: 'idle', onSelect: vi.fn(), onContextMenu: vi.fn(), onAddWorktree: null, isCreatingWorktree: false, autoPullStatus: null, folded: false, onToggleFold: vi.fn(), logoURL: null })
    expect(row.el.textContent).toContain('steward')
    expect(row.el.textContent).not.toContain('~/code/steward')
    expect(row.el.getAttribute('title')).toBe('steward\n~/code/steward')
    expect(getByText(row.el, 'steward').dataset.state).toBe('idle')
    expect(queryByRole(row.el, 'img', { name: 'Git repository' })).toBeNull()
  })

  it('shows displayPath, not the expanded path, when the bridge sends both', () => {
    const item: SidebarItem = {
      kind: 'workspace',
      workspace: workspace({ path: '/Users/me/code/steward', displayPath: '~/code/steward' }),
      id: 'a',
      worktreeCount: 0,
      hiddenAttention: false,
    }
    const row = workspaceRow(item, { draggable: false, selected: false, isGitRepo: false, style: 'idle', onSelect: vi.fn(), onContextMenu: vi.fn(), onAddWorktree: null, isCreatingWorktree: false, autoPullStatus: null, folded: false, onToggleFold: vi.fn(), logoURL: null })
    expect(row.el.getAttribute('title')).toBe('steward\n~/code/steward')
  })

  it('shows the git badge only when the workspace is a git repo', () => {
    const item: SidebarItem = { kind: 'workspace', workspace: workspace(), id: 'a', worktreeCount: 0, hiddenAttention: false }
    const row = workspaceRow(item, { draggable: false, selected: false, isGitRepo: true, style: 'running', onSelect: vi.fn(), onContextMenu: vi.fn(), onAddWorktree: null, isCreatingWorktree: false, autoPullStatus: null, folded: false, onToggleFold: vi.fn(), logoURL: null })
    expect(getByRole(row.el, 'img', { name: 'Git repository' })).not.toBeNull()
    expect(getByText(row.el, 'steward').dataset.state).toBe('running')
  })

  it('shows no work-status badge when there is no status', () => {
    const item: SidebarItem = { kind: 'workspace', workspace: workspace(), id: 'a', worktreeCount: 0, hiddenAttention: false }
    const row = workspaceRow(item, { draggable: false, selected: false, isGitRepo: false, style: 'idle', onSelect: vi.fn(), onContextMenu: vi.fn(), onAddWorktree: null, isCreatingWorktree: false, autoPullStatus: null, folded: false, onToggleFold: vi.fn(), logoURL: null })
    expect(queryByRole(row.el, 'img')).toBeNull()
  })

  it('shows the work-status badge, tinted per status, with the display name as its tooltip', () => {
    const item: SidebarItem = { kind: 'workspace', workspace: workspace({ workStatus: 'waitingForCI' }), id: 'a', worktreeCount: 0, hiddenAttention: false }
    const row = workspaceRow(item, { draggable: false, selected: false, isGitRepo: false, style: 'idle', onSelect: vi.fn(), onContextMenu: vi.fn(), onAddWorktree: null, isCreatingWorktree: false, autoPullStatus: null, folded: false, onToggleFold: vi.fn(), logoURL: null })
    const badge = getByRole(row.el, 'img', { name: 'Waiting for CI' })
    expect(badge.classList.contains('sidebar-work-status-badge--waitingForCI')).toBe(true)
    expect(badge.classList.contains('codicon-gear')).toBe(true)
    expect(badge.getAttribute('title')).toBe('Waiting for CI')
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
    expect(queryByRole(row.el, 'button', { name: 'Add worktree' })).toBeNull()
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
    const button = getByRole(row.el, 'button', { name: 'Add worktree' })
    expect(button.getAttribute('title')).toBe(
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
    expect(getByRole(row.el, 'button', { name: 'Add worktree' }).getAttribute('title')).toBe(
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
    const button = getByRole(row.el, 'button', { name: 'Add worktree' })
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))
    expect(onAddWorktree).toHaveBeenCalledWith(true)
    expect(onSelect).not.toHaveBeenCalled()

    button.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: false }))
    expect(onAddWorktree).toHaveBeenLastCalledWith(false)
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
    expect(queryByLabel(row.el, /^Auto-pull/)).toBeNull()
  })

  it('shows a spinning sync glyph while a pull runs', () => {
    const row = workspaceRow(item, { ...options, autoPullStatus: { kind: 'inProgress' } })
    const badge = getByRole(row.el, 'img', { name: 'Auto-pull in progress' })
    expect(badge.classList.contains('codicon-sync')).toBe(true)
    expect(badge.classList.contains('codicon-modifier-spin')).toBe(true)
    expect(badge.classList.contains('sidebar-auto-pull-badge--failed')).toBe(false)
  })

  it("shows a warning carrying git's own message as the tooltip after a failure", () => {
    const row = workspaceRow(item, {
      ...options,
      autoPullStatus: { kind: 'failed', message: 'Could not pull:\nfatal: refusing to merge' },
    })
    const badge = getByLabel(row.el, /^Auto-pull failed/)
    expect(badge.classList.contains('codicon-warning')).toBe(true)
    expect(badge.getAttribute('title')).toBe('Could not pull:\nfatal: refusing to merge')
    expect(badge.getAttribute('aria-label')).toBe('Auto-pull failed: Could not pull:\nfatal: refusing to merge')
  })
})

describe('worktreeRow', () => {
  // section 8: git-backed is the default, plain (`square.on.square`) is the exception.
  it('uses the git-branch codicon for a git-backed worktree', () => {
    const item: SidebarItem = {
      kind: 'worktree',
      workspace: workspace({ id: 'a1', path: '~/code/steward/fix-thing', parentID: 'a', plainWorktree: false }),
      id: 'a1',
    }
    const row = worktreeRow(item, { ...NO_PR, selected: false, style: 'idle', busy: false, branch: null, onSelect: vi.fn(), onContextMenu: vi.fn(), autoPullStatus: null })
    expect(row.el.textContent).toContain('fix-thing')
    expect(row.el.querySelector('.codicon-git-branch')).not.toBeNull()
    expect(row.el.querySelector('.codicon-files')).toBeNull()
    expect(getByText(row.el, 'fix-thing').dataset.state).toBe('idle')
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
    const row = worktreeRow(item, { ...NO_PR, selected: false, style: 'idle', busy: false, branch: null, onSelect: vi.fn(), onContextMenu: vi.fn(), autoPullStatus: null })
    expect(getByText(row.el, 'fix-thing').dataset.state).toBe('idle')
    expect(row.el.textContent).toBe('fix-thing')
  })

  it('shows the branch as the name and the directory as the caption line, once they differ', () => {
    const item: SidebarItem = {
      kind: 'worktree',
      workspace: workspace({ id: 'a1', path: '~/code/steward/fix-thing', parentID: 'a' }),
      id: 'a1',
    }
    const row = worktreeRow(item, { ...NO_PR, selected: false, style: 'idle', busy: false, branch: 'renamed-branch', onSelect: vi.fn(), onContextMenu: vi.fn(), autoPullStatus: null })
    expect(getByText(row.el, 'renamed-branch').dataset.state).toBe('idle')
    expect(getByText(row.el, 'fix-thing').dataset.state).toBeUndefined()
  })

  it('uses the files codicon for a plain worktree', () => {
    const item: SidebarItem = {
      kind: 'worktree',
      workspace: workspace({ id: 'a1', path: '~/code/steward/fix-thing', parentID: 'a', plainWorktree: true }),
      id: 'a1',
    }
    const row = worktreeRow(item, { ...NO_PR, selected: false, style: 'attention', busy: false, branch: null, onSelect: vi.fn(), onContextMenu: vi.fn(), autoPullStatus: null })
    expect(row.el.querySelector('.codicon-files')).not.toBeNull()
    expect(row.el.querySelector('.codicon-git-branch')).toBeNull()
    expect(getByText(row.el, 'steward').dataset.state).toBe('attention')
  })

  it('labels a plain worktree by its name, since its folder is the parent\'s', () => {
    const item: SidebarItem = {
      kind: 'worktree',
      workspace: workspace({ id: 'a1', name: 'fix-thing', path: '~/code/steward', parentID: 'a', plainWorktree: true }),
      id: 'a1',
    }
    const row = worktreeRow(item, { ...NO_PR, selected: false, style: 'idle', busy: false, branch: null, onSelect: vi.fn(), onContextMenu: vi.fn(), autoPullStatus: null })
    expect(getByText(row.el, 'fix-thing').dataset.state).toBe('idle')
    expect(row.el.getAttribute('title')).toBe('fix-thing')
    expect(row.el.textContent).toBe('fix-thing')
  })

  it('shows the work-status badge on a worktree row too', () => {
    const item: SidebarItem = {
      kind: 'worktree',
      workspace: workspace({ id: 'a1', path: '~/code/steward/fix-thing', parentID: 'a', workStatus: 'workOnItLater' }),
      id: 'a1',
    }
    const row = worktreeRow(item, { ...NO_PR, selected: false, style: 'idle', busy: false, branch: null, onSelect: vi.fn(), onContextMenu: vi.fn(), autoPullStatus: null })
    const badge = getByRole(row.el, 'img', { name: 'Work on It Later' })
    expect(badge.classList.contains('sidebar-work-status-badge--workOnItLater')).toBe(true)
  })

  it('is focusable via keyboard', () => {
    const item: SidebarItem = {
      kind: 'worktree',
      workspace: workspace({ id: 'a1', path: '~/code/steward/fix-thing', parentID: 'a' }),
      id: 'a1',
    }
    const row = worktreeRow(item, { ...NO_PR, selected: false, style: 'idle', busy: false, branch: null, onSelect: vi.fn(), onContextMenu: vi.fn(), autoPullStatus: null })
    expect(row.el.getAttribute('tabindex')).toBe('0')
  })

  it('activates on Enter and Space, like the other rows', () => {
    const item: SidebarItem = {
      kind: 'worktree',
      workspace: workspace({ id: 'a1', path: '~/code/steward/fix-thing', parentID: 'a' }),
      id: 'a1',
    }
    const onSelect = vi.fn()
    const row = worktreeRow(item, { ...NO_PR, selected: false, style: 'idle', busy: false, branch: null, onSelect, onContextMenu: vi.fn(), autoPullStatus: null })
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
    const row = worktreeRow(item, { ...NO_PR, selected: false, style: 'idle', busy: false, branch: null, onSelect: vi.fn(), onContextMenu: vi.fn(), autoPullStatus: null })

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
      busy: false,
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
    expect(queryByText(el, '#42')).toBeNull()
    expect([...el.children].map((child) => child.className)).toEqual(['sidebar-row__main'])
  })

  it('puts the PR line above the branch line, the number in the row name style, then the title', () => {
    const el = row()
    expect([...el.children].map((child) => child.className)).toEqual(['sidebar-row__pr', 'sidebar-row__main', 'sidebar-row__secondary'])
    expect(getByText(el, '#42').dataset.state).toBe('running')
    expect(getByText(el, 'Add the dot').previousElementSibling).toBe(getByText(el, '#42'))
  })

  it.each([
    ['passed', 'CI passed'],
    ['running', 'CI running'],
    ['failed', 'CI failed'],
  ] as const)('tints the PR icon %s on an open PR, labelled %s', (ciStatus, label) => {
    const el = row({ ciStatus })
    const icon = getByRole(el, 'img', { name: label })
    expect(icon.classList.contains('codicon-git-pull-request')).toBe(true)
    expect(icon.classList.contains(`sidebar-ci-icon--${ciStatus}`)).toBe(true)
    expect(icon.getAttribute('title')).toBe(label)
    expect(el.querySelector('.codicon-git-branch')).toBeNull()
    expect(getByText(el, '#42').previousElementSibling).toBeNull()
  })

  it('shows an untinted PR icon and nothing ahead of the number on an open PR with no CI status', () => {
    const el = row({ ciStatus: null })
    const icon = el.querySelector('.codicon-git-pull-request')
    expect(icon).not.toBeNull()
    expect([...icon!.classList].some((c) => c.startsWith('sidebar-ci-icon--'))).toBe(false)
    expect(icon!.hasAttribute('title')).toBe(false)
    expect(icon!.hasAttribute('aria-label')).toBe(false)
    expect(getByText(el, '#42').previousElementSibling).toBeNull()
  })

  it.each([
    ['MERGED', 'Merged', 'sidebar-pr-badge--merged'],
    ['CLOSED', 'Closed', 'sidebar-pr-badge--closed'],
  ] as const)('shows the %s badge, with no tooltip', (state, text, tint) => {
    const el = row({ pullRequest: pullRequest({ state }) })
    const badge = getByText(el, text)
    expect(getByText(el, '#42').previousElementSibling).toBe(badge)
    expect(badge.classList.contains(tint)).toBe(true)
    expect(badge.hasAttribute('title')).toBe(false)
  })

  it('shows the badge and leaves the PR icon untinted when both are present', () => {
    const el = row({ pullRequest: pullRequest({ state: 'MERGED' }), ciStatus: 'failed' })
    expect(getByText(el, '#42').previousElementSibling?.textContent).toBe('Merged')
    expect(el.querySelector('.codicon-git-pull-request')).not.toBeNull()
    expect(queryByRole(el, 'img', { name: 'CI failed' })).toBeNull()
  })

  it('puts the author beside the directory caption, with its tooltip and label', () => {
    const el = row({ branch: 'renamed-branch' })
    const author = getByLabel(el, 'Opened by alice')
    expect(author.parentElement?.textContent).toBe('fix-thing · alice')
    expect(author.getAttribute('title')).toBe('Pull request opened by alice')
    expect(getByText(el, '·').getAttribute('aria-hidden')).toBe('true')
  })

  it('shows the author alone when the directory collapses', () => {
    const el = row({ branch: 'fix-thing' })
    expect(getByLabel(el, 'Opened by alice').parentElement?.textContent).toBe('alice')
    expect(queryByText(el, '·')).toBeNull()
  })

  it('shows a ghost author as no author', () => {
    expect(queryByLabel(row({ pullRequest: pullRequest({ author: null }) }), /^Opened by/)).toBeNull()
  })

  it('replaces the work-status glyph with the approval glyph when I approved the PR', () => {
    const approved = { ...item, workspace: { ...item.workspace, workStatus: 'waitingForAuthorReply' as const } }
    const el = row({ approval: 'byViewer' }, approved)
    const glyph = getByRole(el, 'img', { name: 'You approved this pull request' })
    expect(glyph.classList.contains('codicon-verified-filled')).toBe(true)
    expect(glyph.classList.contains('sidebar-approval-badge--byViewer')).toBe(true)
    expect(glyph.getAttribute('title')).toBe('You approved this pull request')
    expect(queryAllByRole(el, 'img')).toEqual([glyph])
  })

  it('keeps the work-status glyph beside the approval glyph when my own PR is approved', () => {
    const waiting = { ...item, workspace: { ...item.workspace, workStatus: 'waitingForCI' as const } }
    const el = row({ approval: 'ofViewersPullRequest' }, waiting)
    const glyph = getByRole(el, 'img', { name: 'Your pull request is approved' })
    expect(glyph.classList.contains('codicon-verified-filled')).toBe(true)
    expect(glyph.getAttribute('title')).toBe('Your pull request is approved')
    expect(getByRole(el, 'img', { name: 'Waiting for CI' }).classList.contains('sidebar-work-status-badge--waitingForCI')).toBe(true)
  })

  it('shows the recheck spinner while Check PR State runs', () => {
    const spinner = getByRole(row({ rechecking: true }), 'status', { name: 'Checking pull request state…' })
    expect(spinner.classList.contains('sidebar-row-spinner')).toBe(true)
    expect(spinner.getAttribute('title')).toBe('Checking pull request state…')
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

  it('points down when open and right when folded', () => {
    const open = workspaceRow(item, options)
    const folded = workspaceRow(item, { ...options, folded: true })
    const openFold = getByRole(open.el, 'button', { name: 'Hide 2 worktrees' })
    const foldedFold = getByRole(folded.el, 'button', { name: 'Show 2 worktrees' })
    expect(openFold.querySelector('.codicon-chevron-down')).not.toBeNull()
    expect(openFold.getAttribute('aria-expanded')).toBe('true')
    expect(foldedFold.querySelector('.codicon-chevron-right')).not.toBeNull()
    expect(foldedFold.getAttribute('aria-expanded')).toBe('false')
  })

  it('toggles the fold without selecting the row', () => {
    const onToggleFold = vi.fn()
    const onSelect = vi.fn()
    const row = workspaceRow(item, { ...options, onToggleFold, onSelect })
    getByRole(row.el, 'button', { name: 'Hide 2 worktrees' }).dispatchEvent(new Event('click', { bubbles: true }))
    expect(onToggleFold).toHaveBeenCalledOnce()
    expect(onSelect).not.toHaveBeenCalled()
  })

  // Enter on the focused chevron used to bubble to the row, whose handler called `preventDefault`
  // — which cancels a `<button>`'s own activation, so the chevron was tabbable and inert while the
  // row acted in its place. The "+" had it too; the guard is on the row, so both are covered.
  it('leaves an Enter on the chevron to the button, rather than selecting the row', () => {
    const onSelect = vi.fn()
    const row = workspaceRow(item, { ...options, onSelect })
    const chevron = getByRole(row.el, 'button', { name: 'Hide 2 worktrees' })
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
    getByText(row.el, 'steward').dispatchEvent(new Event('click', { bubbles: true }))
    expect(onSelect).toHaveBeenCalledOnce()
  })

  it('names what it will hide or show, in the singular and the plural', () => {
    const two = workspaceRow(item, options)
    const one = workspaceRow({ ...item, worktreeCount: 1 }, { ...options, folded: true })
    expect(getByRole(two.el, 'button', { name: 'Hide 2 worktrees' }).getAttribute('title')).toBe('Hide 2 worktrees')
    expect(getByRole(one.el, 'button', { name: 'Show 1 worktree' }).getAttribute('title')).toBe('Show 1 worktree')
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
    expect(row.el.getAttribute('title')).toBe('steward\n~/code/steward')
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
    const row = workspaceRow(item, { ...options, logoURL: 'https://github.com/acme.png' })
    const img = row.el.querySelector('img')
    expect(img?.getAttribute('src')).toMatch(/^https:\/\/github\.com\/acme\.png\?size=48&stamp=\d+$/)
    expect(row.el.getAttribute('data-initial')).toBe('S')
  })

  it('renders no image at all when the workspace has no remote', () => {
    expect(workspaceRow(item, options).el.querySelector('img')).toBeNull()
  })

  it('drops the image when the avatar fails to load', () => {
    const row = workspaceRow(item, { ...options, logoURL: 'https://gitlab.com/nobody.png' })
    const img = row.el.querySelector('img')!
    img.dispatchEvent(new Event('error'))
    expect(row.el.querySelector('img')).toBeNull()
  })

  // A row is rebuilt on every selection, branch and PR change. A 404 is not served from the memory
  // cache the way a 200 is, so re-creating the image would re-request it for the window's life.
  it('asks again for nothing once a URL has failed', () => {
    const logoURL = 'https://gitlab.example.com/nobody.png'
    const first = workspaceRow(item, { ...options, logoURL })
    expect(first.el.querySelector('img')).not.toBeNull()
    first.el.querySelector('img')!.dispatchEvent(new Event('error'))

    const rebuilt = workspaceRow(item, { ...options, logoURL })
    expect(rebuilt.el.querySelector('img')).toBeNull()
    // The suppression is per URL, not global: another workspace's logo still loads.
    expect(
      workspaceRow(item, { ...options, logoURL: 'https://github.com/still-fine.png' }).el.querySelector('img'),
    ).not.toBeNull()
  })

  // `error` cannot tell a 404 from a dead connection, so a launch on sleeping wifi would otherwise
  // write off every avatar until the app restarts.
  it('asks again once the network comes back', () => {
    const logoURL = 'https://github.com/offline-for-now.png'
    const first = workspaceRow(item, { ...options, logoURL })
    first.el.querySelector('img')!.dispatchEvent(new Event('error'))
    expect(workspaceRow(item, { ...options, logoURL }).el.querySelector('img')).toBeNull()

    window.dispatchEvent(new Event('online'))
    expect(workspaceRow(item, { ...options, logoURL }).el.querySelector('img')).not.toBeNull()
  })

  // The logo hangs left of the text column. Flattened back into the row, the logo would stack
  // above the name instead.
  it('puts the name in one column beside the logo, and the path in the tooltip', () => {
    const row = workspaceRow(item, { ...options, logoURL: 'https://github.com/one-column.png' })
    const text = row.el.querySelector('.sidebar-row__text')

    // Asserted before it is read, not with `?.`: an optional chain off a missing element yields
    // `undefined`, and `expect(undefined).not.toBeNull()` passes — the renamed-class mutation of
    // this very test went green that way.
    expect(text).not.toBeNull()
    expect(text!.querySelector('.sidebar-row__main')).not.toBeNull()
    expect(row.el.querySelector('.sidebar-path')).toBeNull()
    expect(row.el.getAttribute('title')).toBe(`${item.workspace.name}\n${item.workspace.displayPath ?? item.workspace.path}`)
    // A sibling of that column, not inside it: inside, it would sit on the name line alone.
    expect(row.el.querySelector('img')!.parentElement).toBe(row.el)
  })

  it('keeps the avatar host out of the referrer', () => {
    const row = workspaceRow(item, { ...options, logoURL: 'https://github.com/acme.png' })
    expect(row.el.querySelector('img')?.getAttribute('referrerpolicy')).toBe('no-referrer')
  })
})
