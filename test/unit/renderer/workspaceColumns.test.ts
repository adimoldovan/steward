import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GitRepoIDStore } from '../../../src/renderer/gitRepoIDs.ts'
import { tracksTemplate } from '../../../src/renderer/splitter.ts'
import {
  DEFAULT_REMOTE_LISTS_RATIO,
  DEFAULT_TREE_RATIO,
  DEFAULT_VIEWER_RATIO,
  WorkspaceColumnsView,
  type TerminalsColumn,
} from '../../../src/renderer/workspaceColumns.ts'
import type { StewardApi } from '../../../src/preload/preload.ts'
import type { ColumnRatios } from '../../../src/shared/configStore.ts'
import type { TabsSnapshot } from '../../../src/shared/fileTabs.ts'
import type { DirectoryEntry } from '../../../src/shared/fileSystem.ts'
import type { MenuChannel } from '../../../src/shared/menu.ts'
import type { DiffSide } from '../../../src/shared/gitDiff.ts'
import type { GitFileStatus, WorkspaceGitStatus } from '../../../src/shared/gitStatus.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'
import type { BrowserGuest, GuestEvents } from '../../../src/renderer/browserController.ts'
import { fakeGuests } from '../helpers/fakeGuest.ts'
import { stubStewardApi } from '../helpers/stewardApi.ts'
import { getByRole, getByText, nameOf, queryAllByRole, queryByRole, roleOf } from '../helpers/query.ts'

const WIDTH = 1600
/** Every store `mount` builds, disposed in `afterEach` regardless of whether the test disposed its view. */
const gitRepoStores: GitRepoIDStore[] = []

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
  }
}

/**
 * Resolves at once unless the test asked to hold this read open, in which case it hands the test the
 * resolver. `hold` is false by default so every other case is unaffected.
 */
function held(hold: boolean, keep: (release: () => void) => void): Promise<void> {
  if (!hold) return Promise.resolve()
  return new Promise<void>((resolve) => keep(resolve))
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
  readonly treeVisibleWrites: boolean[]
  /** Set before mounting to hold a read open, so a test can act inside the IPC round trip. */
  holdRatios: boolean
  holdTreeVisible: boolean
  releaseRatios: (() => void) | null
  releaseTreeVisible: (() => void) | null
  /** Stands in for a corrupt or missing file: the main side answers `null`, meaning restore nothing. */
  openFilesAnswer: (workspaceID: string) => TabsSnapshot | null
  /** The ids `workspaces:gitRepos` answers — empty unless a test opts a workspace into the changed-files pane. */
  gitRepoIDs: string[]
  holdGitRepos: boolean
  releaseGitRepos: (() => void) | null
  /** What `git:status` answers — the changed-files pane's rows, and the diff loader's own lookup. */
  gitStatus: WorkspaceGitStatus
  /** Every `git:diff` the viewer made on the pane's behalf. */
  readonly diffCalls: Array<{ status: GitFileStatus; side: DiffSide }>
  /** Every Issues pane read, by workspace id. */
  readonly issuesCalls: string[]
  readonly pullRequestsCalls: string[]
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
    treeVisibleWrites: [],
    holdRatios: false,
    holdTreeVisible: false,
    releaseRatios: null,
    releaseTreeVisible: null,
    openFilesAnswer: (id) => stubs.openFiles.get(id) ?? null,
    gitRepoIDs: [],
    holdGitRepos: false,
    releaseGitRepos: null,
    gitStatus: {
      repositoryRoot: null,
      branch: { type: 'unknown' },
      aheadCount: 0,
      behindCount: 0,
      staged: [],
      unstaged: [],
      statusUnreadable: false,
    },
    diffCalls: [],
    issuesCalls: [],
    pullRequestsCalls: [],
  }
  return stubs
}

function stubApi(stubs: Stubs): StewardApi {
  return stubStewardApi({
    workspaces: {
      gitRepos: () =>
        held(stubs.holdGitRepos, (release) => {
          stubs.releaseGitRepos = release
        }).then(() => stubs.gitRepoIDs),
    },
    uiState: {
      // Both answers are read when the call is made, not when it resolves — as the main process
      // reads the file. Resolving late off live state would let an action taken inside the round
      // trip change the answer the round trip carries, and a guard against a stale read could then
      // be deleted with no test noticing.
      fileTreeVisible: () => {
        const answer = stubs.fileTreeVisible
        return held(stubs.holdTreeVisible, (release) => {
          stubs.releaseTreeVisible = release
        }).then(() => answer)
      },
      setFileTreeVisible: (visible) => {
        stubs.treeVisibleWrites.push(visible)
        return Promise.resolve()
      },
      columnRatios: (id) => {
        const answer = stubs.ratios.get(id) ?? null
        return held(stubs.holdRatios, (release) => {
          stubs.releaseRatios = release
        }).then(() => answer)
      },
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
    files: {
      list: (_id, dirPath) =>
        Promise.resolve(tree[dirPath] === undefined ? { kind: 'unavailable' } : { kind: 'ok', entries: tree[dirPath] }),
      read: (_id, path) => Promise.resolve({ kind: 'text', text: `body of ${path}`, byteCount: 4 }),
      pathKind: () => Promise.resolve('file'),
      watch: (id) => stubs.watchCalls.push(id),
      unwatch: (id) => stubs.unwatchCalls.push(id),
    },
    git: {
      status: () => Promise.resolve(stubs.gitStatus),
      diff: (_id, status, side) => {
        stubs.diffCalls.push({ status, side })
        return Promise.resolve({
          kind: 'diff' as const,
          original: { title: 'HEAD', text: 'old' },
          modified: { title: 'worktree', text: 'new' },
        })
      },
    },
    remoteLists: {
      issues: (id) => {
        stubs.issuesCalls.push(id)
        return Promise.resolve({ status: 'ok' as const, items: [] })
      },
      pullRequests: (id) => {
        stubs.pullRequestsCalls.push(id)
        return Promise.resolve({ status: 'ok' as const, items: [] })
      },
    },
    activity: { log: () => Promise.resolve(null) },
  })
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
  created: string[] = [],
  createGuest?: (events: GuestEvents) => BrowserGuest,
): WorkspaceColumnsView {
  const gitRepos = new GitRepoIDStore()
  gitRepoStores.push(gitRepos)
  const view = new WorkspaceColumnsView({
    terminals: fakeTerminals(shown),
    viewer: {
      createEditor: () => new FakeEditor(),
      createDiffEditor: () => new FakeEditor(),
      createBuffer: (path, text) => {
        const buffer = new FakeBuffer(text)
        buffers.set(path, buffer)
        created.push(path)
        return buffer
      },
      createGuest,
    },
    gitRepos,
  })
  document.body.append(view.el)
  return view
}

function fireMenu(stubs: Stubs, channel: MenuChannel, checked: boolean): void {
  for (const handler of [...(stubs.menuHandlers.get(channel) ?? [])]) handler(checked)
}

function dragDivider(splitter: HTMLElement, from: number, to: number): void {
  const divider = dividerOf(splitter)
  divider.setPointerCapture = vi.fn()
  divider.releasePointerCapture = vi.fn()
  divider.dispatchEvent(new PointerEvent('pointerdown', { clientX: from, pointerId: 1, bubbles: true }))
  divider.dispatchEvent(new PointerEvent('pointermove', { clientX: to, pointerId: 1, bubbles: true }))
  divider.dispatchEvent(new PointerEvent('pointerup', { clientX: to, pointerId: 1, bubbles: true }))
}

/** The splitter's own divider, not one of a splitter nested inside it. */
function dividerOf(splitter: Element): HTMLElement {
  const divider = [...splitter.children].find((el) => roleOf(el) === 'separator')
  if (!(divider instanceof HTMLElement)) throw new Error('no divider')
  return divider
}

function splitters(view: WorkspaceColumnsView): HTMLElement[] {
  return [...view.el.querySelectorAll('.splitter')].filter((el): el is HTMLElement => el instanceof HTMLElement)
}

/**
 * The tree and the viewer both sit on the *end* side of their splitter (terminals | viewer | tree),
 * so the share each one remembers is the second track, not the first.
 */
function endShare(el: HTMLElement): number {
  const fractions = fractionsOf(el)
  if (fractions.length !== 2) throw new Error('not a two-track splitter')
  return fractions[1]!
}

function fractionsOf(el: HTMLElement): number[] {
  return el.style.gridTemplateColumns
    .split(' ')
    .filter((track) => track.endsWith('fr'))
    .map((track) => Number(track.replace('fr', '')))
}

/** The row's name: the click handler sits on the icon-and-name half, not on the row. */
function rowFor(view: WorkspaceColumnsView, path: string): HTMLElement {
  const row = queryAllByRole(view.el, 'treeitem').find((el) => el.dataset.path === path)
  if (row === undefined) throw new Error(`no row for ${path}`)
  return getByText(row, path.slice(path.lastIndexOf('/') + 1))
}

function changedFileRow(view: WorkspaceColumnsView, name: string): HTMLElement {
  return getByText(getByRole(view.el, 'region', { name: 'Changed files' }), name)
}

function click(el: HTMLElement, detail: number): void {
  el.dispatchEvent(new MouseEvent('click', { bubbles: true, detail }))
}

/** The file tabs, without the viewer's special tabs. */
function fileTabs(view: WorkspaceColumnsView): HTMLElement[] {
  return queryAllByRole(view.el, 'tab').filter((tab) => tab.hasAttribute('data-path'))
}

function activeTab(view: WorkspaceColumnsView): HTMLElement | undefined {
  return fileTabs(view).find((tab) => tab.getAttribute('aria-selected') === 'true')
}

function tabPaths(view: WorkspaceColumnsView): string[] {
  return fileTabs(view).map((tab) => tab.getAttribute('data-path') ?? '')
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  Element.prototype.getBoundingClientRect = () => ({ top: 0, left: 0, width: WIDTH, height: 900 }) as DOMRect
  document.body.replaceChildren()
})

afterEach(() => {
  for (const store of gitRepoStores) store.dispose()
  gitRepoStores.length = 0
  vi.unstubAllGlobals()
})

describe('the three columns', () => {
  it('nests the tree outside a terminals-over-viewer split rather than making one splitter of three', async () => {
    const stubs = makeStubs()
    vi.stubGlobal('steward', stubApi(stubs))
    const view = mount(stubs)
    await tick()

    const [outer, inner, remoteListsSplit] = splitters(view)
    expect(outer!.parentElement).toBe(view.el)
    expect(outer!.children[0]).toBe(inner)
    // The tree hangs in a host of its own, so rebuilding it never re-parents the viewer's webviews.
    expect(outer!.children[2]?.className).toContain('workspace-columns__tree-host')
    expect(outer!.children[2]?.children[0]?.className).toContain('file-tree')
    expect(inner!.children[0]?.className).toContain('workspace-panes')
    // The middle column's own vertical stack: the file viewer above the Activity pane.
    const viewerColumn = inner!.children[2] as HTMLElement
    expect(viewerColumn.className).toContain('workspace-columns__viewer-column')
    expect(viewerColumn.children[0]).toBe(remoteListsSplit)
    expect(remoteListsSplit!.children[0]?.className).toContain('file-viewer')
    expect(viewerColumn.children[1]?.className).toContain('activity-pane')
    // Column dividers, not the row divider the terminals use.
    expect(outer!.className).toContain('splitter--columns')
    expect(inner!.className).toContain('splitter--columns')

    view.dispose()
  })

  it('keeps the terminals column above its 360px minimum however far the divider is dragged', async () => {
    const stubs = makeStubs()
    vi.stubGlobal('steward', stubApi(stubs))
    const view = mount(stubs)
    view.show(workspace('a', '/a'))
    await tick()

    // Terminals are the first column now, so the divider is dragged *left* to squeeze them.
    const inner = splitters(view)[1]!
    const divider = dividerOf(inner)
    divider.setPointerCapture = vi.fn()
    divider.releasePointerCapture = vi.fn()
    divider.dispatchEvent(new PointerEvent('pointerdown', { clientX: 800, pointerId: 1, bubbles: true }))
    divider.dispatchEvent(new PointerEvent('pointermove', { clientX: 10, pointerId: 1, bubbles: true }))
    divider.dispatchEvent(new PointerEvent('pointerup', { clientX: 10, pointerId: 1, bubbles: true }))

    const [terminalShare, viewerShare] = fractionsOf(inner)
    expect(terminalShare! * (WIDTH - 6)).toBeCloseTo(360, 6)
    expect(viewerShare! * (WIDTH - 6)).toBeCloseTo(WIDTH - 6 - 360, 6)

    view.dispose()
  })
})

describe('what the columns remember', () => {
  it('saves the dragged ratio against the workspace it was dragged in', async () => {
    const stubs = makeStubs()
    vi.stubGlobal('steward', stubApi(stubs))
    const view = mount(stubs)
    view.show(workspace('a', '/a'))
    await tick()

    // The tree is the last column now: its divider sits 397px from the *right* edge.
    const outer = splitters(view)[0]!
    const divider = dividerOf(outer)
    divider.setPointerCapture = vi.fn()
    divider.releasePointerCapture = vi.fn()
    divider.dispatchEvent(new PointerEvent('pointerdown', { clientX: 1120, pointerId: 1, bubbles: true }))
    divider.dispatchEvent(new PointerEvent('pointermove', { clientX: 1200, pointerId: 1, bubbles: true }))
    divider.dispatchEvent(new PointerEvent('pointerup', { clientX: 1200, pointerId: 1, bubbles: true }))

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
    vi.stubGlobal('steward', stubApi(stubs))
    const view = mount(stubs)

    view.show(workspace('a', '/a'))
    await tick()
    expect(endShare(splitters(view)[0]!)).toBeCloseTo(0.3, 10)
    expect(endShare(splitters(view)[1]!)).toBeCloseTo(0.4, 10)

    view.show(workspace('b', '/b'))
    await tick()
    expect(endShare(splitters(view)[0]!)).toBeCloseTo(DEFAULT_TREE_RATIO, 10)
    expect(endShare(splitters(view)[1]!)).toBeCloseTo(DEFAULT_VIEWER_RATIO, 10)

    view.show(workspace('a', '/a'))
    await tick()
    expect(endShare(splitters(view)[0]!)).toBeCloseTo(0.3, 10)
    expect(endShare(splitters(view)[1]!)).toBeCloseTo(0.4, 10)

    view.dispose()
  })

  it('brings the open tabs back across a switch and on a fresh launch, in order and with the preview flag', async () => {
    const stubs = makeStubs()
    vi.stubGlobal('steward', stubApi(stubs))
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
    expect(fileTabs(view).find((tab) => tab.classList.contains('tab--preview'))?.getAttribute('data-path')).toBe('/a/two.txt')
    expect(activeTab(view)?.getAttribute('data-path')).toBe('/a/two.txt')
    view.dispose()

    const relaunched = mount(stubs)
    relaunched.show(workspace('a', '/a'))
    await tick()
    expect(tabPaths(relaunched)).toEqual(['/a/one.txt', '/a/two.txt'])
    expect(fileTabs(relaunched).find((tab) => tab.classList.contains('tab--preview'))?.getAttribute('data-path')).toBe('/a/two.txt')

    relaunched.dispose()
  })

  // The reviewer's case: a branch switch deletes the active file, and the restored column must not
  // come back with tabs and no active one — that shows an empty pane, and Cmd-W then closes the
  // window rather than a tab.
  it('never restores tabs with no active tab, even when the stored active names none', async () => {
    const stubs = makeStubs()
    stubs.openFiles.set('a', {
      openFiles: [
        { url: '/a/one.txt', isPreview: false },
        { url: '/a/two.txt', isPreview: false },
      ],
      activeURL: null,
    })
    vi.stubGlobal('steward', stubApi(stubs))
    const view = mount(stubs)

    view.show(workspace('a', '/a'))
    await tick()

    expect(tabPaths(view)).toEqual(['/a/one.txt', '/a/two.txt'])
    expect(activeTab(view)?.getAttribute('data-path')).toBe('/a/two.txt')
    expect(queryByRole(view.el, 'heading', { name: 'No File Selected' })).toBeNull()

    view.dispose()
  })

  it('opens with no tabs and raises nothing when the stored tabs cannot be read', async () => {
    const stubs = makeStubs()
    stubs.openFiles.set('a', { openFiles: [{ url: '/a/one.txt', isPreview: false }], activeURL: '/a/one.txt' })
    // What the main side answers for a corrupt file, and for one whose every path has gone.
    stubs.openFilesAnswer = () => null
    vi.stubGlobal('steward', stubApi(stubs))
    const view = mount(stubs)

    view.show(workspace('a', '/a'))
    await tick()

    expect(tabPaths(view)).toEqual([])
    expect(queryByRole(view.el, 'alertdialog')).toBeNull()
    // And the empty set it is showing must not be written back over what is stored.
    expect(stubs.tabWrites).toEqual([])

    view.dispose()
  })

  it('persists a file opened before the restore landed, which made the restore a no-op', async () => {
    const stubs = makeStubs()
    stubs.openFiles.set('a', { openFiles: [{ url: '/a/two.txt', isPreview: true }], activeURL: '/a/two.txt' })
    vi.stubGlobal('steward', stubApi(stubs))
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
    vi.stubGlobal('steward', stubApi(stubs))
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
    vi.stubGlobal('steward', stubApi(stubs))
    const view = mount(stubs)
    view.show(workspace('a', '/a'))
    await tick()

    click(rowFor(view, '/a/one.txt'), 1)
    await tick()
    expect(tabPaths(view)).toEqual(['/a/one.txt'])
    expect(fileTabs(view)[0]?.className).toContain('tab--preview')

    // A second file takes the one preview slot rather than adding a tab.
    click(rowFor(view, '/a/two.txt'), 1)
    await tick()
    expect(tabPaths(view)).toEqual(['/a/two.txt'])

    // The browser sends click twice for a double click, so the pin arrives as detail 2.
    click(rowFor(view, '/a/one.txt'), 1)
    click(rowFor(view, '/a/one.txt'), 2)
    await tick()
    expect(tabPaths(view)).toEqual(['/a/one.txt'])
    expect(fileTabs(view)[0]?.className).not.toContain('tab--preview')

    view.dispose()
  })
})

describe('a read that lands after the reader has already acted', () => {
  // The same class of bug the tab restore guards against: the answer predates the action, so
  // letting it win puts the screen and the file out of step until the next workspace switch.
  it('keeps a drag made inside the round trip, rather than the ratios the read was fetching', async () => {
    const stubs = makeStubs()
    stubs.ratios.set('a', { tree: 0.3, viewer: 0.4 })
    stubs.holdRatios = true
    vi.stubGlobal('steward', stubApi(stubs))
    const view = mount(stubs)
    view.show(workspace('a', '/a'))
    await tick()

    dragDivider(splitters(view)[0]!, 1120, 1200)
    const dragged = endShare(splitters(view)[0]!)
    expect(stubs.ratioWrites).toHaveLength(1)

    stubs.releaseRatios!()
    await tick()

    expect(endShare(splitters(view)[0]!)).toBeCloseTo(dragged, 10)
    expect(endShare(splitters(view)[0]!)).not.toBeCloseTo(0.3, 10)
    // And the next switch reads back what the drag wrote, not the value the stale read carried.
    expect(stubs.ratios.get('a')?.tree).toBe(dragged)

    view.dispose()
  })

  it('keeps a View menu toggle made inside the round trip, rather than the persisted answer', async () => {
    const stubs = makeStubs()
    stubs.fileTreeVisible = false
    stubs.holdTreeVisible = true
    vi.stubGlobal('steward', stubApi(stubs))
    const view = mount(stubs)
    view.show(workspace('a', '/a'))
    await tick()

    fireMenu(stubs, 'menu:toggleFileTree', true)
    await tick()
    expect(queryByRole(view.el, 'tree')).not.toBeNull()

    stubs.releaseTreeVisible!()
    await tick()

    expect(queryByRole(view.el, 'tree')).not.toBeNull()

    view.dispose()
  })
})

describe('unsaved edits across a workspace switch', () => {
  // Rebuilding one store per switch would drop every unsaved edit on an everyday action, with
  // only the tab's dirty dot as a warning — and it disappears with the tab.
  it('keeps a dirty buffer, its edits and its dot when the reader switches away and back', async () => {
    const stubs = makeStubs()
    vi.stubGlobal('steward', stubApi(stubs))
    const buffers = new Map<string, FakeBuffer>()
    const created: string[] = []
    const view = mount(stubs, [], buffers, created)
    view.show(workspace('a', '/a'))
    await tick()

    click(rowFor(view, '/a/one.txt'), 1)
    click(rowFor(view, '/a/one.txt'), 2)
    await tick()
    buffers.get('/a/one.txt')!.setValue('unsaved work')
    expect(queryByRole(view.el, 'img', { name: 'Unsaved changes' })).not.toBeNull()

    view.show(workspace('b', '/b'))
    await tick()
    view.show(workspace('a', '/a'))
    await tick()

    expect(tabPaths(view)).toEqual(['/a/one.txt'])
    expect(buffers.get('/a/one.txt')!.getValue()).toBe('unsaved work')
    // The dot is the whole point: a buffer kept alive that the column reports as clean would let
    // the next close throw the edits away with no prompt.
    expect(queryByRole(view.el, 'img', { name: 'Unsaved changes' })).not.toBeNull()
    // And the buffer was never rebuilt: a second one for the same path would have loaded the disk
    // text, so counting creations is what separates "kept" from "reloaded and lucky".
    expect(created).toEqual(['/a/one.txt'])

    view.dispose()
  })
})

describe('the conflict alert', () => {
  // Column-modal, not window-modal: the backdrop covers this column so the terminals beside it stay
  // readable while a prompt waits. The tree sits outside that backdrop, so it is the one route that
  // has to be closed by hand — otherwise a click there would change the tab a prompt names.
  it('refuses to open a tree row into a column with a prompt up', async () => {
    const stubs = makeStubs()
    vi.stubGlobal('steward', stubApi(stubs))
    const buffers = new Map<string, FakeBuffer>()
    const view = mount(stubs, [], buffers)
    view.show(workspace('a', '/a'))
    await tick()

    click(rowFor(view, '/a/one.txt'), 1)
    await tick()
    // Dirty, so closing the tab raises "Save changes to one.txt?" instead of closing it.
    buffers.get('/a/one.txt')!.setValue('edited')
    getByRole(view.viewer.el, 'button', { name: 'Close one.txt' }).dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await tick()
    expect(nameOf(getByRole(view.el, 'alertdialog'))).toContain('one.txt')
    expect(tabPaths(view)).toEqual(['/a/one.txt'])

    click(rowFor(view, '/a/two.txt'), 1)
    click(rowFor(view, '/a/two.txt'), 2)
    await tick()
    expect(tabPaths(view)).toEqual(['/a/one.txt'])
    expect(nameOf(getByRole(view.el, 'alertdialog'))).toContain('one.txt')

    view.dispose()
  })
})

describe('hiding the left column', () => {
  it('renders no tree at all, and brings the rows back when the column returns', async () => {
    const stubs = makeStubs()
    vi.stubGlobal('steward', stubApi(stubs))
    const view = mount(stubs)
    view.show(workspace('a', '/a'))
    await tick()

    fireMenu(stubs, 'menu:toggleFileTree', false)
    await tick()

    expect(queryByRole(view.el, 'tree')).toBeNull()
    expect(queryAllByRole(view.el, 'treeitem')).toHaveLength(0)
    // Two columns now — but by collapsing the outer split, not by pulling the viewer out of it:
    // that move is what used to leave every browser in the window blank.
    const [outer, inner] = splitters(view)
    expect(view.el.children[0]).toBe(outer)
    expect(outer!.className).toContain('splitter--collapsed')
    expect(outer!.children[0]).toBe(inner)
    expect(view.el.querySelector('.workspace-columns__tree-host')?.children).toHaveLength(0)

    fireMenu(stubs, 'menu:toggleFileTree', true)
    await tick()

    expect(queryByRole(view.el, 'tree')).not.toBeNull()
    expect(rowFor(view, '/a/one.txt')).not.toBeNull()

    view.dispose()
  })

  // The tree was the watch's first consumer, not its only one: the document store reloads an
  // externally edited file on the same signal and the viewer re-stats the open tab on it, and both
  // are still on screen with the tree hidden. Stopping the watch with the tree would have turned
  // off external reload and the deleted-file notice, silently.
  it('keeps watching the workspace while the tree is hidden', async () => {
    const stubs = makeStubs()
    vi.stubGlobal('steward', stubApi(stubs))
    const view = mount(stubs)
    view.show(workspace('a', '/a'))
    await tick()
    expect(stubs.watchCalls).toEqual(['a'])

    fireMenu(stubs, 'menu:toggleFileTree', false)
    fireMenu(stubs, 'menu:toggleFileTree', true)
    await tick()

    expect(stubs.unwatchCalls).toEqual([])
    expect(stubs.watchCalls).toEqual(['a'])

    view.dispose()
  })

  it('watches a workspace shown while the column is hidden, and stops on switch and on teardown', async () => {
    const stubs = makeStubs()
    stubs.fileTreeVisible = false
    vi.stubGlobal('steward', stubApi(stubs))
    const view = mount(stubs)
    await tick()

    view.show(workspace('a', '/a'))
    await tick()
    expect(queryByRole(view.el, 'tree')).toBeNull()
    expect(stubs.watchCalls).toEqual(['a'])

    view.show(workspace('b', '/b'))
    await tick()
    expect(stubs.watchCalls).toEqual(['a', 'b'])
    expect(stubs.unwatchCalls).toEqual(['a'])

    view.dispose()
    expect(stubs.unwatchCalls).toEqual(['a', 'b'])
  })

  it('keeps the tabs and the ratios it had while the column was hidden', async () => {
    const stubs = makeStubs()
    stubs.ratios.set('a', { tree: 0.3, viewer: 0.4 })
    stubs.openFiles.set('a', { openFiles: [{ url: '/a/one.txt', isPreview: false }], activeURL: '/a/one.txt' })
    vi.stubGlobal('steward', stubApi(stubs))
    const view = mount(stubs)
    view.show(workspace('a', '/a'))
    await tick()

    fireMenu(stubs, 'menu:toggleFileTree', false)
    fireMenu(stubs, 'menu:toggleFileTree', true)
    await tick()

    expect(tabPaths(view)).toEqual(['/a/one.txt'])
    expect(endShare(splitters(view)[0]!)).toBeCloseTo(0.3, 10)
    expect(endShare(splitters(view)[1]!)).toBeCloseTo(0.4, 10)

    view.dispose()
  })
})

describe('the changed-files pane', () => {
  it('splits the left column into tree over changes only for a workspace the gitRepos set names', async () => {
    const stubs = makeStubs()
    stubs.gitRepoIDs = ['a']
    vi.stubGlobal('steward', stubApi(stubs))
    const view = mount(stubs)
    view.show({ ...workspace('a', '/a'), issuesEnabled: false, pullRequestsFilter: 'noPullRequests' })
    await tick()

    const [outer, inner, , treeInner] = splitters(view)
    expect(splitters(view)).toHaveLength(4)
    expect(outer!.children[0]).toBe(inner)
    expect(outer!.children[2]?.children[0]).toBe(treeInner)
    // Rows, not columns: no `splitter--columns` on the tree/changes divider.
    expect(treeInner!.className).not.toContain('splitter--columns')
    expect(treeInner!.children[0]?.className).toContain('file-tree')
    expect(treeInner!.children[2]?.className).toContain('changed-files')

    view.dispose()
  })

  it('remounts with the pane once the gitRepos answer arrives after the workspace is already showing', async () => {
    const stubs = makeStubs()
    stubs.gitRepoIDs = ['a']
    stubs.holdGitRepos = true
    vi.stubGlobal('steward', stubApi(stubs))
    const view = mount(stubs)
    view.show({ ...workspace('a', '/a'), issuesEnabled: false, pullRequestsFilter: 'noPullRequests' })
    await tick()

    // The gitRepos answer hasn't landed yet, so the column is still just the bare tree.
    expect(splitters(view)).toHaveLength(3)
    expect(queryByRole(view.el, 'region', { name: 'Changed files' })).toBeNull()

    stubs.releaseGitRepos!()
    await tick()

    expect(splitters(view)).toHaveLength(4)
    expect(queryByRole(view.el, 'region', { name: 'Changed files' })).not.toBeNull()

    view.dispose()
  })

  it('remounts across a switch that crosses the repo/non-repo line, in either direction', async () => {
    const stubs = makeStubs()
    stubs.gitRepoIDs = ['a']
    vi.stubGlobal('steward', stubApi(stubs))
    const view = mount(stubs)

    view.show(workspace('a', '/a'))
    await tick()
    expect(queryByRole(view.el, 'region', { name: 'Changed files' })).not.toBeNull()

    view.show(workspace('b', '/b'))
    await tick()
    expect(queryByRole(view.el, 'region', { name: 'Changed files' })).toBeNull()

    view.show(workspace('a', '/a'))
    await tick()
    expect(queryByRole(view.el, 'region', { name: 'Changed files' })).not.toBeNull()

    view.dispose()
  })
})

describe('Reveal in File Browser', () => {
  function revealTab(view: WorkspaceColumnsView): void {
    fileTabs(view)[0]!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
    getByRole(document, 'menuitem', { name: 'Reveal in File Browser' }).click()
  }

  function selectedPaths(view: WorkspaceColumnsView): string[] {
    return queryAllByRole(view.el, 'treeitem').filter((el) => el.getAttribute('aria-selected') === 'true').map((el) => el.getAttribute('data-path') ?? '')
  }

  it('shows a hidden tree through main, then selects the tab’s file in it', async () => {
    const stubs = makeStubs()
    vi.stubGlobal('steward', stubApi(stubs))
    const view = mount(stubs)
    view.show(workspace('a', '/a'))
    await tick()
    click(rowFor(view, '/a/two.txt'), 1)
    await tick()
    fireMenu(stubs, 'menu:toggleFileTree', false)
    await tick()
    expect(queryByRole(view.el, 'tree')).toBeNull()

    revealTab(view)
    await tick()

    expect(stubs.treeVisibleWrites).toEqual([true])
    expect(selectedPaths(view)).toEqual(['/a/two.txt'])
    view.dispose()
  })

  it('selects the real file for a diff tab, and writes nothing while the tree already shows', async () => {
    const stubs = makeStubs()
    stubs.gitRepoIDs = ['a']
    stubs.gitStatus = {
      repositoryRoot: '/a',
      branch: { type: 'named', name: 'main' },
      aheadCount: 0,
      behindCount: 0,
      staged: [],
      unstaged: [{ kind: 'modified', path: 'one.txt', originalPath: null, pathIsValid: true }],
      statusUnreadable: false,
    }
    vi.stubGlobal('steward', stubApi(stubs))
    const view = mount(stubs)
    await tick()
    view.show(workspace('a', '/a'))
    await tick()
    changedFileRow(view, 'one.txt').click()
    await tick()

    revealTab(view)
    await tick()

    expect(selectedPaths(view)).toEqual(['/a/one.txt'])
    expect(stubs.treeVisibleWrites).toEqual([])
    view.dispose()
  })

  it('leaves a hidden tree hidden for a file outside the workspace', async () => {
    const stubs = makeStubs()
    stubs.gitRepoIDs = ['a']
    // git reports the real path, which differs from a workspace path that runs through a symlink.
    stubs.gitStatus = {
      repositoryRoot: '/private/a',
      branch: { type: 'named', name: 'main' },
      aheadCount: 0,
      behindCount: 0,
      staged: [],
      unstaged: [{ kind: 'modified', path: 'one.txt', originalPath: null, pathIsValid: true }],
      statusUnreadable: false,
    }
    vi.stubGlobal('steward', stubApi(stubs))
    const view = mount(stubs)
    await tick()
    view.show(workspace('a', '/a'))
    await tick()
    changedFileRow(view, 'one.txt').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
    getByRole(document, 'menuitem', { name: 'Open Source' }).click()
    await tick()
    expect(tabPaths(view)).toEqual(['/private/a/one.txt'])
    fireMenu(stubs, 'menu:toggleFileTree', false)
    await tick()

    revealTab(view)
    await tick()

    expect(queryByRole(view.el, 'tree')).toBeNull()
    expect(stubs.treeVisibleWrites).toEqual([])
    view.dispose()
  })
})

describe('the changed-files pane and the viewer', () => {
  it('opens the clicked row’s diff as a tab in the viewer column', async () => {
    const stubs = makeStubs()
    stubs.gitRepoIDs = ['a']
    stubs.gitStatus = {
      repositoryRoot: '/a',
      branch: { type: 'named', name: 'main' },
      aheadCount: 0,
      behindCount: 0,
      staged: [],
      unstaged: [{ kind: 'modified', path: 'one.txt', originalPath: null, pathIsValid: true }],
      statusUnreadable: false,
    }
    vi.stubGlobal('steward', stubApi(stubs))
    const view = mount(stubs)
    await tick()
    view.show(workspace('a', '/a'))
    await tick()

    changedFileRow(view, 'one.txt').click()
    await tick()

    expect(fileTabs(view).map((tab) => nameOf(tab))).toEqual(['one.txt (unstaged)'])
    expect(stubs.diffCalls).toEqual([
      { status: { kind: 'modified', path: 'one.txt', originalPath: null, pathIsValid: true }, side: 'unstaged' },
    ])
    view.dispose()
  })
})

describe('the remote-list row under the viewer', () => {
  function viewerColumn(view: WorkspaceColumnsView): HTMLElement {
    return view.el.querySelector('.workspace-columns__viewer-column') as HTMLElement
  }
  /** The split around the viewer is permanent; the row is on screen only while it is not collapsed. */
  function rowShown(view: WorkspaceColumnsView): boolean {
    const split = viewerColumn(view).querySelector(':scope > .splitter')
    return (
      split !== null &&
      !split.classList.contains('splitter--collapsed') &&
      split.contains(view.el.querySelector('.remote-lists-row'))
    )
  }

  // The list cache is the app's one, shared across this file: a path no other test uses keeps each
  // read here a real one.
  let unique = 0
  const repo = (overrides: Partial<Workspace> = {}): Workspace => ({ ...workspace('a', `/remote-lists-${(unique += 1)}`), ...overrides })

  async function shownFor(target: Workspace, gitRepoIDs: string[]): Promise<{ shown: boolean; stubs: Stubs; view: WorkspaceColumnsView }> {
    const stubs = makeStubs()
    stubs.gitRepoIDs = gitRepoIDs
    vi.stubGlobal('steward', stubApi(stubs))
    const view = mount(stubs)
    await tick()
    view.show(target)
    await tick()
    return { shown: rowShown(view), stubs, view }
  }

  it('follows the git-repository answer when it lands after the workspace is showing, both ways', async () => {
    const stubs = makeStubs()
    stubs.gitRepoIDs = ['a']
    stubs.holdGitRepos = true
    vi.stubGlobal('steward', stubApi(stubs))
    const view = mount(stubs)
    view.show(repo())
    await tick()
    expect(rowShown(view)).toBe(false)

    stubs.releaseGitRepos!()
    await tick()
    expect(rowShown(view)).toBe(true)
    expect(view.el.querySelector('.remote-lists-row > .splitter--columns')).not.toBeNull()
    expect(stubs.issuesCalls).toEqual(['a'])
    expect(stubs.pullRequestsCalls).toEqual(['a'])

    stubs.holdGitRepos = false
    stubs.gitRepoIDs = []
    window.dispatchEvent(new Event('focus'))
    await tick()
    expect(rowShown(view)).toBe(false)
    view.dispose()
  })

  // MUTATION: committing nothing from the split (its old `() => {}`) leaves this red.
  it('saves the dragged viewer/row split against the workspace', async () => {
    const stubs = makeStubs()
    stubs.gitRepoIDs = ['a']
    vi.stubGlobal('steward', stubApi(stubs))
    const view = mount(stubs)
    await tick()
    view.show(repo())
    await tick()
    const divider = dividerOf(viewerColumn(view).querySelector(':scope > .splitter') as HTMLElement)
    divider.setPointerCapture = vi.fn()
    divider.releasePointerCapture = vi.fn()
    divider.dispatchEvent(new PointerEvent('pointerdown', { clientY: 600, pointerId: 1, bubbles: true }))
    divider.dispatchEvent(new PointerEvent('pointermove', { clientY: 450, pointerId: 1, bubbles: true }))
    divider.dispatchEvent(new PointerEvent('pointerup', { clientY: 450, pointerId: 1, bubbles: true }))

    const [id, ratios] = stubs.ratioWrites.at(-1)!
    expect(id).toBe('a')
    expect(ratios.remoteLists).toBeLessThan(DEFAULT_REMOTE_LISTS_RATIO)
    view.dispose()
  })

  // MUTATION: not restoring `remoteLists` in `setRatios` leaves this red.
  it('brings a saved viewer/row split back in a fresh view, and the default for a workspace with none', async () => {
    const stubs = makeStubs()
    stubs.gitRepoIDs = ['a', 'b']
    stubs.ratios.set('a', { tree: 0.2, viewer: 0.5, remoteLists: 0.55 })
    vi.stubGlobal('steward', stubApi(stubs))
    const view = mount(stubs)
    await tick()
    const split = (): HTMLElement => viewerColumn(view).querySelector(':scope > .splitter') as HTMLElement

    view.show(repo())
    await tick()
    expect(split().style.gridTemplateRows).toBe(tracksTemplate(0.55))

    view.show(repo({ id: 'b' }))
    await tick()
    expect(split().style.gridTemplateRows).toBe(tracksTemplate(DEFAULT_REMOTE_LISTS_RATIO))
    view.dispose()
  })

  // The split around the viewer is built collapsed and only `updateRemoteLists` ever opens it, and
  // that runs from a selection. Built open, an empty row would take a third of the column until the
  // first workspace was picked.
  it('starts collapsed, before any workspace is shown', () => {
    const stubs = makeStubs()
    vi.stubGlobal('steward', stubApi(stubs))
    const view = mount(stubs)
    expect(viewerColumn(view).querySelector(':scope > .splitter')!.className).toContain('splitter--collapsed')
    view.dispose()
  })

  it('shows for a main git workspace with issues on, viewer above and row below', async () => {
    const { shown, stubs, view } = await shownFor(repo(), ['a'])
    expect(shown).toBe(true)
    const split = viewerColumn(view).querySelector(':scope > .splitter')!
    expect(split.children[0]?.className).toContain('file-viewer')
    expect(split.children[2]?.className).toContain('remote-lists-row')
    expect(split.className).not.toContain('splitter--columns')
    expect(stubs.issuesCalls).toEqual(['a'])
    expect(stubs.pullRequestsCalls).toEqual(['a'])
    view.dispose()
  })

  it('hides for a linked worktree of a git workspace, and reads nothing', async () => {
    const { shown, stubs, view } = await shownFor(repo({ id: 'a1', parentID: 'a' }), ['a1'])
    expect(shown).toBe(false)
    expect(stubs.issuesCalls).toEqual([])
    expect(stubs.pullRequestsCalls).toEqual([])
    expect(viewerColumn(view).children[0]?.children[0]?.className).toContain('file-viewer')
    view.dispose()
  })

  it('hides for a workspace that is not a git repository', async () => {
    const { shown, stubs, view } = await shownFor(repo(), [])
    expect(shown).toBe(false)
    expect(stubs.issuesCalls).toEqual([])
    view.dispose()
  })

  it('shows the Pull Requests pane alone with issues off', async () => {
    const { shown, stubs, view } = await shownFor(repo({ issuesEnabled: false }), ['a'])
    expect(shown).toBe(true)
    expect(stubs.issuesCalls).toEqual([])
    expect(stubs.pullRequestsCalls).toEqual(['a'])
    view.dispose()
  })

  it('hides with issues off and pull requests None, reading nothing', async () => {
    const { shown, stubs, view } = await shownFor(repo({ issuesEnabled: false, pullRequestsFilter: 'noPullRequests' }), ['a'])
    expect(shown).toBe(false)
    expect(stubs.issuesCalls).toEqual([])
    expect(stubs.pullRequestsCalls).toEqual([])
    view.dispose()
  })

  it('hides with issues off and the legacy pull requests toggle off', async () => {
    const { shown, view } = await shownFor(repo({ issuesEnabled: false, pullRequestsEnabled: false }), ['a'])
    expect(shown).toBe(false)
    view.dispose()
  })

  it('follows a settings edit under the same id, both ways', async () => {
    const target = repo()
    const { stubs, view } = await shownFor(target, ['a'])
    view.show({ ...target, issuesEnabled: false, pullRequestsFilter: 'noPullRequests' })
    expect(rowShown(view)).toBe(false)
    expect(viewerColumn(view).children[0]?.children[0]?.className).toContain('file-viewer')
    view.show(target)
    expect(rowShown(view)).toBe(true)
    expect(stubs.issuesCalls).toEqual(['a'])
    view.dispose()
  })
})

describe('the Browser view’s Default URL', () => {
  it('reaches the viewer on a re-selection, seeding an unloaded Browser and never replacing a loaded one', async () => {
    const stubs = makeStubs()
    vi.stubGlobal('steward', stubApi(stubs))
    const { guests, create } = fakeGuests()
    const view = mount(stubs, [], new Map(), [], create)
    const target = workspace('a', '/a')
    view.show(target)
    await tick()

    view.show({ ...target, browserURL: 'http://localhost:5173' })
    view.viewer.showSpecial('browser')
    expect(guests[0]!.calls).toEqual(['load http://localhost:5173/'])

    view.show({ ...target, browserURL: 'http://localhost:9999' })
    expect(view.viewer.browserSession('a').browser.controller.urlString).toBe('http://localhost:5173')
    expect(guests[0]!.calls).toHaveLength(1)
    view.dispose()
  })
})
