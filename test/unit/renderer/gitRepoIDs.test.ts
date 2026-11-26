import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GitRepoIDStore } from '../../../src/renderer/gitRepoIDs.ts'
import { SidebarView } from '../../../src/renderer/sidebar.ts'
import { WorkspaceColumnsView, type TerminalsColumn } from '../../../src/renderer/workspaceColumns.ts'
import type { StewardApi } from '../../../src/preload/preload.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function workspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: 'a',
    name: 'project',
    path: '/root',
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

interface Stubs {
  callCount: number
  ids: string[]
  configChanged?: Set<() => void>
}

function stubApi(stubs: Stubs): StewardApi {
  return {
    versions: { electron: '1', node: '1', chrome: '1' },
    home: '/Users/test',
    dialog: {
      chooseFolder: () => Promise.resolve(null),
      chooseTextFile: () => Promise.resolve(null),
    },
    workspaces: {
      read: () => Promise.resolve({ ok: true, workspaces: [] }),
      logos: () => Promise.resolve({}),
      gitRepos: () => {
        stubs.callCount += 1
        return Promise.resolve(stubs.ids)
      },
      branches: () => Promise.resolve({}),
      onBranchesChanged: () => () => {},
      pullRequests: () => Promise.resolve({}),
      onPullRequestsChanged: () => () => {},
      ciPolls: () => Promise.resolve({}),
      onCIPollsChanged: () => () => {},
      viewerLogins: () => Promise.resolve({}),
      onViewerLoginsChanged: () => () => {},
      recheckPullRequest: () => Promise.resolve(),
      activated: () => {},
      add: () => {},
      onAutoPullChanged: () => () => {},
      mutate: () => Promise.resolve({ outcome: 'refused' }),
      remove: () => Promise.resolve({ outcome: 'refused' } as const),
      onEvicted: () => () => {},
      onSelect: () => () => {},
      onChanged: (cb: () => void) => {
        const listeners = (stubs.configChanged ??= new Set())
        listeners.add(cb)
        return () => listeners.delete(cb)
      },
    },
    worktrees: {
      create: () => Promise.resolve(null),
      quickCreate: () => Promise.resolve(null),
      rename: () => Promise.resolve(null),
      usedNames: () => Promise.resolve([]),
      existing: () => Promise.resolve({ type: 'unavailable', message: '' }),
      archive: () => Promise.resolve(null),
      commitArchive: () => Promise.resolve(null),
      delete: () => Promise.resolve(null),
      advanceDirtyArchive: () => {},
      dismissError: () => {},
      onStateChanged: () => () => {},
    },
    uiState: {
      collapsedGroups: () => Promise.resolve([]),
      setCollapsedGroups: () => Promise.resolve(),
      foldedWorktrees: () => Promise.resolve([]),
      setFoldedWorktrees: () => Promise.resolve(),
      splitRatio: () => Promise.resolve(0.5),
      sidebarWidth: () => Promise.resolve(260),
      setSidebarWidth: () => Promise.resolve(),
      markdownPreviewRatio: () => Promise.resolve(0.5),
      setMarkdownPreviewRatio: () => Promise.resolve(),
      setSplitRatio: () => Promise.resolve(),
      startCommands: () => Promise.resolve({ issue: '/implement', pullRequest: '/code-review', handover: '/handover-pickup' }),
      setStartCommands: () => Promise.resolve(),
      tasksFolder: () => Promise.resolve(''),
      setTasksFolder: () => Promise.resolve(null),
      defaultClaudeCommand: () => Promise.resolve('claude'),
      setDefaultClaudeCommand: () => Promise.resolve(),
      wordWrap: () => Promise.resolve(false),
      setWordWrap: () => Promise.resolve(),
      fileTreeVisible: () => Promise.resolve(true),
      setFileTreeVisible: () => Promise.resolve(),
      sidebarVisible: () => Promise.resolve(true),
      setSidebarVisible: () => Promise.resolve(),
      columnRatios: () => Promise.resolve(null),
      setColumnRatios: () => {},
      openFiles: () => Promise.resolve(null),
      setOpenFiles: () => {},
    },
    menu: { on: () => () => {} },
    terminals: {
      domRenderer: false,
      open: () => Promise.resolve(),
      attach: () => Promise.resolve({ buffered: '', alive: false }),
      detach: () => {},
      write: () => {},
      writeBinary: () => {},
      typed: () => {},
      resize: () => {},
      restart: () => Promise.resolve(true),
      setForeground: () => {},
      stop: () => {},
      onData: () => () => {},
      onExit: () => () => {},
      state: () => Promise.resolve({ running: [], attention: [], working: [], done: [], messages: {} }),
      onState: () => () => {},
    },
    files: {
      list: () => Promise.resolve({ kind: 'unavailable' }),
      enumerate: () => Promise.resolve([]),
      read: () => Promise.resolve({ kind: 'denied' }),
      pathKind: () => Promise.resolve('missing'),
      bytes: () => Promise.resolve(null),
      write: () => Promise.resolve({ outcome: 'denied' }),
      create: () => Promise.resolve({ kind: 'failed', message: 'not implemented' }),
      rename: () => Promise.resolve({ kind: 'failed', message: 'not implemented' }),
      move: () => Promise.resolve({ kind: 'failed', message: 'not implemented' }),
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
          branch: { type: 'unknown' },
          aheadCount: 0,
          behindCount: 0,
          staged: [],
          unstaged: [],
          statusUnreadable: false,
        }),
      stage: () => Promise.resolve({ ok: true }),
      unstage: () => Promise.resolve({ ok: true }),
      discard: () => Promise.resolve({ ok: true }),
      diff: () => Promise.resolve({ kind: 'empty' as const }),
      log: () => Promise.resolve({ commits: [], hasMore: false, upstream: null, base: null }),
      commitFiles: () => Promise.resolve(null),
      commitDiff: () => Promise.resolve({ kind: 'empty' as const }),
      fetch: () => Promise.resolve({ ok: true as const }),
      pull: () => Promise.resolve({ ok: true as const }),
      push: () => Promise.resolve({ ok: true as const }),
    },
    browser: { routePullRequestLinks: () => {} },
    external: {
      openInVSCode: () => {},
      openInITerm: () => {},
      openOnGitHub: () => {}, openPullRequest: () => {}, openURL: () => {}, openPreviewLink: () => {},
    },
    remoteLists: { issues: () => Promise.resolve({ status: 'ok' as const, items: [] }), issuesBrowseURL: () => Promise.resolve(null), pullRequests: () => Promise.resolve({ status: 'ok' as const, items: [] }), pullRequestsBrowseURL: () => Promise.resolve(null), searchPullRequests: () => Promise.resolve({ status: 'ok' as const, items: [] }), onRefresh: () => () => {} },
    tasks: { list: () => Promise.resolve([]), add: () => Promise.resolve(null), update: () => Promise.resolve(null), delete: () => Promise.resolve(false) },
    linear: { keyStatus: () => Promise.resolve('notConfigured' as const), saveKey: () => Promise.resolve(false), lookUp: () => Promise.resolve(null) },
    myPullRequests: { read: () => new Promise<never>(() => undefined), repoWorkspaces: () => Promise.resolve({}) },
    lifecycle: { onDirtyDocuments: () => () => {}, onSaveDocuments: () => () => {}, ready: () => {}, updateInstalled: () => Promise.resolve(false), onUpdateInstalled: () => () => {}, restart: () => {} },
    activity: {
      log: () => Promise.resolve(null),
      onRefresh: () => () => {},
    },
  }
}

class FakeEditor {
  readonly el = document.createElement('div')
  show(): void {}
  dispose(): void {
    this.el.remove()
  }
}

class FakeBuffer {
  private listeners = new Set<() => void>()
  constructor(private text: string) {}
  getValue(): string {
    return this.text
  }
  setValue(text: string): void {
    this.text = text
    for (const listener of [...this.listeners]) listener()
  }
  onDidChangeContent(listener: () => void): { dispose(): void } {
    this.listeners.add(listener)
    return { dispose: () => this.listeners.delete(listener) }
  }
  dispose(): void {
    this.listeners.clear()
  }
}

function fakeTerminals(): TerminalsColumn {
  const el = document.createElement('div')
  return { el, show: () => {}, dispose: () => el.remove() }
}

class FakeResizeObserver {
  observe(): void {}
  disconnect(): void {}
}

function fakeViewer(): {
  createEditor: () => FakeEditor
  createDiffEditor: () => FakeEditor
  createBuffer: (path: string, text: string) => FakeBuffer
} {
  return {
    createEditor: () => new FakeEditor(),
    createDiffEditor: () => new FakeEditor(),
    createBuffer: (_path, text) => new FakeBuffer(text),
  }
}

/** Every store a test builds, disposed in `afterEach` regardless of whether the test disposed it itself. */
let stores: GitRepoIDStore[] = []

function newStore(): GitRepoIDStore {
  const store = new GitRepoIDStore()
  stores.push(store)
  return store
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  Element.prototype.getBoundingClientRect = () => ({ top: 0, left: 0, width: 1600, height: 900 }) as DOMRect
})

afterEach(() => {
  for (const store of stores) store.dispose()
  stores = []
  vi.unstubAllGlobals()
})

describe('GitRepoIDStore', () => {
  it('loads the ids once at construction and exposes them via `ids`', async () => {
    const stubs: Stubs = { callCount: 0, ids: ['a'] }
    vi.stubGlobal('steward', stubApi(stubs))
    const store = newStore()
    await store.ready

    expect([...store.ids]).toEqual(['a'])
    expect(stubs.callCount).toBe(1)
  })

  it('notifies a subscriber of a later change, not the answer already loaded at subscribe time', async () => {
    const stubs: Stubs = { callCount: 0, ids: ['a'] }
    vi.stubGlobal('steward', stubApi(stubs))
    const store = newStore()
    await store.ready

    const seen: string[][] = []
    store.subscribe((ids) => seen.push([...ids]))
    expect(seen).toEqual([])

    stubs.ids = ['a', 'b']
    window.dispatchEvent(new Event('focus'))
    await tick()

    expect(seen).toEqual([['a', 'b']])
  })

  it('refreshes on a window focus event', async () => {
    const stubs: Stubs = { callCount: 0, ids: [] }
    vi.stubGlobal('steward', stubApi(stubs))
    const store = newStore()
    await store.ready
    expect(stubs.callCount).toBe(1)

    window.dispatchEvent(new Event('focus'))
    await tick()

    expect(stubs.callCount).toBe(2)
  })

  it('refreshes on config:changed, not just on window focus', async () => {
    const stubs: Stubs = { callCount: 0, ids: [] }
    vi.stubGlobal('steward', stubApi(stubs))
    const store = newStore()
    await store.ready
    expect(stubs.callCount).toBe(1)

    stubs.ids = ['a']
    for (const listener of [...(stubs.configChanged ?? [])]) listener()
    await tick()

    expect(stubs.callCount).toBe(2)
    expect([...store.ids]).toEqual(['a'])
  })

  it('stops refreshing on config:changed once disposed', async () => {
    const stubs: Stubs = { callCount: 0, ids: [] }
    vi.stubGlobal('steward', stubApi(stubs))
    const store = newStore()
    await store.ready
    store.dispose()

    for (const listener of [...(stubs.configChanged ?? [])]) listener()
    await tick()

    expect(stubs.callCount).toBe(1)
  })

  it('keeps the previous answer, rather than clearing it, when a refresh fails', async () => {
    const stubs: Stubs = { callCount: 0, ids: ['a'] }
    vi.stubGlobal('steward', stubApi(stubs))
    const store = newStore()
    await store.ready
    expect([...store.ids]).toEqual(['a'])

    vi.stubGlobal('steward', {
      ...stubApi(stubs),
      workspaces: {
        read: () => Promise.resolve({ ok: true, workspaces: [] }),
        logos: () => Promise.resolve({}),
        gitRepos: () => {
          stubs.callCount += 1
          return Promise.reject(new Error('boom'))
        },
        branches: () => Promise.resolve({}),
        onBranchesChanged: () => () => {},
        pullRequests: () => Promise.resolve({}),
        onPullRequestsChanged: () => () => {},
        ciPolls: () => Promise.resolve({}),
        onCIPollsChanged: () => () => {},
        viewerLogins: () => Promise.resolve({}),
        onViewerLoginsChanged: () => () => {},
        recheckPullRequest: () => Promise.resolve(),
        activated: () => {},
        add: () => {},
        onAutoPullChanged: () => () => {},
        mutate: () => Promise.resolve({ outcome: 'refused' }),
        remove: () => Promise.resolve({ outcome: 'refused' } as const),
        onEvicted: () => () => {},
        onSelect: () => () => {},
        onChanged: () => () => {},
      },
    } satisfies StewardApi)
    window.dispatchEvent(new Event('focus'))
    await tick()

    expect(stubs.callCount).toBe(2)
    expect([...store.ids]).toEqual(['a'])
  })

  // The `disposed` guard inside `refresh`'s `then`, which nothing pinned: the listener half of it
  // is carried by `dispose()`'s own `listeners.clear()`, so `ids` is the observable that tells the
  // guard apart from its absence — a disposed store must not adopt an answer that lands later.
  it('adopts nothing and notifies nobody when disposed while a refresh is in flight', async () => {
    const stubs: Stubs = { callCount: 0, ids: ['a'] }
    vi.stubGlobal('steward', stubApi(stubs))
    const store = newStore()
    await store.ready
    expect([...store.ids]).toEqual(['a'])

    let resolveIDs!: (ids: string[]) => void
    vi.stubGlobal('steward', {
      ...stubApi(stubs),
      workspaces: {
        read: () => Promise.resolve({ ok: true, workspaces: [] }),
        logos: () => Promise.resolve({}),
        gitRepos: () =>
          new Promise<string[]>((resolve) => {
            resolveIDs = resolve
          }),
        branches: () => Promise.resolve({}),
        onBranchesChanged: () => () => {},
        pullRequests: () => Promise.resolve({}),
        onPullRequestsChanged: () => () => {},
        ciPolls: () => Promise.resolve({}),
        onCIPollsChanged: () => () => {},
        viewerLogins: () => Promise.resolve({}),
        onViewerLoginsChanged: () => () => {},
        recheckPullRequest: () => Promise.resolve(),
        activated: () => {},
        add: () => {},
        onAutoPullChanged: () => () => {},
        mutate: () => Promise.resolve({ outcome: 'refused' }),
        remove: () => Promise.resolve({ outcome: 'refused' } as const),
        onEvicted: () => () => {},
        onSelect: () => () => {},
        onChanged: () => () => {},
      },
    } satisfies StewardApi)

    const seen: string[][] = []
    store.subscribe((ids) => seen.push([...ids]))
    window.dispatchEvent(new Event('focus'))
    store.dispose()
    resolveIDs(['a', 'b'])
    await tick()

    expect(seen).toEqual([])
    expect([...store.ids]).toEqual(['a'])
  })

  it('stops refreshing once disposed, and a later focus event does not throw', async () => {
    const stubs: Stubs = { callCount: 0, ids: [] }
    vi.stubGlobal('steward', stubApi(stubs))
    const store = newStore()
    await store.ready
    store.dispose()

    window.dispatchEvent(new Event('focus'))
    await tick()

    expect(stubs.callCount).toBe(1)
  })
})

describe('sharing one store between the sidebar and the changed-files pane', () => {
  it('reads workspaces:gitRepos exactly once for both consumers, and both agree on the answer', async () => {
    const stubs: Stubs = { callCount: 0, ids: ['a'] }
    vi.stubGlobal('steward', stubApi(stubs))
    const store = newStore()

    const sidebar = new SidebarView(() => {}, store)
    const columns = new WorkspaceColumnsView({ terminals: fakeTerminals(), viewer: fakeViewer(), gitRepos: store })
    document.body.append(columns.el)

    await store.ready
    await sidebar.gitRepoIDsReady
    columns.show(workspace({ id: 'a', path: '/a' }))
    await tick()

    // One bridge call total — not one each for the sidebar and the pane.
    expect(stubs.callCount).toBe(1)
    // Both consumers agree 'a' is a repo: the pane mounted its changes split...
    expect(columns.el.querySelector('.changed-files')).not.toBeNull()

    sidebar.dispose()
    columns.dispose()
  })

  it('refreshes both consumers from one read on a window focus event', async () => {
    const stubs: Stubs = { callCount: 0, ids: [] }
    vi.stubGlobal('steward', stubApi(stubs))
    const store = newStore()

    const sidebar = new SidebarView(() => {}, store)
    const columns = new WorkspaceColumnsView({ terminals: fakeTerminals(), viewer: fakeViewer(), gitRepos: store })
    document.body.append(columns.el)
    columns.show(workspace({ id: 'a', path: '/a' }))
    await tick()
    // Not a repo yet, per the empty first answer.
    expect(columns.el.querySelector('.changed-files')).toBeNull()

    stubs.ids = ['a']
    window.dispatchEvent(new Event('focus'))
    await tick()

    expect(stubs.callCount).toBe(2)
    expect(columns.el.querySelector('.changed-files')).not.toBeNull()

    sidebar.dispose()
    columns.dispose()
  })
})
