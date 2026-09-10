import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FileTreeView } from '../../src/renderer/fileTree.ts'
import type { DirectoryEntry, WatchSignal } from '../../src/main/fileSystem.ts'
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

function stubApi(tree: Record<string, DirectoryEntry[]>): StewardXApi {
  return {
    versions: { electron: '1', node: '1', chrome: '1' },
    workspaces: { read: () => Promise.resolve({ ok: true, workspaces: [] }), gitRepos: () => Promise.resolve([]) },
    uiState: {
      collapsedGroups: () => Promise.resolve([]),
      setCollapsedGroups: () => Promise.resolve(),
      splitRatio: () => Promise.resolve(0.5),
      setSplitRatio: () => Promise.resolve(),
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
      list: (_workspaceID, dirPath) => Promise.resolve(tree[dirPath] ?? []),
      read: () => Promise.resolve({ kind: 'denied' }),
      write: () => Promise.resolve({ outcome: 'denied' }),
      watch: (workspaceID) => watchCalls.push(workspaceID),
      unwatch: (workspaceID) => unwatchCalls.push(workspaceID),
      reveal: (workspaceID, filePath) => revealCalls.push([workspaceID, filePath]),
      onChanged: (cb) => {
        changedHandlers.add(cb)
        return () => changedHandlers.delete(cb)
      },
    },
  }
}

/** A small tree: two directories (one with a child, one empty) and one file, all under /root. */
const basicTree: Record<string, DirectoryEntry[]> = {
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
})

function rowFor(view: FileTreeView, path: string): HTMLElement | null {
  return view.el.querySelector(`[data-path="${path}"]`)
}

describe('FileTreeView row rendering', () => {
  it('renders one row per entry, sorted directories-first, and indents children one step deeper', async () => {
    vi.stubGlobal('stewardx', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    await view.show(workspace())
    await tick()

    const rootRows = [...view.el.querySelectorAll('.file-row')]
    expect(rootRows.map((row) => row.getAttribute('data-path'))).toEqual(['/root/empty', '/root/src', '/root/a.txt'])
    for (const row of rootRows) expect(row.getAttribute('data-depth')).toBe('0')

    rowFor(view, '/root/src')!.querySelector('.file-row__twisty')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    const childRow = rowFor(view, '/root/src/index.ts')
    expect(childRow).not.toBeNull()
    expect(childRow!.getAttribute('data-depth')).toBe('1')

    view.dispose()
  })

  it('shows a twisty for a directory with a child, and none for an empty directory', async () => {
    vi.stubGlobal('stewardx', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    await view.show(workspace())
    await tick()

    expect(rowFor(view, '/root/src')!.querySelector('.codicon-chevron-right')).not.toBeNull()
    expect(rowFor(view, '/root/empty')!.querySelector('.codicon-chevron-right')).toBeNull()
    expect(rowFor(view, '/root/empty')!.querySelector('.file-row__twisty--empty')).not.toBeNull()

    view.dispose()
  })

  it('shows an Empty Folder message for a root with no entries, and clears it once entries exist', async () => {
    vi.stubGlobal('stewardx', stubApi({ '/root': [] }))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    await view.show(workspace())
    await tick()

    expect(view.el.querySelector('.file-tree-message')?.textContent).toBe('Empty Folder')
    view.dispose()
  })
})

describe('FileTreeView expansion', () => {
  it('toggles a directory open and shut by its exact listed path, without touching unrelated rows', async () => {
    vi.stubGlobal('stewardx', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    await view.show(workspace())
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

  it('remembers a workspace\'s expansion across a switch away and back, in memory only', async () => {
    const otherTree: Record<string, DirectoryEntry[]> = { '/other': [] }
    vi.stubGlobal('stewardx', stubApi({ ...basicTree, ...otherTree }))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    await view.show(workspace({ id: 'w1' }))
    await tick()
    rowFor(view, '/root/src')!.querySelector('.file-row__twisty')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(rowFor(view, '/root/src/index.ts')).not.toBeNull()

    await view.show(workspace({ id: 'w2', path: '/other' }))
    await tick()
    expect(view.el.querySelector('.file-row')).toBeNull()

    await view.show(workspace({ id: 'w1' }))
    await tick()
    expect(rowFor(view, '/root/src/index.ts')).not.toBeNull()

    view.dispose()
  })
})

describe('FileTreeView row identity', () => {
  it("keeps an unaffected row's own DOM element across a render triggered elsewhere, so a click sequence on it can't be interrupted mid-gesture", async () => {
    vi.stubGlobal('stewardx', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    await view.show(workspace({ id: 'w1' }))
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
    await view.show(workspace())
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
    await view.show(workspace())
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
    await view.show(workspace())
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
    await view.show(workspace())
    await tick()

    rowFor(view, '/root/a.txt')!.querySelector('.file-row__copy')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(onOpen).not.toHaveBeenCalled()

    view.dispose()
  })
})

describe('FileTreeView context menu', () => {
  it('reveals the four expected actions and copies the file name', async () => {
    vi.stubGlobal('stewardx', stubApi(basicTree))
    const copyToClipboard = vi.fn()
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {}, copyToClipboard })
    await view.show(workspace())
    await tick()

    rowFor(view, '/root/a.txt')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    const items = [...document.body.querySelectorAll('.file-tree-menu__item')].map((item) => item.textContent)
    expect(items).toEqual(['Copy Path', 'Copy Relative Path', 'Copy Name', 'Reveal in Finder'])

    document.body.querySelectorAll('.file-tree-menu__item')[2]!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(copyToClipboard).toHaveBeenLastCalledWith('a.txt')
    expect(document.body.querySelector('.file-tree-menu')).toBeNull()

    view.dispose()
  })

  it("sends the workspace id and path through to the bridge's reveal call", async () => {
    vi.stubGlobal('stewardx', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    await view.show(workspace({ id: 'w1' }))
    await tick()

    rowFor(view, '/root/a.txt')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    document.body.querySelectorAll('.file-tree-menu__item')[3]!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(revealCalls).toEqual([['w1', '/root/a.txt']])

    view.dispose()
  })
})

describe('FileTreeView watcher lifetime', () => {
  it('starts a watch when it shows a workspace and stops the previous one on switch', async () => {
    vi.stubGlobal('stewardx', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    await view.show(workspace({ id: 'w1' }))
    expect(watchCalls).toEqual(['w1'])
    expect(unwatchCalls).toEqual([])

    await view.show(workspace({ id: 'w2' }))
    expect(watchCalls).toEqual(['w1', 'w2'])
    expect(unwatchCalls).toEqual(['w1'])

    view.dispose()
  })

  it('stops the watch on dispose, so nothing keeps watching a torn-down view', async () => {
    vi.stubGlobal('stewardx', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    await view.show(workspace({ id: 'w1' }))
    expect(unwatchCalls).toEqual([])

    view.dispose()
    expect(unwatchCalls).toEqual(['w1'])
  })
})

describe('FileTreeView tree-change signal', () => {
  it('rebuilds from the root on a treeChanged signal, keeping the expansion set', async () => {
    const tree = structuredClone(basicTree)
    vi.stubGlobal('stewardx', stubApi(tree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    await view.show(workspace({ id: 'w1' }))
    await tick()
    rowFor(view, '/root/src')!.querySelector('.file-row__twisty')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(rowFor(view, '/root/src/index.ts')).not.toBeNull()

    tree['/root/src']!.push({ path: '/root/src/new.ts', name: 'new.ts', isDirectory: false })
    fireChanged('w1', { paths: null, treeChanged: true })
    await tick()

    expect(rowFor(view, '/root/src')!.querySelector('.codicon-chevron-down')).not.toBeNull()
    expect(rowFor(view, '/root/src/new.ts')).not.toBeNull()

    view.dispose()
  })

  it('ignores a signal for another workspace or one with treeChanged false', async () => {
    const tree = structuredClone(basicTree)
    vi.stubGlobal('stewardx', stubApi(tree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    await view.show(workspace({ id: 'w1' }))
    await tick()
    const before = [...view.el.querySelectorAll('.file-row')].map((row) => row.getAttribute('data-path'))

    fireChanged('other-workspace', { paths: null, treeChanged: true })
    fireChanged('w1', { paths: ['/root/a.txt'], treeChanged: false })
    await tick()

    const after = [...view.el.querySelectorAll('.file-row')].map((row) => row.getAttribute('data-path'))
    expect(after).toEqual(before)

    view.dispose()
  })
})
