import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RemoteListsRowView } from '../../src/renderer/remoteListsRow.ts'
import type { Workspace } from '../../src/shared/workspace.ts'

class FakeResizeObserver {
  observe(): void {}
  disconnect(): void {}
}

let calls: { issues: string[]; pullRequests: string[] }

beforeEach(() => {
  calls = { issues: [], pullRequests: [] }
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
        return Promise.resolve({ status: 'ok', items: [] })
      },
      pullRequestsBrowseURL: () => Promise.resolve(null),
      onRefresh: () => () => {},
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
    plainWorktree: false, claudeCommand: null, remoteCommand: null, workStatus: null, autoPullOnActivate: null,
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
