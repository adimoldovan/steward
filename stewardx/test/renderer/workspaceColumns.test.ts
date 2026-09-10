import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_TREE_RATIO,
  DEFAULT_VIEWER_RATIO,
  WorkspaceColumnsView,
  type TerminalsColumn,
} from '../../src/renderer/workspaceColumns.ts'
import type { ColumnRatios } from '../../src/main/configStore.ts'
import type { DirectoryEntry, ListResult, WatchSignal } from '../../src/main/fileSystem.ts'
import type { MenuChannel } from '../../src/main/menu.ts'
import type { StewardXApi } from '../../src/preload/preload.ts'
import type { TabsSnapshot } from '../../src/shared/fileTabs.ts'
import type { Workspace } from '../../src/shared/workspace.ts'

const WIDTH = 1600

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function workspace(id: string, path: string): Workspace {
  return {
    id,
    name: id,
    path,
    parentID: null,
    group: null,
    archivedAt: null,
    plainWorktree: false,
    claudeCommand: null,
    remoteCommand: null,
  }
}

/** happy-dom lays nothing out, so every splitter would clamp to an even split without this. */
class FakeResizeObserver {
  observe(): void {}
  disconnect(): void {}
}

interface Stubs {
  readonly watchCalls: string[]
  readonly unwatchCalls: string[]
  readonly ratios: Map<string, ColumnRatios>
  readonly openFiles: Map<string, TabsSnapshot>
  readonly ratioWrites: Array<[string, ColumnRatios]>
  readonly tabWrites: Array<[string, TabsSnapshot]>
  readonly menuHandlers: Map<MenuChannel, Set<(checked: boolean) => void>>
  fileTreeVisible: boolean
  /** Stands in for a corrupt or missing file: the main side answers `null`, meaning restore nothing. */
  openFilesAnswer: (workspaceID: string) => TabsSnapshot | null
}

const tree: Record<string, DirectoryEntry[]> = {
  '/a': [
    { path: '/a/one.txt', name: 'one.txt', isDirectory: false },
    { path: '/a/two.txt', name: 'two.txt', isDirectory: false },
  ],
  '/b': [{ path: '/b/three.txt', name: 'three.txt', isDirectory: false }],
}

function makeStubs(): Stubs {
  const stubs: Stubs = {
    watchCalls: [],
    unwatchCalls: [],
    ratios: new Map(),
    openFiles: new Map(),
    ratioWrites: [],
    tabWrites: [],
    menuHandlers: new Map(),
    fileTreeVisible: true,
    openFilesAnswer: (id) => stubs.openFiles.get(id) ?? null,
  }
  return stubs
}

function stubApi(stubs: Stubs): StewardXApi {
  const changed = new Set<(workspaceID: string, signal: WatchSignal) => void>()
  return {
    versions: { electron: '1', node: '1', chrome: '1' },
    workspaces: { read: () => Promise.resolve({ ok: true, workspaces: [] }), gitRepos: () => Promise.resolve([]) },
    uiState: {
      collapsedGroups: () => Promise.resolve([]),
      setCollapsedGroups: () => Promise.resolve(),
      splitRatio: () => Promise.resolve(0.5),
      setSplitRatio: () => Promise.resolve(),
      wordWrap: () => Promise.resolve(false),
      setWordWrap: () => Promise.resolve(),
      fileTreeVisible: () => Promise.resolve(stubs.fileTreeVisible),
      columnRatios: (id) => Promise.resolve(stubs.ratios.get(id) ?? null),
      setColumnRatios: (id, ratios) => {
        stubs.ratioWrites.push([id, ratios])
        stubs.ratios.set(id, ratios)
      },
      openFiles: (id) => Promise.resolve(stubs.openFilesAnswer(id)),
      setOpenFiles: (id, snapshot) => {
        stubs.tabWrites.push([id, snapshot])
        stubs.openFiles.set(id, snapshot)
      },
    },
    menu: {
      on: (channel, cb) => {
        const handlers = stubs.menuHandlers.get(channel) ?? new Set()
        stubs.menuHandlers.set(channel, handlers)
        handlers.add(cb)
        return () => handlers.delete(cb)
      },
    },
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
      list: (_id, dirPath) =>
        Promise.resolve(tree[dirPath] === undefined ? { kind: 'unavailable' } : { kind: 'ok', entries: tree[dirPath] }),
      read: (_id, path) => Promise.resolve({ kind: 'text', text: `body of ${path}`, byteCount: 4 }),
      pathKind: () => Promise.resolve('file'),
      bytes: () => Promise.resolve(null),
      write: () => Promise.resolve({ outcome: 'denied' }),
      watch: (id) => stubs.watchCalls.push(id),
      unwatch: (id) => stubs.unwatchCalls.push(id),
      reveal: () => {},
      onChanged: (cb) => {
        changed.add(cb)
        return () => changed.delete(cb)
      },
    },
  } satisfies StewardXApi
}

class FakeEditor {
  readonly el = document.createElement('div')
  show(): void {}
  dispose(): void {
    this.el.remove()
  }
}

function fakeTerminals(shown: Array<string | null>): TerminalsColumn {
  const el = document.createElement('div')
  el.className = 'workspace-panes'
  return {
    el,
    show: (w) => shown.push(w?.id ?? null),
    dispose: () => el.remove(),
  }
}

/** A buffer a test can type into, which is the only way to make a document dirty. */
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

function mount(
  stubs: Stubs,
  shown: Array<string | null> = [],
  buffers = new Map<string, FakeBuffer>(),
): WorkspaceColumnsView {
  const view = new WorkspaceColumnsView({
    terminals: fakeTerminals(shown),
    viewer: {
      createEditor: () => new FakeEditor(),
      createBuffer: (path, text) => {
        const buffer = new FakeBuffer(text)
        buffers.set(path, buffer)
        return buffer
      },
    },
  })
  document.body.append(view.el)
  return view
}

function fireMenu(stubs: Stubs, channel: MenuChannel, checked: boolean): void {
  for (const handler of [...(stubs.menuHandlers.get(channel) ?? [])]) handler(checked)
}

function splitters(view: WorkspaceColumnsView): HTMLElement[] {
  return [...view.el.querySelectorAll('.splitter')].filter((el): el is HTMLElement => el instanceof HTMLElement)
}

function fractionsOf(el: HTMLElement): number[] {
  return el.style.gridTemplateColumns
    .split(' ')
    .filter((track) => track.endsWith('fr'))
    .map((track) => Number(track.replace('fr', '')))
}

/** The click target inside a row: the handler sits on the icon-and-name half, not on the row. */
function rowFor(view: WorkspaceColumnsView, path: string): HTMLElement {
  const row = view.el.querySelector(`.file-row[data-path="${path}"] .file-row__main`)
  if (!(row instanceof HTMLElement)) throw new Error(`no row for ${path}`)
  return row
}

function click(el: HTMLElement, detail: number): void {
  el.dispatchEvent(new MouseEvent('click', { bubbles: true, detail }))
}

function tabPaths(view: WorkspaceColumnsView): string[] {
  return [...view.el.querySelectorAll('.tab')].map((tab) => tab.getAttribute('data-path') ?? '')
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  Element.prototype.getBoundingClientRect = () => ({ top: 0, left: 0, width: WIDTH, height: 900 }) as DOMRect
  document.body.replaceChildren()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('the three columns', () => {
  it('nests the tree outside a viewer-over-terminals split rather than making one splitter of three', async () => {
    const stubs = makeStubs()
    vi.stubGlobal('stewardx', stubApi(stubs))
    const view = mount(stubs)
    await tick()

    const [outer, inner] = splitters(view)
    expect(outer!.parentElement).toBe(view.el)
    expect(outer!.children[0]?.className).toContain('file-tree')
    expect(outer!.children[2]).toBe(inner)
    expect(inner!.children[0]?.className).toContain('file-viewer')
    expect(inner!.children[2]?.className).toContain('workspace-panes')
    // Column dividers, not the row divider Phase 2's terminals use.
    expect(outer!.className).toContain('splitter--columns')
    expect(inner!.className).toContain('splitter--columns')

    view.dispose()
  })

  it('starts at the plan weights, 1 : 2 : 2', async () => {
    const stubs = makeStubs()
    vi.stubGlobal('stewardx', stubApi(stubs))
    const view = mount(stubs)
    await tick()

    const [outer, inner] = splitters(view)
    expect(fractionsOf(outer!)).toEqual([DEFAULT_TREE_RATIO, 1 - DEFAULT_TREE_RATIO])
    expect(fractionsOf(inner!)).toEqual([DEFAULT_VIEWER_RATIO, 1 - DEFAULT_VIEWER_RATIO])

    view.dispose()
  })

  it('keeps the terminals column above its 360px minimum however far the divider is dragged', async () => {
    const stubs = makeStubs()
    vi.stubGlobal('stewardx', stubApi(stubs))
    const view = mount(stubs)
    view.show(workspace('a', '/a'))
    await tick()

    const inner = splitters(view)[1]!
    const divider = inner.querySelector('.splitter__divider') as HTMLElement
    divider.setPointerCapture = vi.fn()
    divider.releasePointerCapture = vi.fn()
    divider.dispatchEvent(new PointerEvent('pointerdown', { clientX: 800, pointerId: 1, bubbles: true }))
    divider.dispatchEvent(new PointerEvent('pointermove', { clientX: 1590, pointerId: 1, bubbles: true }))
    divider.dispatchEvent(new PointerEvent('pointerup', { clientX: 1590, pointerId: 1, bubbles: true }))

    const [viewerShare, terminalShare] = fractionsOf(inner)
    expect(terminalShare! * (WIDTH - 6)).toBeCloseTo(360, 6)
    expect(viewerShare! * (WIDTH - 6)).toBeCloseTo(WIDTH - 6 - 360, 6)

    view.dispose()
  })
})

describe('what the columns remember', () => {
  it('saves the dragged ratio against the workspace it was dragged in', async () => {
    const stubs = makeStubs()
    vi.stubGlobal('stewardx', stubApi(stubs))
    const view = mount(stubs)
    view.show(workspace('a', '/a'))
    await tick()

    const outer = splitters(view)[0]!
    const divider = outer.querySelector('.splitter__divider') as HTMLElement
    divider.setPointerCapture = vi.fn()
    divider.releasePointerCapture = vi.fn()
    divider.dispatchEvent(new PointerEvent('pointerdown', { clientX: 320, pointerId: 1, bubbles: true }))
    divider.dispatchEvent(new PointerEvent('pointermove', { clientX: 400, pointerId: 1, bubbles: true }))
    divider.dispatchEvent(new PointerEvent('pointerup', { clientX: 400, pointerId: 1, bubbles: true }))

    expect(stubs.ratioWrites).toHaveLength(1)
    const [id, ratios] = stubs.ratioWrites[0]!
    expect(id).toBe('a')
    // A ratio, not a pixel count, so the window can be resized under it.
    expect(ratios.tree).toBeCloseTo(397 / (WIDTH - 6), 10)
    expect(ratios.viewer).toBe(DEFAULT_VIEWER_RATIO)

    view.dispose()
  })

  it('brings each workspace back to its own ratios across a switch, and to the defaults for one with none', async () => {
    const stubs = makeStubs()
    stubs.ratios.set('a', { tree: 0.3, viewer: 0.4 })
    vi.stubGlobal('stewardx', stubApi(stubs))
    const view = mount(stubs)

    view.show(workspace('a', '/a'))
    await tick()
    expect(fractionsOf(splitters(view)[0]!)[0]).toBe(0.3)
    expect(fractionsOf(splitters(view)[1]!)[0]).toBe(0.4)

    view.show(workspace('b', '/b'))
    await tick()
    expect(fractionsOf(splitters(view)[0]!)[0]).toBe(DEFAULT_TREE_RATIO)
    expect(fractionsOf(splitters(view)[1]!)[0]).toBe(DEFAULT_VIEWER_RATIO)

    view.show(workspace('a', '/a'))
    await tick()
    expect(fractionsOf(splitters(view)[0]!)[0]).toBe(0.3)
    expect(fractionsOf(splitters(view)[1]!)[0]).toBe(0.4)

    view.dispose()
  })

  it('brings the ratios back on a fresh launch', async () => {
    const stubs = makeStubs()
    stubs.ratios.set('a', { tree: 0.3, viewer: 0.4 })
    vi.stubGlobal('stewardx', stubApi(stubs))

    const relaunched = mount(stubs)
    relaunched.show(workspace('a', '/a'))
    await tick()

    expect(fractionsOf(splitters(relaunched)[0]!)[0]).toBe(0.3)
    expect(fractionsOf(splitters(relaunched)[1]!)[0]).toBe(0.4)

    relaunched.dispose()
  })

  it('brings the open tabs back across a switch and on a fresh launch, in order and with the preview flag', async () => {
    const stubs = makeStubs()
    vi.stubGlobal('stewardx', stubApi(stubs))
    const view = mount(stubs)
    view.show(workspace('a', '/a'))
    await tick()

    click(rowFor(view, '/a/one.txt'), 1)
    click(rowFor(view, '/a/one.txt'), 2)
    click(rowFor(view, '/a/two.txt'), 1)
    await tick()
    expect(tabPaths(view)).toEqual(['/a/one.txt', '/a/two.txt'])

    view.show(workspace('b', '/b'))
    await tick()
    expect(tabPaths(view)).toEqual([])

    view.show(workspace('a', '/a'))
    await tick()
    expect(tabPaths(view)).toEqual(['/a/one.txt', '/a/two.txt'])
    expect(view.el.querySelector('.tab--preview')?.getAttribute('data-path')).toBe('/a/two.txt')
    expect(view.el.querySelector('.tab--active')?.getAttribute('data-path')).toBe('/a/two.txt')
    view.dispose()

    const relaunched = mount(stubs)
    relaunched.show(workspace('a', '/a'))
    await tick()
    expect(tabPaths(relaunched)).toEqual(['/a/one.txt', '/a/two.txt'])
    expect(relaunched.el.querySelector('.tab--preview')?.getAttribute('data-path')).toBe('/a/two.txt')

    relaunched.dispose()
  })

  it('opens with no tabs and raises nothing when the stored tabs cannot be read', async () => {
    const stubs = makeStubs()
    stubs.openFiles.set('a', { openFiles: [{ url: '/a/one.txt', isPreview: false }], activeURL: '/a/one.txt' })
    // What the main side answers for a corrupt file, and for one whose every path has gone.
    stubs.openFilesAnswer = () => null
    vi.stubGlobal('stewardx', stubApi(stubs))
    const view = mount(stubs)

    view.show(workspace('a', '/a'))
    await tick()

    expect(tabPaths(view)).toEqual([])
    expect(view.el.querySelector('.viewer-alert')).toBeNull()
    // And the empty set it is showing must not be written back over what is stored.
    expect(stubs.tabWrites).toEqual([])

    view.dispose()
  })

  it('persists a file opened before the restore landed, which made the restore a no-op', async () => {
    const stubs = makeStubs()
    stubs.openFiles.set('a', { openFiles: [{ url: '/a/two.txt', isPreview: true }], activeURL: '/a/two.txt' })
    vi.stubGlobal('stewardx', stubApi(stubs))
    const view = mount(stubs)

    view.show(workspace('a', '/a'))
    // The tree's listing and the stored-tabs read are both in flight; this is the click that wins.
    view.viewer.open('/a/one.txt')
    await tick()

    // The reader's own file stands, and it is what is now stored — not the stale set on disk.
    expect(tabPaths(view)).toEqual(['/a/one.txt'])
    expect(stubs.tabWrites.map(([id, snapshot]) => [id, snapshot.openFiles.map((tab) => tab.url)])).toEqual([
      ['a', ['/a/one.txt']],
    ])

    view.dispose()
  })

  it('does not write the empty set a workspace shows while its own restore is still in flight', async () => {
    const stubs = makeStubs()
    stubs.openFiles.set('a', { openFiles: [{ url: '/a/one.txt', isPreview: true }], activeURL: '/a/one.txt' })
    vi.stubGlobal('stewardx', stubApi(stubs))
    const view = mount(stubs)

    view.show(workspace('a', '/a'))
    await tick()

    expect(tabPaths(view)).toEqual(['/a/one.txt'])
    expect(stubs.tabWrites).toEqual([])

    view.dispose()
  })
})

describe('the tree and the viewer', () => {
  it('opens a preview tab on one click and pins it on two', async () => {
    const stubs = makeStubs()
    vi.stubGlobal('stewardx', stubApi(stubs))
    const view = mount(stubs)
    view.show(workspace('a', '/a'))
    await tick()

    click(rowFor(view, '/a/one.txt'), 1)
    await tick()
    expect(tabPaths(view)).toEqual(['/a/one.txt'])
    expect(view.el.querySelector('.tab')?.className).toContain('tab--preview')

    // A second file takes the one preview slot rather than adding a tab.
    click(rowFor(view, '/a/two.txt'), 1)
    await tick()
    expect(tabPaths(view)).toEqual(['/a/two.txt'])

    // The browser sends click twice for a double click, so the pin arrives as detail 2.
    click(rowFor(view, '/a/one.txt'), 1)
    click(rowFor(view, '/a/one.txt'), 2)
    await tick()
    expect(tabPaths(view)).toEqual(['/a/one.txt'])
    expect(view.el.querySelector('.tab')?.className).not.toContain('tab--preview')

    view.dispose()
  })
})

describe('the conflict alert', () => {
  // Column-modal, not window-modal: the backdrop covers this column so the terminals beside it stay
  // readable while a prompt waits. The tree sits outside that backdrop, so it is the one route that
  // has to be closed by hand — otherwise a click there would change the tab a prompt names.
  it('refuses to open a tree row into a column with a prompt up', async () => {
    const stubs = makeStubs()
    vi.stubGlobal('stewardx', stubApi(stubs))
    const buffers = new Map<string, FakeBuffer>()
    const view = mount(stubs, [], buffers)
    view.show(workspace('a', '/a'))
    await tick()

    click(rowFor(view, '/a/one.txt'), 1)
    await tick()
    // Dirty, so closing the tab raises "Save changes to one.txt?" instead of closing it.
    buffers.get('/a/one.txt')!.setValue('edited')
    view.viewer.el.querySelector('.tab__close')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await tick()
    expect(view.el.querySelector('.viewer-alert__title')?.textContent).toContain('one.txt')
    expect(tabPaths(view)).toEqual(['/a/one.txt'])

    click(rowFor(view, '/a/two.txt'), 1)
    click(rowFor(view, '/a/two.txt'), 2)
    await tick()
    expect(tabPaths(view)).toEqual(['/a/one.txt'])
    expect(view.el.querySelector('.viewer-alert__title')?.textContent).toContain('one.txt')

    view.dispose()
  })
})

describe('hiding the left column', () => {
  it('renders no tree at all and stops the watcher, and starts it again when the column comes back', async () => {
    const stubs = makeStubs()
    vi.stubGlobal('stewardx', stubApi(stubs))
    const view = mount(stubs)
    view.show(workspace('a', '/a'))
    await tick()
    expect(stubs.watchCalls).toEqual(['a'])

    fireMenu(stubs, 'menu:toggleFileTree', false)
    await tick()

    expect(view.el.querySelector('.file-tree')).toBeNull()
    expect(view.el.querySelector('.file-row')).toBeNull()
    expect(stubs.unwatchCalls).toEqual(['a'])
    // Two columns now, so the viewer-over-terminals split is mounted on its own.
    expect(splitters(view)).toHaveLength(1)
    expect(view.el.children[0]).toBe(splitters(view)[0])

    fireMenu(stubs, 'menu:toggleFileTree', true)
    await tick()

    expect(view.el.querySelector('.file-tree')).not.toBeNull()
    expect(rowFor(view, '/a/one.txt')).not.toBeNull()
    expect(stubs.watchCalls).toEqual(['a', 'a'])

    view.dispose()
  })

  it('never starts a watcher for a column the persisted setting says is hidden', async () => {
    const stubs = makeStubs()
    stubs.fileTreeVisible = false
    vi.stubGlobal('stewardx', stubApi(stubs))
    const view = mount(stubs)
    await tick()

    view.show(workspace('a', '/a'))
    await tick()

    expect(view.el.querySelector('.file-tree')).toBeNull()
    expect(stubs.watchCalls).toEqual([])

    view.dispose()
  })

  it('keeps the tabs and the ratios it had while the column was hidden', async () => {
    const stubs = makeStubs()
    stubs.ratios.set('a', { tree: 0.3, viewer: 0.4 })
    stubs.openFiles.set('a', { openFiles: [{ url: '/a/one.txt', isPreview: false }], activeURL: '/a/one.txt' })
    vi.stubGlobal('stewardx', stubApi(stubs))
    const view = mount(stubs)
    view.show(workspace('a', '/a'))
    await tick()

    fireMenu(stubs, 'menu:toggleFileTree', false)
    fireMenu(stubs, 'menu:toggleFileTree', true)
    await tick()

    expect(tabPaths(view)).toEqual(['/a/one.txt'])
    expect(fractionsOf(splitters(view)[0]!)[0]).toBe(0.3)
    expect(fractionsOf(splitters(view)[1]!)[0]).toBe(0.4)

    view.dispose()
  })
})
