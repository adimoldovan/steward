import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { ArchivedWorktreesView } from '../../src/renderer/archivedList.ts'
import { isOverlayOpen } from '../../src/renderer/overlay.ts'
import type { StewardXApi } from '../../src/preload/preload.ts'
import type { Mutation } from '../../src/shared/workspaceMutate.ts'
import type { Workspace } from '../../src/shared/workspace.ts'

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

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
    workStatus: null,
    autoPullOnActivate: null,
    commands: null,
    ...overrides,
  }
}

interface Harness {
  workspaces: Workspace[]
  /** What the next `read` answers. A failure case swaps this rather than the whole bridge. */
  read: () => Promise<Awaited<ReturnType<StewardXApi['workspaces']['read']>>>
  mutations: Mutation[]
  confirmRemove: Mock<(id: string) => Promise<boolean>>
  changed: Set<() => void>
}

let harness: Harness

function stubApi(workspaces: Workspace[]): StewardXApi {
  harness = {
    workspaces,
    read: () => Promise.resolve({ ok: true as const, workspaces: harness.workspaces }),
    mutations: [],
    confirmRemove: vi.fn(() => Promise.resolve(false)),
    changed: new Set(),
  }
  return {
    versions: { electron: '1', node: '1', chrome: '1' },
    home: '/Users/test',
    dialog: {
      chooseFolder: () => Promise.resolve(null),
      chooseTextFile: () => Promise.resolve(null),
    },
    workspaces: {
      read: () => harness.read(),
      gitRepos: () => Promise.resolve([]),
      branches: () => Promise.resolve({}),
      onBranchesChanged: () => () => {},
      mutate: (mutation: Mutation) => {
        harness.mutations.push(mutation)
        return Promise.resolve({ outcome: 'written' as const })
      },
      confirmRemove: (id: string) => harness.confirmRemove(id),
      onSelect: () => () => {},
      onChanged: (cb: () => void) => {
        harness.changed.add(cb)
        return () => harness.changed.delete(cb)
      },
    },
    worktrees: {
      create: () => Promise.resolve(null),
      quickCreate: () => Promise.resolve(null),
      rename: () => Promise.resolve(null),
      usedNames: () => Promise.resolve([]),
      existing: () => Promise.resolve({ type: 'unavailable', message: '' }),
      dismissError: () => {},
      onStateChanged: () => () => {},
    },
    uiState: {
      collapsedGroups: () => Promise.resolve([]),
      setCollapsedGroups: () => Promise.resolve(),
      splitRatio: () => Promise.resolve(0.5),
      setSplitRatio: () => Promise.resolve(),
      wordWrap: () => Promise.resolve(false),
      setWordWrap: () => Promise.resolve(),
      fileTreeVisible: () => Promise.resolve(true),
      columnRatios: () => Promise.resolve(null),
      setColumnRatios: () => {},
      openFiles: () => Promise.resolve(null),
      setOpenFiles: () => {},
    },
    menu: { on: () => () => {} },
    terminals: {
      open: () => Promise.resolve(),
      attach: () => Promise.resolve({ buffered: '', alive: false }),
      detach: () => {},
      write: () => {},
      writeBinary: () => {},
      resize: () => {},
      restart: () => Promise.resolve(true),
      setForeground: () => {},
      onData: () => () => {},
      onExit: () => () => {},
      onState: () => () => {},
    },
    files: {
      list: () => Promise.resolve({ kind: 'ok', entries: [] }),
      enumerate: () => Promise.resolve([]),
      read: () => Promise.resolve({ kind: 'denied' }),
      pathKind: () => Promise.resolve('missing'),
      bytes: () => Promise.resolve(null),
      write: () => Promise.resolve({ outcome: 'denied' }),
      create: () => Promise.resolve({ kind: 'failed', message: 'not implemented' }),
      rename: () => Promise.resolve({ kind: 'failed', message: 'not implemented' }),
      trash: () => Promise.resolve('not implemented'),
      watch: () => {},
      unwatch: () => {},
      reveal: () => {},
      onChanged: () => () => {},
    },
    git: {
      status: () =>
        Promise.resolve({
          repositoryRoot: null,
          branch: { type: 'unknown' as const },
          aheadCount: 0,
          behindCount: 0,
          staged: [],
          unstaged: [],
          statusUnreadable: false,
        }),
      stage: () => Promise.resolve({ ok: true as const }),
      unstage: () => Promise.resolve({ ok: true as const }),
      discard: () => Promise.resolve({ ok: true as const }),
      diff: () => Promise.resolve({ kind: 'empty' as const }),
      fetch: () => Promise.resolve({ ok: true as const }),
      pull: () => Promise.resolve({ ok: true as const }),
      push: () => Promise.resolve({ ok: true as const }),
    },
    external: {
      openInVSCode: () => {},
      openInITerm: () => {},
      openOnGitHub: () => {},
    },
    activity: {
      entries: () => Promise.resolve([]),
      onRefresh: () => () => {},
    },
  }
}

async function openList(workspaces: Workspace[]): Promise<ArchivedWorktreesView> {
  vi.stubGlobal('stewardx', stubApi(workspaces))
  const view = new ArchivedWorktreesView(() => {})
  document.body.append(view.el)
  await view.ready
  return view
}

function rowNames(view: ArchivedWorktreesView): string[] {
  return [...view.el.querySelectorAll('.archived-row__name')].map((el) => el.textContent ?? '')
}

function buttonIn(view: ArchivedWorktreesView, index: number, label: string): HTMLElement {
  const row = view.el.querySelectorAll('.archived-row')[index]!
  const button = [...row.querySelectorAll('button')].find((candidate) => candidate.textContent === label)
  expect(button, `expected a "${label}" button on row ${index}`).toBeDefined()
  return button!
}

function fireConfigChanged(): void {
  for (const listener of [...harness.changed]) listener()
}

afterEach(() => {
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

describe('ArchivedWorktreesView', () => {
  const fixture = [
    workspace({ id: 'a', name: 'steward' }),
    workspace({ id: 'live', name: 'live-worktree', parentID: 'a' }),
    workspace({ id: 'old', name: 'archived-first', parentID: 'a', archivedAt: 100 }),
    workspace({ id: 'new', name: 'archived-last', parentID: 'a', archivedAt: 900 }),
  ]

  it('lists only the archived worktrees, most recently archived first', async () => {
    const view = await openList(fixture)

    expect(rowNames(view)).toEqual(['archived-last', 'archived-first'])
    expect(view.el.textContent).not.toContain('live-worktree')
    // Each row names its parent workspace.
    expect(view.el.querySelector('.archived-row__parent')?.textContent).toBe('steward')
    view.dispose()
  })

  it('renders the empty state when nothing is archived', async () => {
    const view = await openList([workspace({ id: 'a' }), workspace({ id: 'live', parentID: 'a' })])

    expect(view.el.querySelectorAll('.archived-row')).toHaveLength(0)
    expect(view.el.querySelector('.archived-empty__title')?.textContent).toBe('No Archived Worktrees')
    expect(view.el.querySelector('.archived-empty__detail')?.textContent).toBe(
      'Archive a worktree from the sidebar to keep it here.',
    )
    view.dispose()
  })

  it('unarchives without confirming, and drops the row on the next config:changed', async () => {
    const view = await openList(fixture)

    buttonIn(view, 0, 'Unarchive').dispatchEvent(new Event('click', { bubbles: true }))

    expect(harness.mutations).toEqual([{ op: 'unarchive', id: 'new' }])
    expect(harness.confirmRemove).not.toHaveBeenCalled()
    expect(rowNames(view)).toEqual(['archived-last', 'archived-first'])

    // The write's broadcast is what refreshes the list, exactly as it refreshes the sidebar.
    harness.workspaces = harness.workspaces.map((w) => (w.id === 'new' ? { ...w, archivedAt: null } : w))
    fireConfigChanged()
    await tick()

    expect(rowNames(view)).toEqual(['archived-first'])
    view.dispose()
  })

  it('confirms before removing, and sends nothing when the confirmation is cancelled', async () => {
    const view = await openList(fixture)

    buttonIn(view, 0, 'Remove from StewardX…').dispatchEvent(new Event('click', { bubbles: true }))
    await tick()

    expect(harness.confirmRemove).toHaveBeenCalledWith('new')
    expect(harness.mutations).toEqual([])

    harness.confirmRemove.mockResolvedValue(true)
    buttonIn(view, 0, 'Remove from StewardX…').dispatchEvent(new Event('click', { bubbles: true }))
    await tick()

    expect(harness.mutations).toEqual([{ op: 'remove', ids: ['new'] }])
    view.dispose()
  })

  it('shows a worktree whose parent is gone, with no parent name', async () => {
    const view = await openList([workspace({ id: 'orphan', name: 'orphan', parentID: 'gone', archivedAt: 5 })])

    expect(rowNames(view)).toEqual(['orphan'])
    expect(view.el.querySelector('.archived-row__parent')).toBeNull()
    view.dispose()
  })

  it('closes on Done and on Escape, telling its owner each time', async () => {
    vi.stubGlobal('stewardx', stubApi([]))
    const onClose = vi.fn()
    const done = new ArchivedWorktreesView(onClose)
    document.body.append(done.el)
    await done.ready

    done.el.querySelector('.archived-modal__done')!.dispatchEvent(new Event('click', { bubbles: true }))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(document.body.querySelector('.archived-modal')).toBeNull()

    const escaped = new ArchivedWorktreesView(onClose)
    document.body.append(escaped.el)
    await escaped.ready

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    expect(onClose).toHaveBeenCalledTimes(2)
    expect(document.body.querySelector('.archived-modal')).toBeNull()
  })

  // MUTATION: dropping the `registerOverlay()` call leaves this red — without it, a workspace
  // command's shortcut fires underneath this modal (the same bug .file-tree-menu had, before it
  // registered too).
  it('registers with the overlay owner while open, so a shortcut is suppressed underneath it', async () => {
    vi.stubGlobal('stewardx', stubApi([]))
    const view = new ArchivedWorktreesView(() => {})
    document.body.append(view.el)
    await view.ready

    expect(isOverlayOpen()).toBe(true)

    view.dispose()
    expect(isOverlayOpen()).toBe(false)
  })

  it('stops listening for config:changed once closed', async () => {
    const view = await openList(fixture)
    view.dispose()

    expect(harness.changed.size).toBe(0)
  })
})

// The modal sits over the sidebar's banner, so it has to answer for its own reads.
describe('ArchivedWorktreesView and a failed read', () => {
  const fixture = [
    workspace({ id: 'a', name: 'steward' }),
    workspace({ id: 'old', name: 'archived-first', parentID: 'a', archivedAt: 100 }),
    workspace({ id: 'new', name: 'archived-last', parentID: 'a', archivedAt: 900 }),
  ]

  it('keeps the rows it is showing, rather than emptying to the empty state', async () => {
    const view = await openList(fixture)
    expect(rowNames(view)).toEqual(['archived-last', 'archived-first'])

    harness.read = () => Promise.resolve({ ok: false as const, error: 'Could not read workspaces.json: boom' })
    await view.load()

    expect(rowNames(view)).toEqual(['archived-last', 'archived-first'])
    expect(view.el.querySelector('.archived-empty')).toBeNull()
    expect(view.el.querySelector('.archived-failure')).toBeNull()
    view.dispose()
  })

  it('says so in the body when the first read fails, instead of showing a blank panel', async () => {
    vi.stubGlobal('stewardx', stubApi(fixture))
    harness.read = () => Promise.resolve({ ok: false as const, error: 'Could not read workspaces.json: boom' })
    const view = new ArchivedWorktreesView(() => {})
    document.body.append(view.el)
    await view.ready

    expect(view.el.querySelector('.archived-failure')?.textContent).toContain(
      'Could not read workspaces.json: boom',
    )
    expect(view.el.querySelector('.archived-empty')).toBeNull()
    expect(view.el.querySelectorAll('.archived-row')).toHaveLength(0)
    view.dispose()
  })

  it('replaces the failure line with the rows once a read works', async () => {
    vi.stubGlobal('stewardx', stubApi(fixture))
    harness.read = () => Promise.resolve({ ok: false as const, error: 'boom' })
    const view = new ArchivedWorktreesView(() => {})
    document.body.append(view.el)
    await view.ready
    expect(view.el.querySelector('.archived-failure')).not.toBeNull()

    harness.read = () => Promise.resolve({ ok: true as const, workspaces: harness.workspaces })
    await view.load()

    expect(view.el.querySelector('.archived-failure')).toBeNull()
    expect(rowNames(view)).toEqual(['archived-last', 'archived-first'])
    view.dispose()
  })
})

// The same hazard `SidebarView` was given a counter for in this task: the modal listens to the same
// broadcast, so two events in a row start two reads and the first can resolve last.
describe('ArchivedWorktreesView overlapping loads', () => {
  type Read = Awaited<ReturnType<StewardXApi['workspaces']['read']>>

  it('renders the newer snapshot when the older read resolves last', async () => {
    vi.stubGlobal('stewardx', stubApi([]))
    const resolvers: Array<(value: Read) => void> = []
    harness.read = () => new Promise<Read>((resolve) => resolvers.push(resolve))
    const view = new ArchivedWorktreesView(() => {})
    document.body.append(view.el)
    const second = view.load()

    resolvers[1]!({ ok: true, workspaces: [workspace({ id: 'new', name: 'newer', archivedAt: 5 })] })
    await second
    resolvers[0]!({ ok: true, workspaces: [workspace({ id: 'old', name: 'older', archivedAt: 5 })] })
    await view.ready

    expect(rowNames(view)).toEqual(['newer'])
    view.dispose()
  })
})
