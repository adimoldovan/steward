import { describe, expect, it, vi } from 'vitest'
import { groupHeaderRow, workspaceRow, worktreeRow, type WorkspaceRowOptions, type WorktreeRowOptions } from '../../../src/renderer/sidebarRows.ts'
import { getByLabel, getByRole, getByText, queryAllByRole, queryByLabel, queryByRole, queryByText } from '../helpers/query.ts'
import type { SidebarItem } from '../../../src/shared/sidebarItems.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'
import { workspace as makeWorkspace } from '../helpers/workspace.ts'
import type { WorktreePullRequest } from '../../../src/shared/worktreePullRequest.ts'

type WorkspaceItem = Extract<SidebarItem, { kind: 'workspace' }>
type WorktreeItem = Extract<SidebarItem, { kind: 'worktree' }>

function workspace(overrides: Partial<Workspace> = {}): Workspace {
  return makeWorkspace({ id: 'a', name: 'steward', path: '~/code/steward', ...overrides })
}

function wsItem(overrides: Partial<Workspace> = {}, worktreeCount = 0): WorkspaceItem {
  return { kind: 'workspace', workspace: workspace(overrides), id: 'a', worktreeCount, hiddenAttention: false }
}

function wtItem(overrides: Partial<Workspace> = {}): WorktreeItem {
  return { kind: 'worktree', workspace: workspace({ id: 'a1', path: '~/code/steward/fix-thing', parentID: 'a', ...overrides }), id: 'a1' }
}

function wsRow(item: WorkspaceItem = wsItem(), options: Partial<WorkspaceRowOptions> = {}): HTMLElement {
  return workspaceRow(item, {
    draggable: false,
    selected: false,
    isGitRepo: false,
    style: 'idle',
    onSelect: vi.fn(),
    onContextMenu: vi.fn(),
    onAddWorktree: null,
    isCreatingWorktree: false,
    autoPullStatus: null,
    folded: false,
    onToggleFold: vi.fn(),
    logoURL: null,
    ...options,
  }).el
}

function wtRow(item: WorktreeItem = wtItem(), options: Partial<WorktreeRowOptions> = {}): HTMLElement {
  return worktreeRow(item, {
    pullRequest: null,
    ciStatus: null,
    approval: null,
    rechecking: false,
    selected: false,
    draggable: false,
    style: 'idle',
    busy: false,
    branch: null,
    onSelect: vi.fn(),
    onContextMenu: vi.fn(),
    autoPullStatus: null,
    ...options,
  }).el
}

const groupItem: SidebarItem = { kind: 'group', name: 'Work', rootIDs: ['a', 'b', 'hidden'], shownCount: 2, needsAttention: false, id: 'steward.group:Work' }

describe('groupHeaderRow', () => {
  // The title names the row in the collapsed rail, where it is otherwise a bare chevron.
  it('shows the name and count, says whether it is open, and toggles on click', () => {
    const onToggle = vi.fn()
    const folded = groupHeaderRow(groupItem, { collapsed: true, needsAttention: false, draggable: false, onToggle }).el
    const open = groupHeaderRow(groupItem, { collapsed: false, needsAttention: true, draggable: false, onToggle }).el

    expect(getByText(folded, 'Work (2)').dataset.state).toBe('idle')
    expect(folded.getAttribute('title')).toBe('Work (2)')
    expect(folded.getAttribute('aria-expanded')).toBe('false')
    expect(open.getAttribute('aria-expanded')).toBe('true')
    expect(getByText(open, 'Work (2)').dataset.state).toBe('attention')
    open.dispatchEvent(new Event('click', { bubbles: true }))
    expect(onToggle).toHaveBeenCalledOnce()
  })
})

// happy-dom focuses any element, so `focus()` would prove nothing: read the tab order instead.
describe.each([
  ['group header', (onSelect: () => void) => groupHeaderRow(groupItem, { collapsed: true, needsAttention: false, draggable: false, onToggle: onSelect }).el],
  ['workspace row', (onSelect: () => void) => wsRow(wsItem(), { onSelect })],
  ['worktree row', (onSelect: () => void) => wtRow(wtItem(), { onSelect })],
])('the %s keyboard', (_kind, make) => {
  it('is in the tab order, and acts on Enter and Space, not on other keys', () => {
    const onSelect = vi.fn()
    const row = make(onSelect)
    expect(row.tabIndex).toBe(0)
    for (const key of ['Enter', ' ', 'Escape', 'a']) row.dispatchEvent(new KeyboardEvent('keydown', { key }))
    expect(onSelect).toHaveBeenCalledTimes(2)
  })
})

describe('workspaceRow', () => {
  it('shows the name in its style, and keeps the display path in the tooltip only', () => {
    const row = wsRow(wsItem({ path: '/Users/me/code/steward', displayPath: '~/code/steward' }), { style: 'running' })
    expect(getByText(row, 'steward').dataset.state).toBe('running')
    expect(row.textContent).not.toContain('code/steward')
    expect(row.getAttribute('title')).toBe('steward\n~/code/steward')
  })

  it('shows the git badge only for a git repo, and the work-status glyph only for a status', () => {
    expect(queryAllByRole(wsRow(), 'img')).toEqual([])
    getByRole(wsRow(wsItem(), { isGitRepo: true }), 'img', { name: 'Git repository' })
    getByRole(wsRow(wsItem({ workStatus: 'waitingForCI' })), 'img', { name: 'Waiting for CI' })
  })

  // `null` renders no button at all — not a disabled one — so a workspace that can't host a
  // worktree shows no affordance for it.
  it('renders no "+" at all when onAddWorktree is null', () => {
    const row = wsRow()
    expect(queryByRole(row, 'button', { name: 'Add worktree' })).toBeNull()
    expect(queryByRole(row, 'progressbar')).toBeNull()
  })

  it('names the kind of worktree the "+" makes', () => {
    const title = (isGitRepo: boolean) => getByRole(wsRow(wsItem(), { isGitRepo, onAddWorktree: vi.fn() }), 'button', { name: 'Add worktree' }).getAttribute('title')
    expect(title(true)).toMatch(/^Create a git worktree of this repository/)
    expect(title(false)).toMatch(/^Create a parallel worktree that shares this folder/)
  })

  // Without stopPropagation the click would both add a worktree and select the row.
  it('reads shiftKey off the "+" click and does not select the row', () => {
    const onAddWorktree = vi.fn()
    const onSelect = vi.fn()
    const button = getByRole(wsRow(wsItem(), { onAddWorktree, onSelect }), 'button', { name: 'Add worktree' })

    button.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: false }))

    expect(onAddWorktree.mock.calls).toEqual([[true], [false]])
    expect(onSelect).not.toHaveBeenCalled()
  })
})

/**
 * Auto-pull's passive marker (f-171). A failure is never an alert, so the glyph *and its tooltip*
 * are the whole surface: the message is what tells the user why the branch isn't current.
 */
describe('the auto-pull badge', () => {
  it('shows nothing idle, a progress glyph while a pull runs, and git\'s own message after a failure', () => {
    expect(queryByLabel(wsRow(), /^Auto-pull/)).toBeNull()
    getByRole(wsRow(wsItem(), { autoPullStatus: { kind: 'inProgress' } }), 'img', { name: 'Auto-pull in progress' })

    const message = 'Could not pull:\nfatal: refusing to merge'
    const badge = getByLabel(wsRow(wsItem(), { autoPullStatus: { kind: 'failed', message } }), /^Auto-pull failed/)
    expect(badge.getAttribute('title')).toBe(message)
    expect(badge.getAttribute('aria-label')).toBe(`Auto-pull failed: ${message}`)
  })
})

describe('worktreeRow', () => {
  // section 8: git-backed is the default, plain (`square.on.square`) is the exception. The codicon
  // is the only thing that tells the two apart.
  it.each([
    [false, '.codicon-git-branch'],
    [true, '.codicon-files'],
  ] as const)('marks a plainWorktree %s row with %s', (plainWorktree, icon) => {
    const row = wtRow(wtItem({ plainWorktree }))
    expect(row.querySelectorAll('.codicon-git-branch, .codicon-files')).toHaveLength(1)
    expect(row.querySelector(icon)).not.toBeNull()
  })

  // The label rules are `worktreeLabels`'s own tests; this is the wiring, read off the rendered row.
  it('labels by the directory until the branch is known, then by the branch with the directory as caption', () => {
    expect(wtRow().textContent).toBe('fix-thing')
    const named = wtRow(wtItem(), { branch: 'renamed-branch', style: 'attention' })
    expect(getByText(named, 'renamed-branch').dataset.state).toBe('attention')
    expect(getByText(named, 'fix-thing').dataset.state).toBeUndefined()
  })

  it('labels a plain worktree by its name, since its folder is the parent\'s', () => {
    const row = wtRow(wtItem({ name: 'fix-thing', path: '~/code/steward', plainWorktree: true }))
    expect(row.getAttribute('title')).toBe('fix-thing')
    expect(row.textContent).toBe('fix-thing')
  })

  it('shows the work-status glyph', () => {
    getByRole(wtRow(wtItem({ workStatus: 'workOnItLater' })), 'img', { name: 'Work on It Later' })
  })

  it('shows the pin only for a permanent worktree', () => {
    expect(queryByRole(wtRow(), 'img', { name: 'Permanent' })).toBeNull()
    getByRole(wtRow(wtItem({ permanent: true })), 'img', { name: 'Permanent' })
  })

  // A column-flex row stacks its direct children, so the glyph and the name must share
  // `.sidebar-row__main`. happy-dom does no layout, so only the structure can show it.
  it('wraps the icon and name in a shared .sidebar-row__main container', () => {
    const row = wtRow()
    expect([...row.children].map((child) => child.className)).toEqual(['sidebar-row__main'])
    expect([...row.children[0]!.children].map((child) => child.tagName)).toEqual(['I', 'SPAN'])
  })
})

describe('worktreeRow — the pull request', () => {
  function pullRequest(overrides: Partial<WorktreePullRequest> = {}): WorktreePullRequest {
    return { number: 42, title: 'Add the dot', url: 'https://github.com/o/steward/pull/42', headRefName: 'fix-thing', state: 'OPEN', isDraft: false, author: { login: 'alice' }, ...overrides }
  }

  function row(options: Partial<WorktreeRowOptions> = {}, item: WorktreeItem = wtItem()): HTMLElement {
    return wtRow(item, { style: 'running', branch: 'fix-thing', pullRequest: pullRequest(), ...options })
  }

  it('has no PR line when there is no PR', () => {
    expect(queryByText(row({ pullRequest: null, ciStatus: 'failed' }), '#42')).toBeNull()
  })

  it('puts the PR line above the branch line, the number in the row name style, then the title', () => {
    const el = row()
    expect(getByText(el, '#42').compareDocumentPosition(getByText(el, 'fix-thing')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(getByText(el, '#42').dataset.state).toBe('running')
    expect(getByText(el, 'Add the dot').previousElementSibling).toBe(getByText(el, '#42'))
  })

  // The tint class is the only colour the icon has; `sidebarCss.test.ts` holds the rule side.
  it.each([
    ['passed', 'CI passed'],
    ['running', 'CI running'],
    ['failed', 'CI failed'],
  ] as const)('tints the PR icon %s on an open PR, labelled %s', (ciStatus, label) => {
    const el = row({ ciStatus })
    const icon = getByRole(el, 'img', { name: label })
    expect(icon.classList.contains('codicon-git-pull-request')).toBe(true)
    expect(icon.classList.contains(`sidebar-ci-icon--${ciStatus}`)).toBe(true)
    expect(getByText(el, '#42').previousElementSibling).toBeNull()
  })

  it('shows an untinted, unnamed PR icon on an open PR with no CI status', () => {
    const el = row({ ciStatus: null })
    expect(el.querySelector('.codicon-git-pull-request')).not.toBeNull()
    expect(el.querySelector('[class*="sidebar-ci-icon--"]')).toBeNull()
    expect(queryAllByRole(el, 'img')).toEqual([])
  })

  it.each([
    ['MERGED', 'Merged', 'sidebar-pr-badge--merged'],
    ['CLOSED', 'Closed', 'sidebar-pr-badge--closed'],
  ] as const)('shows the %s badge ahead of the number, and no CI tint under it', (state, text, tint) => {
    const el = row({ pullRequest: pullRequest({ state }), ciStatus: 'failed' })
    const badge = getByText(el, text)
    expect(getByText(el, '#42').previousElementSibling).toBe(badge)
    expect(badge.classList.contains(tint)).toBe(true)
    expect(el.querySelector('.codicon-git-pull-request')).not.toBeNull()
    expect(queryByRole(el, 'img', { name: 'CI failed' })).toBeNull()
  })

  it('puts the author beside the directory caption, or alone when the directory collapses', () => {
    expect(getByLabel(row({ branch: 'renamed-branch' }), 'Opened by alice').parentElement?.textContent).toBe('fix-thing · alice')
    expect(getByText(row({ branch: 'renamed-branch' }), '·').getAttribute('aria-hidden')).toBe('true')
    expect(getByLabel(row(), 'Opened by alice').parentElement?.textContent).toBe('alice')
    expect(queryByLabel(row({ pullRequest: pullRequest({ author: null }) }), /^Opened by/)).toBeNull()
  })

  it('puts the author\'s picture from the PR\'s own host before the name', () => {
    const span = getByLabel(row(), 'Opened by alice')
    const picture = span.querySelector('img')
    expect(span.firstChild).toBe(picture)
    expect(span.lastChild?.textContent).toBe('alice')
    expect(picture?.getAttribute('src')).toMatch(/^https:\/\/github\.com\/alice\.png\?size=48&stamp=\d+$/)
    expect(picture?.getAttribute('referrerpolicy')).toBe('no-referrer')
    const enterprise = row({ pullRequest: pullRequest({ url: 'https://ghe.example.com/o/steward/pull/42', author: { login: 'b?b' } }) })
    expect(getByLabel(enterprise, 'Opened by b?b').querySelector('img')?.getAttribute('src')).toMatch(/^https:\/\/ghe\.example\.com\/b%3Fb\.png\?/)
    expect(getByLabel(row({ pullRequest: pullRequest({ url: 'file:///o/pull/42' }) }), 'Opened by alice').querySelector('img')).toBeNull()
  })

  it('replaces the work-status glyph with the approval glyph when I approved the PR, and keeps both on my own approved PR', () => {
    const waiting = wtItem({ workStatus: 'waitingForCI' })
    const mine = row({ approval: 'byViewer' }, waiting)
    expect(queryAllByRole(mine, 'img')).toEqual([getByRole(mine, 'img', { name: 'You approved this pull request' })])

    const theirs = row({ approval: 'ofViewersPullRequest' }, waiting)
    getByRole(theirs, 'img', { name: 'Your pull request is approved' })
    getByRole(theirs, 'img', { name: 'Waiting for CI' })
  })

  it('shows the recheck spinner while Check PR State runs, and one spinner, not two, while an archive overlaps', () => {
    expect(queryByRole(row({ rechecking: false }), 'progressbar')).toBeNull()
    getByRole(row({ rechecking: true }), 'progressbar', { name: 'Checking pull request state…' })
    expect(queryAllByRole(row({ rechecking: true, busy: true }), 'progressbar')).toHaveLength(1)
  })
})

describe('the fold chevron', () => {
  const item = wsItem({}, 2)

  it('names what it will hide or show, in the singular and the plural, and whether it is open', () => {
    expect(getByRole(wsRow(item), 'button', { name: 'Hide 2 worktrees' }).getAttribute('aria-expanded')).toBe('true')
    expect(getByRole(wsRow(wsItem({}, 1), { folded: true }), 'button', { name: 'Show 1 worktree' }).getAttribute('aria-expanded')).toBe('false')
  })

  it('toggles the fold without selecting the row, while a click elsewhere on the row selects it', () => {
    const onToggleFold = vi.fn()
    const onSelect = vi.fn()
    const row = wsRow(item, { onToggleFold, onSelect })

    getByRole(row, 'button', { name: 'Hide 2 worktrees' }).dispatchEvent(new Event('click', { bubbles: true }))
    expect(onToggleFold).toHaveBeenCalledOnce()
    expect(onSelect).not.toHaveBeenCalled()

    getByText(row, 'steward').dispatchEvent(new Event('click', { bubbles: true }))
    expect(onSelect).toHaveBeenCalledOnce()
  })

  // Enter on the focused chevron used to bubble to the row, whose handler called `preventDefault`
  // — which cancels a `<button>`'s own activation, so the chevron was tabbable and inert. The "+"
  // had it too; the guard is on the row, so both are covered.
  it('leaves an Enter on the chevron to the button, while the same key on the row selects', () => {
    const onSelect = vi.fn()
    const row = wsRow(item, { onSelect })
    const onChevron = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    getByRole(row, 'button', { name: 'Hide 2 worktrees' }).dispatchEvent(onChevron)
    expect(onSelect).not.toHaveBeenCalled()
    expect(onChevron.defaultPrevented).toBe(false)

    const onRow = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    row.dispatchEvent(onRow)
    expect(onSelect).toHaveBeenCalledOnce()
    expect(onRow.defaultPrevented).toBe(true)
  })
})

// The collapsed rail has room for one glyph a row, and it is CSS that picks it through
// `data-initial`. Without the attribute every workspace row in the rail is blank.
describe('the collapsed rail glyph', () => {
  it.each([
    ['steward', 'S'],
    ['  later', 'L'],
    ['   ', '•'],
  ])('gives %j the initial %s', (name, initial) => {
    expect(wsRow(wsItem({ name })).getAttribute('data-initial')).toBe(initial)
  })
})

// A workspace with no remote never asks for a logo, and a load that fails removes the image so
// the `:has()` rule hands back the initial.
//
// One URL per case below, because the set of failed URLs is module-level and nothing resets it: a
// case reusing a URL an earlier one errored would redden somewhere far from itself.
describe('the rail logo', () => {
  const logo = (logoURL: string | null) => wsRow(wsItem(), { isGitRepo: true, logoURL })

  // The logo hangs beside the text column, not inside it: inside, it would sit on the name line alone.
  it('requests the owner avatar beside the text column, without a referrer, keeping the initial as the fallback', () => {
    expect(logo(null).querySelector('img')).toBeNull()

    const row = logo('https://github.com/acme.png')
    const img = row.querySelector('img')!
    expect(img.getAttribute('src')).toMatch(/^https:\/\/github\.com\/acme\.png\?size=48&stamp=\d+$/)
    expect(img.getAttribute('referrerpolicy')).toBe('no-referrer')
    expect(img.getAttribute('draggable')).toBe('false')
    expect(row.getAttribute('data-initial')).toBe('S')
    expect(img.parentElement).toBe(row)
    expect(row.querySelector('.sidebar-row__text .sidebar-row__main')).not.toBeNull()
  })

  // A row is rebuilt on every selection, branch and PR change. A 404 is not served from the memory
  // cache the way a 200 is, so re-creating the image would re-request it for the window's life.
  it('drops a failed image, and asks for that URL again only once the network comes back', () => {
    const logoURL = 'https://gitlab.example.com/nobody.png'
    const first = logo(logoURL)
    first.querySelector('img')!.dispatchEvent(new Event('error'))
    expect(first.querySelector('img')).toBeNull()
    expect(logo(logoURL).querySelector('img')).toBeNull()
    expect(logo('https://github.com/still-fine.png').querySelector('img')).not.toBeNull()

    window.dispatchEvent(new Event('online'))
    expect(logo(logoURL).querySelector('img')).not.toBeNull()
  })
})
