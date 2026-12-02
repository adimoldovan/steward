import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GitRepoIDStore } from '../../../src/renderer/gitRepoIDs.ts'
import { SidebarView } from '../../../src/renderer/sidebar.ts'
import { WorkspaceColumnsView, type TerminalsColumn } from '../../../src/renderer/workspaceColumns.ts'
import type { StewardApi } from '../../../src/preload/preload.ts'
import { stubStewardApi } from '../helpers/stewardApi.ts'
import { queryByRole } from '../helpers/query.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'
import { workspace as makeWorkspace } from '../helpers/workspace.ts'

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function workspace(overrides: Partial<Workspace> = {}): Workspace {
  return makeWorkspace({ id: 'a', name: 'project', path: '/root', ...overrides })
}

interface Stubs {
  callCount: number
  ids: string[]
  configChanged?: Set<() => void>
}

function stubApi(stubs: Stubs, workspaces: Partial<StewardApi['workspaces']> = {}): StewardApi {
  return stubStewardApi({
    workspaces: {
      gitRepos: () => {
        stubs.callCount += 1
        return Promise.resolve(stubs.ids)
      },
      onChanged: (cb: () => void) => {
        const listeners = (stubs.configChanged ??= new Set())
        listeners.add(cb)
        return () => listeners.delete(cb)
      },
      ...workspaces,
    },
  })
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
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ top: 0, left: 0, width: 1600, height: 900 } as DOMRect)
})

afterEach(() => {
  for (const store of stores) store.dispose()
  stores = []
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  document.body.replaceChildren()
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

  it('keeps the previous answer, rather than clearing it, when a refresh fails', async () => {
    const stubs: Stubs = { callCount: 0, ids: ['a'] }
    vi.stubGlobal('steward', stubApi(stubs))
    const store = newStore()
    await store.ready
    expect([...store.ids]).toEqual(['a'])

    vi.stubGlobal(
      'steward',
      stubApi(stubs, {
        gitRepos: () => {
          stubs.callCount += 1
          return Promise.reject(new Error('boom'))
        },
      }),
    )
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
    vi.stubGlobal(
      'steward',
      stubApi(stubs, {
        gitRepos: () =>
          new Promise<string[]>((resolve) => {
            resolveIDs = resolve
          }),
      }),
    )

    const seen: string[][] = []
    store.subscribe((ids) => seen.push([...ids]))
    window.dispatchEvent(new Event('focus'))
    store.dispose()
    resolveIDs(['a', 'b'])
    await tick()

    expect(seen).toEqual([])
    expect([...store.ids]).toEqual(['a'])
  })

  it.each<[string, (stubs: Stubs) => void]>([
    ['a window focus event', () => window.dispatchEvent(new Event('focus'))],
    ['config:changed', (stubs) => { for (const listener of [...(stubs.configChanged ?? [])]) listener() }],
  ])('stops refreshing on %s once disposed', async (_name, trigger) => {
    const stubs: Stubs = { callCount: 0, ids: [] }
    vi.stubGlobal('steward', stubApi(stubs))
    const store = newStore()
    await store.ready
    store.dispose()

    trigger(stubs)
    await tick()

    expect(stubs.callCount).toBe(1)
  })
})

describe('sharing one store between the sidebar and the changed-files pane', () => {
  const listed = { read: () => Promise.resolve({ ok: true as const, workspaces: [workspace({ id: 'a', path: '/a' })] }) }
  const gitBadge = (sidebar: SidebarView): HTMLElement | null => queryByRole(sidebar.el, 'img', { name: 'Git repository' })

  it('reads workspaces:gitRepos exactly once for both consumers, and both agree on the answer', async () => {
    const stubs: Stubs = { callCount: 0, ids: ['a'] }
    vi.stubGlobal('steward', stubApi(stubs, listed))
    const store = newStore()

    const sidebar = new SidebarView(() => {}, store)
    const columns = new WorkspaceColumnsView({ terminals: fakeTerminals(), viewer: fakeViewer(), gitRepos: store })
    document.body.append(columns.el)

    await store.ready
    await sidebar.gitRepoIDsReady
    await sidebar.ready
    columns.show(workspace({ id: 'a', path: '/a' }))
    await tick()

    // One bridge call total — not one each for the sidebar and the pane.
    expect(stubs.callCount).toBe(1)
    // Both consumers agree 'a' is a repo: the pane mounted its changes split, and the sidebar row
    // has its git badge.
    expect(queryByRole(columns.el, 'region', { name: 'Changed files' })).not.toBeNull()
    expect(gitBadge(sidebar)).not.toBeNull()

    sidebar.dispose()
    columns.dispose()
  })

  it('refreshes both consumers from one read on a window focus event', async () => {
    const stubs: Stubs = { callCount: 0, ids: [] }
    vi.stubGlobal('steward', stubApi(stubs, listed))
    const store = newStore()

    const sidebar = new SidebarView(() => {}, store)
    const columns = new WorkspaceColumnsView({ terminals: fakeTerminals(), viewer: fakeViewer(), gitRepos: store })
    document.body.append(columns.el)
    await sidebar.ready
    columns.show(workspace({ id: 'a', path: '/a' }))
    await tick()
    // Not a repo yet, per the empty first answer.
    expect(queryByRole(columns.el, 'region', { name: 'Changed files' })).toBeNull()
    expect(gitBadge(sidebar)).toBeNull()

    stubs.ids = ['a']
    window.dispatchEvent(new Event('focus'))
    await tick()

    expect(stubs.callCount).toBe(2)
    expect(queryByRole(columns.el, 'region', { name: 'Changed files' })).not.toBeNull()
    expect(gitBadge(sidebar)).not.toBeNull()

    sidebar.dispose()
    columns.dispose()
  })
})
