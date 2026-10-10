import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RemoteListsRowView } from '../../../src/renderer/remoteListsRow.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'

class FakeResizeObserver {
  observe(): void {}
  disconnect(): void {}
}

let calls: { issues: string[]; pullRequests: string[] }
let pulls: unknown[]
let refresh: Array<() => void>

beforeEach(() => {
  calls = { issues: [], pullRequests: [] }
  pulls = []
  refresh = []
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  vi.stubGlobal('stewardx', {
    remoteLists: {
      issues: (id: string) => {
        calls.issues.push(id)
        return Promise.resolve({ status: 'ok', items: [] })
      },
      issuesBrowseURL: () => Promise.resolve(null),
      pullRequests: (id: string) => {
        calls.pullRequests.push(id)
        return Promise.resolve({ status: 'ok', items: pulls })
      },
      pullRequestsBrowseURL: () => Promise.resolve(null),
      searchPullRequests: () => Promise.resolve({ status: 'ok', items: [] }),
      onRefresh: (cb: () => void) => {
        refresh.push(cb)
        return () => {}
      },
    },
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

// The list cache is the app's one: a path no other test uses keeps each read here a real one.
let unique = 0
function workspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: 'w1', name: 'repo', path: `/remote-lists-row-${(unique += 1)}`, parentID: null, group: null, archivedAt: null,
    plainWorktree: false, claudeCommand: null, remoteCommand: null, ghCommand: null, browserURL: null, workStatus: null, parked: false, autoPullOnActivate: null,
    issuesEnabled: null, issueSource: null, fizzyBoardID: null, pullRequestsEnabled: null, pullRequestsFilter: null, commands: null,
    ...overrides,
  }
}

function titles(row: RemoteListsRowView): string[] {
  return [...row.el.querySelectorAll('.remote-list__title')].map((el) => el.textContent ?? '')
}

function mounted(): RemoteListsRowView {
  const row = new RemoteListsRowView()
  document.body.append(row.el)
  return row
}

describe('RemoteListsRowView', () => {
  it('hands the PR map to the Pull Requests pane, which greys out a pull request a worktree has', async () => {
    const url = 'https://github.com/o/r/pull/7'
    pulls = [{ number: 7, title: 'T', url, author: null, isDraft: false, updatedAt: '2026-09-01T00:00:00Z', reviewRequested: false }]
    const store = {
      value: { wt: { number: 7, title: 'T', url, headRefName: 'b', state: 'OPEN' as const, isDraft: false, author: null } },
      subscribe: () => () => {},
    }
    const row = new RemoteListsRowView(undefined, store)
    document.body.append(row.el)
    row.show(workspace(), true)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(row.el.querySelector('[data-testid="github-pr-7"]')?.classList.contains('remote-list-row--muted')).toBe(true)
    row.dispose()
  })

  it('shows Issues and Pull Requests side by side, Issues first, with a column splitter between them', () => {
    const row = mounted()
    expect(row.show(workspace(), true)).toBe(true)
    const split = row.el.querySelector(':scope > .splitter')!
    expect(split.className).toContain('splitter--columns')
    expect(split.children[0]?.querySelector('.remote-list__title')?.textContent).toBe('Issues')
    expect(split.children[2]?.querySelector('.remote-list__title')?.textContent).toBe('Pull Requests')
    expect(calls).toEqual({ issues: ['w1'], pullRequests: ['w1'] })
    row.dispose()
  })

  it('fills the row with Issues alone when pull requests are None', () => {
    const row = mounted()
    expect(row.show(workspace({ pullRequestsFilter: 'noPullRequests' }), true)).toBe(true)
    expect(row.el.querySelector('.splitter')).toBeNull()
    expect(row.el.children).toHaveLength(1)
    expect(titles(row)).toEqual(['Issues'])
    expect(calls.pullRequests).toEqual([])
    row.dispose()
  })

  it('fills the row with Pull Requests alone when issues are off', () => {
    const row = mounted()
    expect(row.show(workspace({ issuesEnabled: false }), true)).toBe(true)
    expect(row.el.querySelector('.splitter')).toBeNull()
    expect(row.el.children).toHaveLength(1)
    expect(titles(row)).toEqual(['Pull Requests'])
    expect(calls.issues).toEqual([])
    row.dispose()
  })

  it('shows nothing, reading nothing, when neither shows', () => {
    const row = mounted()
    expect(row.show(workspace({ issuesEnabled: false, pullRequestsEnabled: false }), true)).toBe(false)
    expect(row.el.children).toHaveLength(0)
    expect(calls).toEqual({ issues: [], pullRequests: [] })
    row.dispose()
  })

  it('shows nothing for a worktree or a folder with no repository', () => {
    const row = mounted()
    expect(row.show(workspace({ parentID: 'w0' }), true)).toBe(false)
    expect(row.show(workspace(), false)).toBe(false)
    expect(row.show(null, true)).toBe(false)
    expect(calls).toEqual({ issues: [], pullRequests: [] })
    row.dispose()
  })

  it('collapses the splitter when a settings edit turns one pane off, and brings it back', () => {
    const row = mounted()
    const target = workspace()
    row.show(target, true)
    expect(row.el.querySelector('.splitter')).not.toBeNull()

    row.show({ ...target, pullRequestsFilter: 'noPullRequests' }, true)
    expect(row.el.querySelector('.splitter')).toBeNull()
    expect(titles(row)).toEqual(['Issues'])

    row.show({ ...target, issuesEnabled: false, pullRequestsFilter: 'all' }, true)
    expect(row.el.querySelector('.splitter')).toBeNull()
    expect(titles(row)).toEqual(['Pull Requests'])

    row.show(target, true)
    expect(row.el.querySelector(':scope > .splitter--columns')).not.toBeNull()
    expect(titles(row)).toEqual(['Issues', 'Pull Requests'])
    row.dispose()
  })

  it('rebuilds the splitter with the dragged ratio after a collapse, not the default', () => {
    const original = Element.prototype.getBoundingClientRect
    Element.prototype.getBoundingClientRect = () => ({ top: 0, left: 0, width: 1006, height: 400 }) as DOMRect
    try {
      const row = mounted()
      const target = workspace()
      row.show(target, true)
      const divider = row.el.querySelector<HTMLElement>('.splitter__divider')!
      divider.setPointerCapture = () => {}
      divider.releasePointerCapture = () => {}
      divider.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1 }))
      divider.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientX: 303 }))
      divider.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1 }))
      expect(row.el.querySelector<HTMLElement>('.splitter')!.style.gridTemplateColumns).toBe('0.3fr 6px 0.7fr')

      row.show({ ...target, pullRequestsFilter: 'noPullRequests' }, true)
      row.show(target, true)
      expect(row.el.querySelector<HTMLElement>('.splitter')!.style.gridTemplateColumns).toBe('0.3fr 6px 0.7fr')
      row.dispose()
    } finally {
      Element.prototype.getBoundingClientRect = original
    }
  })

  it.each([
    ['Issues', { issuesEnabled: false }, 'issues', 'pullRequests'],
    ['Pull Requests', { pullRequestsFilter: 'noPullRequests' }, 'pullRequests', 'issues'],
  ] as const)('stops the %s pane once a settings edit hides it, so a refresh reads nothing for it', async (_name, hide, hidden, kept) => {
    const row = mounted()
    const target = workspace()
    row.show(target, true)
    await Promise.resolve()
    row.show({ ...target, ...hide }, true)
    for (const fire of refresh) fire()
    expect(calls[hidden]).toEqual(['w1'])
    expect(calls[kept]).toEqual(['w1', 'w1'])
    row.dispose()
  })

  it('keeps one splitter across a re-show with both panes', () => {
    const row = mounted()
    const target = workspace()
    row.show(target, true)
    const split = row.el.querySelector<HTMLElement>(':scope > .splitter')!
    row.show(target, true)
    expect(row.el.querySelector(':scope > .splitter')).toBe(split)
    row.dispose()
  })
})
