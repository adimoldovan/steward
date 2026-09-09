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
    plainWorktree: false,
    claudeCommand: null,
    remoteCommand: null,
    ...overrides,
  }
}

function stubApi(overrides: {
  read?: () => Promise<Awaited<ReturnType<StewardXApi['workspaces']['read']>>>
  gitRepos?: () => Promise<string[]>
  collapsedGroups?: () => Promise<string[]>
}): StewardXApi {
  return {
    versions: { electron: '1', node: '1', chrome: '1' },
    workspaces: {
      read: overrides.read ?? (() => Promise.resolve({ ok: true, workspaces: [] })),
      gitRepos: overrides.gitRepos ?? (() => Promise.resolve([])),
    },
    uiState: {
      collapsedGroups: overrides.collapsedGroups ?? (() => Promise.resolve([])),
      setCollapsedGroups: vi.fn(() => Promise.resolve()),
      splitRatio: () => Promise.resolve(0.5),
      setSplitRatio: vi.fn(() => Promise.resolve()),
    },
    terminals: {
      open: () => Promise.resolve(),
      attach: () => Promise.resolve({ buffered: '', alive: false }),
      write: () => {},
      writeBinary: () => {},
      resize: () => {},
      restart: () => Promise.resolve(true),
      setForeground: () => {},
      onData: () => () => {},
      onExit: () => () => {},
      onState: () => () => {},
    },
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('SidebarView', () => {
  it('renders the rows for a loaded fixture list, in order', async () => {
    const fixture = [
      workspace({ id: 'a', name: 'steward', group: 'Work' }),
      workspace({ id: 'a1', name: 'fix-thing', path: '~/code/steward/fix-thing', parentID: 'a' }),
      workspace({ id: 'b', name: 'other', path: '~/code/other' }),
    ]
    vi.stubGlobal(
      'stewardx',
      stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture }), gitRepos: () => Promise.resolve(['a']) }),
    )

    const sidebar = new SidebarView(() => {})
    await sidebar.ready
    await sidebar.gitRepoIDsReady

    const rows = [...sidebar.el.querySelectorAll('.sidebar-row')]
    expect(rows.map((row) => row.className)).toEqual([
      'sidebar-row sidebar-row--group',
      'sidebar-row sidebar-row--workspace',
      'sidebar-row sidebar-row--worktree',
      'sidebar-row sidebar-row--workspace',
    ])
    expect(sidebar.el.textContent).toContain('Work (1)')
    expect(sidebar.el.textContent).toContain('steward')
    expect(sidebar.el.textContent).toContain('~/code/steward')
    expect(sidebar.el.textContent).toContain('fix-thing')
    expect(sidebar.el.textContent).toContain('other')
    expect(sidebar.el.querySelector('.codicon-source-control')).not.toBeNull()
  })

  // Review Important 2: readWorkspaces' git-badge stat is untimed and can hang forever on a
  // dead mount or a VM that isn't up. The badge fetch must be a second, independent call the
  // sidebar renders without — rows appear even if it never resolves.
  it('renders rows without waiting on the git-repo badge fetch, which can hang', async () => {
    const fixture = [workspace({ id: 'a', name: 'steward' })]
    vi.stubGlobal(
      'stewardx',
      stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture }), gitRepos: () => new Promise(() => {}) }),
    )

    const sidebar = new SidebarView(() => {})
    await sidebar.ready

    expect(sidebar.el.querySelectorAll('.sidebar-row--workspace')).toHaveLength(1)
    expect(sidebar.el.querySelector('.codicon-source-control')).toBeNull()
    sidebar.dispose()
  })

  it('selects a workspace on click and reports it', async () => {
    const fixture = [workspace({ id: 'a', name: 'steward' })]
    vi.stubGlobal('stewardx', stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture }) }))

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
        ...stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture }) }),
        uiState: {
          collapsedGroups: () => Promise.resolve([]),
          setCollapsedGroups,
          splitRatio: () => Promise.resolve(0.5),
          setSplitRatio: vi.fn(() => Promise.resolve()),
        },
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
            ? Promise.resolve({ ok: true, workspaces: fixture })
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

  // Review Important 1: a rejected IPC call (a thrown main-process handler, a missing
  // registerHandlers() registration) must render the banner too, not just a decoded `{ ok: false }`.
  it('renders the banner when the IPC call itself rejects', async () => {
    vi.stubGlobal(
      'stewardx',
      stubApi({ read: () => Promise.reject(new Error('workspaces:read is not registered')) }),
    )

    const sidebar = new SidebarView(() => {})
    await sidebar.ready

    expect(sidebar.el.querySelector('.sidebar-banner')?.textContent).toContain('workspaces:read is not registered')
    expect(sidebar.el.querySelector('.codicon-warning')).not.toBeNull()
  })

  // Review Minor 3: dispose() while the constructor's own load() is still in flight must stop
  // that load from rebuilding rows into the now-detached element.
  it('does not rebuild into a detached element when disposed before the initial load settles', async () => {
    let resolveRead: (value: Awaited<ReturnType<StewardXApi['workspaces']['read']>>) => void
    const pending = new Promise<Awaited<ReturnType<StewardXApi['workspaces']['read']>>>((resolve) => {
      resolveRead = resolve
    })
    vi.stubGlobal('stewardx', stubApi({ read: () => pending }))

    const sidebar = new SidebarView(() => {})
    sidebar.dispose()
    resolveRead!({ ok: true, workspaces: [workspace({ id: 'a' })] })
    await sidebar.ready

    expect(sidebar.el.querySelectorAll('.sidebar-row')).toHaveLength(0)
  })

  // Final review Minor: setBanner() lacked the disposed guard that rebuild() has, so a load()
  // that rejects after dispose() inserted a banner into the already-detached element.
  it('does not insert a banner into a detached element when disposed before a rejected load settles', async () => {
    let rejectRead: (error: Error) => void
    const pending = new Promise<Awaited<ReturnType<StewardXApi['workspaces']['read']>>>((_resolve, reject) => {
      rejectRead = reject
    })
    vi.stubGlobal('stewardx', stubApi({ read: () => pending }))

    const sidebar = new SidebarView(() => {})
    sidebar.dispose()
    rejectRead!(new Error('boom'))
    await sidebar.ready

    expect(sidebar.el.querySelector('.sidebar-banner')).toBeNull()
  })

  describe('keyboard navigation (⌃⌘[ / ⌃⌘])', () => {
    function fixtureWithGroup(): Workspace[] {
      return [
        workspace({ id: 'a', name: 'alpha', group: 'Work' }),
        workspace({ id: 'b', name: 'beta', group: 'Work' }),
        workspace({ id: 'c', name: 'gamma' }),
      ]
    }

    function dispatch(key: '[' | ']'): void {
      window.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey: true, metaKey: true, cancelable: true }))
    }

    it('⌃⌘] enters the list at the first selectable row when nothing is selected', async () => {
      vi.stubGlobal(
        'stewardx',
        stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixtureWithGroup() }) }),
      )
      const onSelect = vi.fn()
      const sidebar = new SidebarView(onSelect)
      await sidebar.ready

      dispatch(']')

      expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }))
      sidebar.dispose()
    })

    it('⌃⌘] steps to the next selectable row, skipping the group header', async () => {
      vi.stubGlobal(
        'stewardx',
        stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixtureWithGroup() }) }),
      )
      const onSelect = vi.fn()
      const sidebar = new SidebarView(onSelect)
      await sidebar.ready

      sidebar.el.querySelector('.sidebar-row--workspace')!.dispatchEvent(new Event('click', { bubbles: true }))
      expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'a' }))

      dispatch(']')

      expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'b' }))
      sidebar.dispose()
    })

    it('⌃⌘[ steps to the previous row and wraps at the start', async () => {
      vi.stubGlobal(
        'stewardx',
        stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixtureWithGroup() }) }),
      )
      const onSelect = vi.fn()
      const sidebar = new SidebarView(onSelect)
      await sidebar.ready

      sidebar.el.querySelector('.sidebar-row--workspace')!.dispatchEvent(new Event('click', { bubbles: true }))
      expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'a' }))

      dispatch('[')

      expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'c' }))
      sidebar.dispose()
    })

    it('a null neighbor() result (single row, already selected) changes nothing', async () => {
      vi.stubGlobal(
        'stewardx',
        stubApi({ read: () => Promise.resolve({ ok: true, workspaces: [workspace({ id: 'a' })] }) }),
      )
      const onSelect = vi.fn()
      const sidebar = new SidebarView(onSelect)
      await sidebar.ready

      sidebar.el.querySelector('.sidebar-row--workspace')!.dispatchEvent(new Event('click', { bubbles: true }))
      onSelect.mockClear()

      dispatch(']')

      expect(onSelect).not.toHaveBeenCalled()
      sidebar.dispose()
    })

    it('ignores a chord missing one of the two modifiers', async () => {
      vi.stubGlobal(
        'stewardx',
        stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixtureWithGroup() }) }),
      )
      const onSelect = vi.fn()
      const sidebar = new SidebarView(onSelect)
      await sidebar.ready

      window.dispatchEvent(new KeyboardEvent('keydown', { key: ']', ctrlKey: true, metaKey: false }))
      window.dispatchEvent(new KeyboardEvent('keydown', { key: ']', ctrlKey: false, metaKey: true }))

      expect(onSelect).not.toHaveBeenCalled()
      sidebar.dispose()
    })

    it('dispose() removes the listener', async () => {
      vi.stubGlobal(
        'stewardx',
        stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixtureWithGroup() }) }),
      )
      const onSelect = vi.fn()
      const sidebar = new SidebarView(onSelect)
      await sidebar.ready
      sidebar.dispose()

      dispatch(']')

      expect(onSelect).not.toHaveBeenCalled()
    })

    it('calls preventDefault() and scrolls the new row into view', async () => {
      vi.stubGlobal(
        'stewardx',
        stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixtureWithGroup() }) }),
      )
      const scrollSpy = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => {})
      const sidebar = new SidebarView(() => {})
      await sidebar.ready

      const event = new KeyboardEvent('keydown', { key: ']', ctrlKey: true, metaKey: true, cancelable: true })
      window.dispatchEvent(event)

      expect(event.defaultPrevented).toBe(true)
      expect(scrollSpy).toHaveBeenCalled()
      sidebar.dispose()
      scrollSpy.mockRestore()
    })

    // Final review Minor: the listener has no editable-target guard, so a future text input
    // (Phase 3's find widget) would have its ⌘-chords stolen.
    it('ignores the chord when it originates from an editable element', async () => {
      vi.stubGlobal(
        'stewardx',
        stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixtureWithGroup() }) }),
      )
      const onSelect = vi.fn()
      const sidebar = new SidebarView(onSelect)
      await sidebar.ready

      const input = document.createElement('input')
      document.body.append(input)
      input.dispatchEvent(new KeyboardEvent('keydown', { key: ']', ctrlKey: true, metaKey: true, bubbles: true }))

      expect(onSelect).not.toHaveBeenCalled()
      input.remove()
      sidebar.dispose()
    })
  })
})
