import { afterEach, describe, expect, it, vi } from 'vitest'
import { SidebarView } from '../../src/renderer/sidebar.ts'
import type { Workspace } from '../../src/shared/workspace.ts'
import type { StewardXApi } from '../../src/preload/preload.ts'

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

function stubApi(overrides: {
  read?: () => Promise<Awaited<ReturnType<StewardXApi['workspaces']['read']>>>
  collapsedGroups?: () => Promise<string[]>
}): StewardXApi {
  return {
    versions: { electron: '1', node: '1', chrome: '1' },
    workspaces: {
      read: overrides.read ?? (() => Promise.resolve({ ok: true, workspaces: [], gitRepoIDs: [] })),
    },
    uiState: {
      collapsedGroups: overrides.collapsedGroups ?? (() => Promise.resolve([])),
      setCollapsedGroups: vi.fn(() => Promise.resolve()),
    },
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('SidebarView', () => {
  it('renders the rows for a loaded fixture list', async () => {
    const fixture = [
      workspace({ id: 'a', name: 'steward', group: 'Work' }),
      workspace({ id: 'a1', name: 'fix-thing', path: '~/code/steward/fix-thing', parentID: 'a' }),
      workspace({ id: 'b', name: 'other', path: '~/code/other' }),
    ]
    vi.stubGlobal('stewardx', stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture, gitRepoIDs: ['a'] }) }))

    const sidebar = new SidebarView(() => {})
    await sidebar.ready

    const rows = sidebar.el.querySelectorAll('.sidebar-row')
    expect(rows).toHaveLength(4)
    expect(sidebar.el.textContent).toContain('Work (1)')
    expect(sidebar.el.textContent).toContain('steward')
    expect(sidebar.el.textContent).toContain('~/code/steward')
    expect(sidebar.el.textContent).toContain('fix-thing')
    expect(sidebar.el.textContent).toContain('other')
    expect(sidebar.el.querySelector('.codicon-source-control')).not.toBeNull()
  })

  it('selects a workspace on click and reports it', async () => {
    const fixture = [workspace({ id: 'a', name: 'steward' })]
    vi.stubGlobal('stewardx', stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture, gitRepoIDs: [] }) }))

    const onSelect = vi.fn()
    const sidebar = new SidebarView(onSelect)
    await sidebar.ready

    sidebar.el.querySelector('.sidebar-row--workspace')!.dispatchEvent(new Event('click', { bubbles: true }))

    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }))
    expect(sidebar.el.querySelector('.sidebar-row--workspace')!.classList.contains('sidebar-row--selected')).toBe(true)
  })

  it('folds a group on header click and saves the collapsed set', async () => {
    const fixture = [
      workspace({ id: 'a', name: 'steward', group: 'Work' }),
      workspace({ id: 'b', name: 'other', group: 'Work' }),
    ]
    const setCollapsedGroups = vi.fn(() => Promise.resolve())
    vi.stubGlobal(
      'stewardx',
      {
        ...stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture, gitRepoIDs: [] }) }),
        uiState: { collapsedGroups: () => Promise.resolve([]), setCollapsedGroups },
      } satisfies StewardXApi,
    )

    const sidebar = new SidebarView(() => {})
    await sidebar.ready

    const header = sidebar.el.querySelector('.sidebar-row--group')!
    expect(header.querySelector('.codicon-chevron-down')).not.toBeNull()

    header.dispatchEvent(new Event('click', { bubbles: true }))

    expect(setCollapsedGroups).toHaveBeenCalledWith(['Work'])
    expect(sidebar.el.querySelector('.sidebar-row--group')!.querySelector('.codicon-chevron-right')).not.toBeNull()
    expect(sidebar.el.querySelectorAll('.sidebar-row--workspace')).toHaveLength(0)
  })

  it('renders an error banner on a failed load, keeping previous rows underneath', async () => {
    const fixture = [workspace({ id: 'a', name: 'steward' })]
    let call = 0
    vi.stubGlobal(
      'stewardx',
      stubApi({
        read: () => {
          call += 1
          return call === 1
            ? Promise.resolve({ ok: true, workspaces: fixture, gitRepoIDs: [] })
            : Promise.resolve({ ok: false, error: 'Could not read workspaces.json: boom' })
        },
      }),
    )

    const sidebar = new SidebarView(() => {})
    await sidebar.ready
    expect(sidebar.el.querySelector('.sidebar-banner')).toBeNull()

    await sidebar.load()

    expect(sidebar.el.querySelector('.sidebar-banner')?.textContent).toContain('boom')
    expect(sidebar.el.textContent).toContain('steward')
  })
})
