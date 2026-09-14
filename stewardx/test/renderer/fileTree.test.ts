import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FileTreeView } from '../../src/renderer/fileTree.ts'
import { COPY_RESET_MS } from '../../src/renderer/fileTreeRows.ts'
import type { DirectoryEntry, ListResult, WatchSignal } from '../../src/shared/fileSystem.ts'
import type { Workspace } from '../../src/shared/workspace.ts'
import type { StewardXApi } from '../../src/preload/preload.ts'

/** Waits for every pending microtask (including chained ones) to drain before the next assertion. */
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
    workStatus: null,
    commands: null,
    ...overrides,
  }
}

const watchCalls: string[] = []
const unwatchCalls: string[] = []
const revealCalls: Array<[string, string]> = []
let changedHandlers: Set<(workspaceID: string, signal: WatchSignal) => void>

function fireChanged(workspaceID: string, signal: WatchSignal): void {
  for (const handler of [...changedHandlers]) handler(workspaceID, signal)
}

/** A fixture directory tree: each key is a path `list()` might be called with. Missing from the
 * map, like `'unavailable'`, means "nothing listable there" — a dead mount or a missing path. */
type Tree = Record<string, DirectoryEntry[] | 'unavailable'>

function listResultFor(tree: Tree, dirPath: string): ListResult {
  const value = tree[dirPath]
  if (value === undefined || value === 'unavailable') return { kind: 'unavailable' }
  return { kind: 'ok', entries: value }
}

function stubApi(tree: Tree, list?: (workspaceID: string, dirPath: string) => Promise<ListResult>): StewardXApi {
  return {
    versions: { electron: '1', node: '1', chrome: '1' },
    workspaces: {
      read: () => Promise.resolve({ ok: true, workspaces: [] }),
      gitRepos: () => Promise.resolve([]),
      mutate: () => Promise.resolve({ outcome: 'refused' }),
      confirmRemove: () => Promise.resolve(false),
      onSelect: () => () => {},
      onChanged: () => () => {},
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
      list: list ?? ((_workspaceID, dirPath) => Promise.resolve(listResultFor(tree, dirPath))),
      enumerate: () => Promise.resolve([]),
      read: () => Promise.resolve({ kind: 'denied' }),
      pathKind: () => Promise.resolve('missing'),
      bytes: () => Promise.resolve(null),
      write: () => Promise.resolve({ outcome: 'denied' }),
      watch: (workspaceID) => watchCalls.push(workspaceID),
      unwatch: (workspaceID) => unwatchCalls.push(workspaceID),
      reveal: (workspaceID, filePath) => revealCalls.push([workspaceID, filePath]),
      onChanged: (cb) => {
        changedHandlers.add(cb)
        return () => changedHandlers.delete(cb)
      },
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
      fetch: () => Promise.resolve({ ok: true as const }),
      pull: () => Promise.resolve({ ok: true as const }),
      push: () => Promise.resolve({ ok: true as const }),
    },
    activity: {
      entries: () => Promise.resolve([]),
      onRefresh: () => () => {},
    },
  }
}

/** A small tree: two directories (one with a child, one empty) and one file, all under /root. */
const basicTree: Tree = {
  '/root': [
    { path: '/root/src', name: 'src', isDirectory: true },
    { path: '/root/empty', name: 'empty', isDirectory: true },
    { path: '/root/a.txt', name: 'a.txt', isDirectory: false },
  ],
  '/root/src': [{ path: '/root/src/index.ts', name: 'index.ts', isDirectory: false }],
  '/root/empty': [],
}

beforeEach(() => {
  watchCalls.length = 0
  unwatchCalls.length = 0
  revealCalls.length = 0
  changedHandlers = new Set()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function rowFor(view: FileTreeView, path: string): HTMLElement | null {
  return view.el.querySelector(`[data-path="${path}"]`)
}

describe('FileTreeView row rendering', () => {
  it('renders one row per entry, sorted directories-first, and indents children one step deeper', async () => {
    vi.stubGlobal('stewardx', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace())
    await tick()

    const rootRows = [...view.el.querySelectorAll('.file-row')]
    expect(rootRows.map((row) => row.getAttribute('data-path'))).toEqual(['/root/empty', '/root/src', '/root/a.txt'])
    for (const row of rootRows) {
      expect(row.getAttribute('data-depth')).toBe('0')
      expect((row as HTMLElement).style.paddingLeft).toBe('4px')
    }

    rowFor(view, '/root/src')!.querySelector('.file-row__twisty')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    const childRow = rowFor(view, '/root/src/index.ts') as HTMLElement | null
    expect(childRow).not.toBeNull()
    expect(childRow!.getAttribute('data-depth')).toBe('1')
    // The real indent is the inline padding, not the depth attribute — a proxy that survives even
    // if the indent constant were deleted. One level deeper must move the padding, not just the tag.
    expect(childRow!.style.paddingLeft).toBe('20px')

    view.dispose()
  })

  it('shows a twisty for a directory with a child, and none for an empty directory', async () => {
    vi.stubGlobal('stewardx', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace())
    await tick()

    expect(rowFor(view, '/root/src')!.querySelector('.codicon-chevron-right')).not.toBeNull()
    expect(rowFor(view, '/root/empty')!.querySelector('.codicon-chevron-right')).toBeNull()
    expect(rowFor(view, '/root/empty')!.querySelector('.file-row__twisty--empty')).not.toBeNull()

    view.dispose()
  })

  it('shows an Empty Folder message for a root with no entries, and clears it once a tree-change signal brings one in', async () => {
    const tree: Tree = { '/root': [] }
    vi.stubGlobal('stewardx', stubApi(tree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace())
    await tick()

    expect(view.el.querySelector('.file-tree-message__title')?.textContent).toBe('Empty Folder')
    expect(view.el.querySelector('.file-row')).toBeNull()

    tree['/root'] = [{ path: '/root/a.txt', name: 'a.txt', isDirectory: false }]
    fireChanged('a', { paths: null, treeChanged: true })
    await tick()

    expect(view.el.querySelector('.file-tree-message')).toBeNull()
    expect(rowFor(view, '/root/a.txt')).not.toBeNull()

    view.dispose()
  })

  it('shows Folder Unavailable, with the root path, for a root that is missing or not a directory — distinct from an empty one', async () => {
    vi.stubGlobal('stewardx', stubApi({ '/dead-mount': 'unavailable' }))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace({ path: '/dead-mount' }))
    await tick()

    expect(view.el.querySelector('.file-tree-message__title')?.textContent).toBe('Folder Unavailable')
    expect(view.el.querySelector('.file-tree-message__detail')?.textContent).toBe('/dead-mount')
    expect(view.el.querySelector('.file-row')).toBeNull()

    view.dispose()
  })

  it('renders a non-root unavailable directory as an ordinary leaf, with no special message — only the root is distinguished', async () => {
    const tree: Tree = {
      '/root': [{ path: '/root/gone', name: 'gone', isDirectory: true }],
      '/root/gone': 'unavailable',
    }
    vi.stubGlobal('stewardx', stubApi(tree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace())
    await tick()

    expect(view.el.querySelector('.file-tree-message')).toBeNull()
    expect(rowFor(view, '/root/gone')!.querySelector('.file-row__twisty--empty')).not.toBeNull()

    view.dispose()
  })
})

describe('FileTreeView expansion', () => {
  it('toggles a directory open and shut by its exact listed path, without touching unrelated rows', async () => {
    vi.stubGlobal('stewardx', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace())
    await tick()

    const twisty = rowFor(view, '/root/src')!.querySelector('.file-row__twisty')!
    expect(rowFor(view, '/root/src/index.ts')).toBeNull()

    twisty.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(rowFor(view, '/root/src/index.ts')).not.toBeNull()
    expect(rowFor(view, '/root/src')!.querySelector('.codicon-chevron-down')).not.toBeNull()

    twisty.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(rowFor(view, '/root/src/index.ts')).toBeNull()
    expect(rowFor(view, '/root/src')!.querySelector('.codicon-chevron-right')).not.toBeNull()

    view.dispose()
  })

  it("remembers a workspace's expansion across a switch away and back, in memory only", async () => {
    const otherTree: Tree = { '/other': [] }
    vi.stubGlobal('stewardx', stubApi({ ...basicTree, ...otherTree }))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace({ id: 'w1' }))
    await tick()
    rowFor(view, '/root/src')!.querySelector('.file-row__twisty')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(rowFor(view, '/root/src/index.ts')).not.toBeNull()

    view.show(workspace({ id: 'w2', path: '/other' }))
    await tick()
    expect(view.el.querySelector('.file-row')).toBeNull()

    view.show(workspace({ id: 'w1' }))
    await tick()
    expect(rowFor(view, '/root/src/index.ts')).not.toBeNull()

    view.dispose()
  })
})

describe('FileTreeView row identity', () => {
  it("keeps an unaffected row's own DOM element across a render triggered elsewhere, so a click sequence on it can't be interrupted mid-gesture", async () => {
    vi.stubGlobal('stewardx', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace({ id: 'w1' }))
    await tick()

    const before = rowFor(view, '/root/a.txt')
    expect(before).not.toBeNull()

    // Toggling the sibling directory re-renders the whole row list; a.txt's own row content
    // hasn't changed, so its element must be reused rather than rebuilt.
    rowFor(view, '/root/src')!.querySelector('.file-row__twisty')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))

    expect(rowFor(view, '/root/a.txt')).toBe(before)

    view.dispose()
  })
})

describe('FileTreeView clicks', () => {
  it('fires onOpen on a single click and additionally onOpenPinned on the second click of a double click', async () => {
    vi.stubGlobal('stewardx', stubApi(basicTree))
    const onOpen = vi.fn()
    const onOpenPinned = vi.fn()
    const view = new FileTreeView({ onOpen, onOpenPinned })
    view.show(workspace())
    await tick()

    const main = rowFor(view, '/root/a.txt')!.querySelector('.file-row__main')!
    main.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
    expect(onOpen).toHaveBeenCalledTimes(1)
    expect(onOpen).toHaveBeenLastCalledWith('/root/a.txt')
    expect(onOpenPinned).not.toHaveBeenCalled()

    main.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }))
    expect(onOpen).toHaveBeenCalledTimes(2)
    expect(onOpenPinned).toHaveBeenCalledTimes(1)
    expect(onOpenPinned).toHaveBeenLastCalledWith('/root/a.txt')

    view.dispose()
  })

  it('does nothing on a directory click, single or double', async () => {
    vi.stubGlobal('stewardx', stubApi(basicTree))
    const onOpen = vi.fn()
    const onOpenPinned = vi.fn()
    const view = new FileTreeView({ onOpen, onOpenPinned })
    view.show(workspace())
    await tick()

    const main = rowFor(view, '/root/src')!.querySelector('.file-row__main')!
    main.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
    main.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }))
    expect(onOpen).not.toHaveBeenCalled()
    expect(onOpenPinned).not.toHaveBeenCalled()

    view.dispose()
  })
})

describe('FileTreeView copy button', () => {
  it('copies the relative path on a plain click and the absolute path on a shift click', async () => {
    vi.stubGlobal('stewardx', stubApi(basicTree))
    const copyToClipboard = vi.fn()
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {}, copyToClipboard })
    view.show(workspace())
    await tick()

    const copyButton = rowFor(view, '/root/a.txt')!.querySelector('.file-row__copy')!
    copyButton.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(copyToClipboard).toHaveBeenLastCalledWith('a.txt')

    copyButton.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))
    expect(copyToClipboard).toHaveBeenLastCalledWith('/root/a.txt')

    view.dispose()
  })

  it('does not select or open the file when the copy button is clicked', async () => {
    vi.stubGlobal('stewardx', stubApi(basicTree))
    const onOpen = vi.fn()
    const view = new FileTreeView({ onOpen, onOpenPinned: () => {}, copyToClipboard: () => {} })
    view.show(workspace())
    await tick()

    rowFor(view, '/root/a.txt')!.querySelector('.file-row__copy')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(onOpen).not.toHaveBeenCalled()

    view.dispose()
  })

  it('reverts to the copy icon only once COPY_RESET_MS has actually elapsed, not before', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('stewardx', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {}, copyToClipboard: () => {} })
    view.show(workspace())
    await vi.advanceTimersByTimeAsync(0)

    const copyButton = rowFor(view, '/root/a.txt')!.querySelector('.file-row__copy')!
    copyButton.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(copyButton.querySelector('.codicon-check')).not.toBeNull()

    await vi.advanceTimersByTimeAsync(COPY_RESET_MS - 1)
    expect(copyButton.querySelector('.codicon-check')).not.toBeNull()

    await vi.advanceTimersByTimeAsync(1)
    expect(copyButton.querySelector('.codicon-check')).toBeNull()
    expect(copyButton.querySelector('.codicon-copy')).not.toBeNull()

    view.dispose()
  })
})

describe('FileTreeView context menu', () => {
  it('reveals the four expected actions, Copy Path absolute and Copy Relative Path relative', async () => {
    vi.stubGlobal('stewardx', stubApi(basicTree))
    const copyToClipboard = vi.fn()
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {}, copyToClipboard })
    view.show(workspace())
    await tick()

    rowFor(view, '/root/a.txt')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    const menuItems = [...document.body.querySelectorAll('.file-tree-menu__item')]
    expect(menuItems.map((item) => item.textContent)).toEqual([
      'Copy Path',
      'Copy Relative Path',
      'Copy Name',
      'Reveal in Finder',
    ])

    menuItems[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(copyToClipboard).toHaveBeenLastCalledWith('/root/a.txt')

    rowFor(view, '/root/a.txt')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    document.body.querySelectorAll('.file-tree-menu__item')[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(copyToClipboard).toHaveBeenLastCalledWith('a.txt')

    view.dispose()
  })

  it('copies the file name from Copy Name and closes the menu', async () => {
    vi.stubGlobal('stewardx', stubApi(basicTree))
    const copyToClipboard = vi.fn()
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {}, copyToClipboard })
    view.show(workspace())
    await tick()

    rowFor(view, '/root/a.txt')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    document.body.querySelectorAll('.file-tree-menu__item')[2]!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(copyToClipboard).toHaveBeenLastCalledWith('a.txt')
    expect(document.body.querySelector('.file-tree-menu')).toBeNull()

    view.dispose()
  })

  it("sends the workspace id and path through to the bridge's reveal call", async () => {
    vi.stubGlobal('stewardx', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace({ id: 'w1' }))
    await tick()

    rowFor(view, '/root/a.txt')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    document.body.querySelectorAll('.file-tree-menu__item')[3]!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(revealCalls).toEqual([['w1', '/root/a.txt']])

    view.dispose()
  })

  it('closes a menu left open in one workspace when the view switches to another', async () => {
    vi.stubGlobal('stewardx', stubApi({ ...basicTree, '/other': [] }))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace({ id: 'w1' }))
    await tick()

    rowFor(view, '/root/a.txt')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    expect(document.body.querySelector('.file-tree-menu')).not.toBeNull()

    view.show(workspace({ id: 'w2', path: '/other' }))
    expect(document.body.querySelector('.file-tree-menu')).toBeNull()

    view.dispose()
  })

  it('clamps a menu opened near the edge so it stays inside the viewport', async () => {
    const originalWidth = window.innerWidth
    const originalHeight = window.innerHeight
    Object.defineProperty(window, 'innerWidth', { value: 300, configurable: true })
    Object.defineProperty(window, 'innerHeight', { value: 200, configurable: true })
    try {
      vi.stubGlobal('stewardx', stubApi(basicTree))
      const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
      view.show(workspace())
      await tick()

      rowFor(view, '/root/a.txt')!.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 295, clientY: 195 }),
      )
      const menuEl = document.body.querySelector('.file-tree-menu') as HTMLElement
      expect(menuEl).not.toBeNull()
      const left = Number.parseFloat(menuEl.style.left)
      const top = Number.parseFloat(menuEl.style.top)
      expect(left).toBeLessThanOrEqual(300 - 180)
      expect(top).toBeLessThanOrEqual(200 - 24 - 8)
      expect(left).toBeGreaterThanOrEqual(0)
      expect(top).toBeGreaterThanOrEqual(0)

      view.dispose()
    } finally {
      Object.defineProperty(window, 'innerWidth', { value: originalWidth, configurable: true })
      Object.defineProperty(window, 'innerHeight', { value: originalHeight, configurable: true })
    }
  })
})

// The watch is no longer this view's to start or stop. The document store and the viewer's stat
// refresh listen to the same signals and stay on screen when the tree is hidden, so
// `WorkspaceColumnsView` owns it — see `workspaceColumns.test.ts`.
describe('FileTreeView watcher lifetime', () => {
  it('neither starts nor stops a watch of its own', () => {
    vi.stubGlobal('stewardx', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace({ id: 'w1' }))
    view.show(workspace({ id: 'w2' }))
    view.dispose()

    expect(watchCalls).toEqual([])
    expect(unwatchCalls).toEqual([])
  })
})

describe('FileTreeView tree-change signal', () => {
  it('rebuilds from the root on a treeChanged signal, keeping the expansion set', async () => {
    const tree = structuredClone(basicTree)
    vi.stubGlobal('stewardx', stubApi(tree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace({ id: 'w1' }))
    await tick()
    rowFor(view, '/root/src')!.querySelector('.file-row__twisty')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(rowFor(view, '/root/src/index.ts')).not.toBeNull()

    const srcEntries = tree['/root/src']
    if (srcEntries !== undefined && srcEntries !== 'unavailable') {
      srcEntries.push({ path: '/root/src/new.ts', name: 'new.ts', isDirectory: false })
    }
    fireChanged('w1', { paths: null, treeChanged: true })
    await tick()

    expect(rowFor(view, '/root/src')!.querySelector('.codicon-chevron-down')).not.toBeNull()
    expect(rowFor(view, '/root/src/new.ts')).not.toBeNull()

    view.dispose()
  })

  it('ignores a signal for another workspace or one with treeChanged false, even when the underlying tree actually changed', async () => {
    const tree = structuredClone(basicTree)
    vi.stubGlobal('stewardx', stubApi(tree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace({ id: 'w1' }))
    await tick()

    tree['/root'] = [
      ...(tree['/root'] as DirectoryEntry[]),
      { path: '/root/new.txt', name: 'new.txt', isDirectory: false },
    ]
    fireChanged('other-workspace', { paths: null, treeChanged: true })
    fireChanged('w1', { paths: ['/root/a.txt'], treeChanged: false })
    await tick()

    expect(rowFor(view, '/root/new.txt')).toBeNull()

    view.dispose()
  })

  it('does not let a stale load free the pending slot the fresh load for that path now owns', async () => {
    const calls: string[] = []
    const resolvers = new Map<string, Array<(result: ListResult) => void>>()
    const list = (_workspaceID: string, dirPath: string): Promise<ListResult> => {
      calls.push(dirPath)
      return new Promise((resolve) => {
        const queue = resolvers.get(dirPath) ?? []
        queue.push(resolve)
        resolvers.set(dirPath, queue)
      })
    }
    const settle = (dirPath: string, index: number, entries: DirectoryEntry[]): void => {
      resolvers.get(dirPath)![index]!({ kind: 'ok', entries })
    }
    const dirs: DirectoryEntry[] = [
      { path: '/root/src', name: 'src', isDirectory: true },
      { path: '/root/lib', name: 'lib', isDirectory: true },
    ]
    vi.stubGlobal('stewardx', stubApi({}, list))

    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace({ id: 'w1' }))
    settle('/root', 0, dirs)
    await tick() // peeks both directories: the stale loads

    fireChanged('w1', { paths: null, treeChanged: true }) // clears the cache and the pending set
    settle('/root', 1, dirs)
    await tick() // peeks both again: the fresh loads, which now own both pending slots

    settle('/root/src', 0, []) // the stale peek of src lands last, after its own replacement started
    await tick()
    settle('/root/lib', 1, []) // any later render is the moment a freed slot would be re-filled
    await tick()

    expect(calls.filter((path) => path === '/root/src')).toHaveLength(2)

    view.dispose()
  })

  it("lets a fresh reload win over a stale in-flight one from before a tree-change signal", async () => {
    const resolvers: Array<(result: ListResult) => void> = []
    const list = (_workspaceID: string, dirPath: string): Promise<ListResult> => {
      if (dirPath !== '/root') return Promise.resolve(listResultFor(basicTree, dirPath))
      return new Promise((resolve) => resolvers.push(resolve))
    }
    vi.stubGlobal('stewardx', stubApi(basicTree, list))

    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace({ id: 'w1' })) // starts the stale root load

    fireChanged('w1', { paths: null, treeChanged: true }) // starts the fresh root load
    expect(resolvers).toHaveLength(2)

    // The fresh load (from the tree-change signal) settles first, as a real listing plausibly
    // would once it's a fast, freshly-warmed read. The stale one — issued before the signal —
    // lands *after* it: exactly the ordering that would silently overwrite fresh data with pre-
    // change data if nothing tracked which load is still wanted.
    resolvers[1]!({ kind: 'ok', entries: [{ path: '/root/NEW.txt', name: 'NEW.txt', isDirectory: false }] })
    await tick()
    resolvers[0]!({ kind: 'ok', entries: [{ path: '/root/OLD.txt', name: 'OLD.txt', isDirectory: false }] })
    await tick()

    expect(rowFor(view, '/root/NEW.txt')).not.toBeNull()
    expect(rowFor(view, '/root/OLD.txt')).toBeNull()

    view.dispose()
  })
})
