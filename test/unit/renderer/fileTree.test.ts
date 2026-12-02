import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FileTreeView, type FileTreeCallbacks } from '../../../src/renderer/fileTree.ts'
import { COPY_RESET_MS, FILE_DRAG_TYPE } from '../../../src/renderer/fileTreeRows.ts'
import type { DirectoryEntry, ListResult, WatchSignal } from '../../../src/shared/fileSystem.ts'
import type { CreateOutcome, MoveOutcome, RenameOutcome } from '../../../src/shared/fileOperations.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'
import { workspace as makeWorkspace } from '../helpers/workspace.ts'
import type { StewardApi } from '../../../src/preload/preload.ts'
import { stubStewardApi } from '../helpers/stewardApi.ts'
import { getByRole, getByText, nameOf, queryAllByRole, queryByRole, queryByText } from '../helpers/query.ts'

/** Finds a menu item by its exact label and clicks it. */
function clickMenuItem(label: string): void {
  const items = queryAllByRole(document.body, 'menuitem')
  const item = items.find((candidate) => candidate.textContent === label)
  if (item === undefined) throw new Error(`no menu item labelled "${label}" (has: ${items.map((i) => i.textContent).join(', ')})`)
  item.dispatchEvent(new MouseEvent('click', { bubbles: true }))
}

/** Types `value` into the open `openNamePrompt` field and commits it with Return. */
function commitPrompt(value: string): void {
  const input = getByRole(document.body, 'textbox') as HTMLInputElement
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
}

function alertOf(view: FileTreeView): HTMLElement {
  return getByRole(view.el, 'alertdialog')
}

function dismissAlert(view: FileTreeView, label: string): void {
  getByRole(alertOf(view), 'button', { name: label }).dispatchEvent(new MouseEvent('click', { bubbles: true }))
}

function expectFailure(view: FileTreeView, message: string): void {
  expect(nameOf(alertOf(view))).toBe('Operation Failed')
  expect(queryByText(alertOf(view), message)).not.toBeNull()
}

/** Waits for every pending microtask (including chained ones) to drain before the next assertion. */
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function workspace(overrides: Partial<Workspace> = {}): Workspace {
  return makeWorkspace({ id: 'a', name: 'project', path: '/root', ...overrides })
}

const revealCalls: Array<[string, string]> = []
const createCalls: Array<[string, string, 'file' | 'folder', string]> = []
const renameCalls: Array<[string, string, string]> = []
const moveCalls: Array<[string, string, string]> = []
const trashCalls: Array<[string, string]> = []
let changedHandlers: Set<(workspaceID: string, signal: WatchSignal) => void>

function fireChanged(workspaceID: string, signal: WatchSignal): void {
  for (const handler of [...changedHandlers]) handler(workspaceID, signal)
}

function treeChanged(workspaceID = 'a'): void {
  fireChanged(workspaceID, { paths: null, treeChanged: true, statusChanged: true, refsChanged: false })
}

/** A fixture directory tree: each key is a path `list()` might be called with. Missing from the
 * map, like `'unavailable'`, means "nothing listable there" — a dead mount or a missing path. */
type Tree = Record<string, DirectoryEntry[] | 'unavailable'>

function listResultFor(tree: Tree, dirPath: string): ListResult {
  const value = tree[dirPath]
  if (value === undefined || value === 'unavailable') return { kind: 'unavailable' }
  return { kind: 'ok', entries: value }
}

/** Overridable results for the disk operations — defaults are the ordinary success shape. */
interface FileOps {
  readonly create?: (workspaceID: string, directory: string, kind: 'file' | 'folder', name: string) => Promise<CreateOutcome>
  readonly rename?: (workspaceID: string, filePath: string, newName: string) => Promise<RenameOutcome>
  readonly move?: (workspaceID: string, source: string, directory: string) => Promise<MoveOutcome>
  readonly trash?: (workspaceID: string, filePath: string) => Promise<string | null>
}

function stubApi(
  tree: Tree,
  list?: (workspaceID: string, dirPath: string) => Promise<ListResult>,
  fileOps: FileOps = {},
): StewardApi {
  return stubStewardApi({
    files: {
      list: list ?? ((_workspaceID, dirPath) => Promise.resolve(listResultFor(tree, dirPath))),
      pathKind: () => Promise.resolve('file'),
      create: (workspaceID, directory, kind, name) => {
        createCalls.push([workspaceID, directory, kind, name])
        return fileOps.create?.(workspaceID, directory, kind, name) ?? Promise.resolve({ kind: 'created', path: `${directory}/${name}` })
      },
      rename: (workspaceID, filePath, newName) => {
        renameCalls.push([workspaceID, filePath, newName])
        return fileOps.rename?.(workspaceID, filePath, newName) ?? Promise.resolve({ kind: 'renamed', path: filePath })
      },
      move: (workspaceID, source, directory) => {
        moveCalls.push([workspaceID, source, directory])
        return fileOps.move?.(workspaceID, source, directory) ?? Promise.resolve({ kind: 'moved', path: `${directory}/${source.slice(source.lastIndexOf('/') + 1)}` })
      },
      trash: (workspaceID, filePath) => {
        trashCalls.push([workspaceID, filePath])
        return fileOps.trash?.(workspaceID, filePath) ?? Promise.resolve(null)
      },
      reveal: (workspaceID, filePath) => revealCalls.push([workspaceID, filePath]),
      onChanged: (cb) => {
        changedHandlers.add(cb)
        return () => changedHandlers.delete(cb)
      },
    },
  })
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

const views: FileTreeView[] = []

/** A view on `api`, attached to the document, showing the `/root` workspace once its first listings land. */
async function mount(
  api: StewardApi = stubApi(basicTree),
  callbacks: Partial<FileTreeCallbacks> = {},
  overrides: Partial<Workspace> = {},
): Promise<FileTreeView> {
  vi.stubGlobal('steward', api)
  const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {}, ...callbacks })
  views.push(view)
  document.body.append(view.el)
  view.show(workspace(overrides))
  await tick()
  return view
}

beforeEach(() => {
  revealCalls.length = 0
  createCalls.length = 0
  renameCalls.length = 0
  moveCalls.length = 0
  trashCalls.length = 0
  changedHandlers = new Set()
})

afterEach(() => {
  for (const view of views.splice(0)) view.dispose()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function rowFor(view: FileTreeView, path: string): HTMLElement | null {
  return view.el.querySelector(`[data-path="${path}"]`)
}

function selected(view: FileTreeView): string[] {
  return [...view.el.querySelectorAll<HTMLElement>('[aria-selected="true"]')].map((row) => row.dataset.path ?? '')
}

/** A mouse-only glyph inside a treeitem: the row's `aria-expanded` carries its state, so it has no role. */
function clickTwisty(view: FileTreeView, path: string): void {
  rowFor(view, path)!.querySelector('[data-twisty="toggle"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
}

/** The row's name, which sits in its click target. */
function clickName(view: FileTreeView, path: string, detail = 1): void {
  getByText(rowFor(view, path)!, path.slice(path.lastIndexOf('/') + 1)).dispatchEvent(new MouseEvent('click', { bubbles: true, detail }))
}

function copyButtonOf(view: FileTreeView, path: string): HTMLElement {
  return getByRole(rowFor(view, path)!, 'button', { name: `Copy path of ${path.slice(path.lastIndexOf('/') + 1)}` })
}

function rowMenu(view: FileTreeView, path: string, label: string): void {
  rowFor(view, path)!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
  clickMenuItem(label)
}

function backgroundMenu(view: FileTreeView, label: string): void {
  view.el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }))
  clickMenuItem(label)
}

/** A minimal `DataTransfer` stand-in, backed by a plain object so a test can both set data (as a
 * real drag's `dragstart` would) and read it back on a later `dragover`/`drop`. */
function fakeTransfer(types: readonly string[], store: Record<string, string> = {}): DataTransfer {
  return {
    types,
    dropEffect: 'none',
    effectAllowed: 'uninitialized',
    setData: (type: string, value: string) => {
      store[type] = value
    },
    getData: (type: string) => store[type] ?? '',
  } as unknown as DataTransfer
}

// happy-dom has no DragEvent/DataTransfer, so a drag is a plain, bubbling Event with a stub
// `dataTransfer` attached by hand.
function dragEvent(type: string, transfer: DataTransfer): Event {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'dataTransfer', { value: transfer, configurable: true })
  return event
}

function drop(target: Element, source: string): Event {
  const event = dragEvent('drop', fakeTransfer([FILE_DRAG_TYPE], { [FILE_DRAG_TYPE]: source }))
  target.dispatchEvent(event)
  return event
}

describe('FileTreeView row rendering', () => {
  it('renders one row per entry, sorted directories-first, a twisty only on a non-empty folder, and children one step deeper', async () => {
    const view = await mount()

    const rootRows = queryAllByRole(view.el, 'treeitem')
    expect(rootRows.map((row) => row.getAttribute('data-path'))).toEqual(['/root/empty', '/root/src', '/root/a.txt'])
    for (const row of rootRows) expect(row.getAttribute('aria-level')).toBe('1')
    expect(rowFor(view, '/root/src')!.getAttribute('aria-expanded')).toBe('false')
    expect(rowFor(view, '/root/empty')!.hasAttribute('aria-expanded')).toBe(false)

    clickTwisty(view, '/root/src')
    const childRow = rowFor(view, '/root/src/index.ts')!
    expect(childRow.getAttribute('aria-level')).toBe('2')
    // `aria-level` is not what draws the indent: the inline padding is, so a deeper row must have more.
    expect(parseFloat(childRow.style.paddingLeft)).toBeGreaterThan(parseFloat(rowFor(view, '/root/src')!.style.paddingLeft))
  })

  it('shows an Empty Folder message for a root with no entries, and clears it once a tree-change signal brings one in', async () => {
    const tree: Tree = { '/root': [] }
    const view = await mount(stubApi(tree))

    expect(queryByRole(view.el, 'heading')?.textContent).toBe('Empty Folder')
    expect(queryByRole(view.el, 'treeitem')).toBeNull()

    tree['/root'] = [{ path: '/root/a.txt', name: 'a.txt', isDirectory: false }]
    treeChanged()
    await tick()

    expect(queryByRole(view.el, 'heading')).toBeNull()
    expect(rowFor(view, '/root/a.txt')).not.toBeNull()
  })

  it('shows Folder Unavailable, with the root path, for a root that is missing or not a directory', async () => {
    const view = await mount(stubApi({ '/dead-mount': 'unavailable' }), {}, { path: '/dead-mount' })

    expect(queryByRole(view.el, 'heading')?.textContent).toBe('Folder Unavailable')
    expect(queryByText(view.el, '/dead-mount')).not.toBeNull()
    expect(queryByRole(view.el, 'treeitem')).toBeNull()
  })

  it('renders a non-root unavailable directory as an ordinary leaf, with no message — only the root is distinguished', async () => {
    const view = await mount(stubApi({ '/root': [{ path: '/root/gone', name: 'gone', isDirectory: true }], '/root/gone': 'unavailable' }))

    expect(queryByRole(view.el, 'heading')).toBeNull()
    expect(rowFor(view, '/root/gone')!.hasAttribute('aria-expanded')).toBe(false)
  })
})

describe('FileTreeView expansion', () => {
  it('toggles a directory open and shut, reusing the unaffected rows so a click on one is never interrupted', async () => {
    const view = await mount()
    const sibling = rowFor(view, '/root/a.txt')

    clickTwisty(view, '/root/src')
    expect(rowFor(view, '/root/src/index.ts')).not.toBeNull()
    expect(rowFor(view, '/root/src')!.getAttribute('aria-expanded')).toBe('true')
    expect(rowFor(view, '/root/a.txt')).toBe(sibling)

    clickTwisty(view, '/root/src')
    expect(rowFor(view, '/root/src/index.ts')).toBeNull()
    expect(rowFor(view, '/root/src')!.getAttribute('aria-expanded')).toBe('false')
  })

  it("remembers a workspace's expansion across a switch away and back, and drops its selection and menu on the switch", async () => {
    const view = await mount(stubApi({ ...basicTree, '/other': [] }), {}, { id: 'w1' })
    clickTwisty(view, '/root/src')
    view.reveal('/root/a.txt')
    rowFor(view, '/root/a.txt')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    expect(queryByRole(document.body, 'menu')).not.toBeNull()

    view.show(workspace({ id: 'w2', path: '/other' }))
    expect(queryByRole(document.body, 'menu')).toBeNull()
    await tick()
    expect(queryByRole(view.el, 'treeitem')).toBeNull()

    view.show(workspace({ id: 'w1' }))
    await tick()
    expect(rowFor(view, '/root/src/index.ts')).not.toBeNull()
    expect(selected(view)).toEqual([])
  })
})

describe('FileTreeView keyboard', () => {
  function press(key: string): void {
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  }

  function tabStops(view: FileTreeView): string[] {
    return [...view.el.querySelectorAll<HTMLElement>('[tabindex="0"], button:not([tabindex])')].map((el) => el.dataset.path ?? el.outerHTML)
  }

  it('is one Tab stop: the first row until a row is selected, then the selected row', async () => {
    const view = await mount()
    expect(tabStops(view)).toEqual(['/root/empty'])
    clickName(view, '/root/a.txt')
    expect(tabStops(view)).toEqual(['/root/a.txt'])
    rowFor(view, '/root/empty')!.focus()
    expect(tabStops(view)).toEqual(['/root/empty'])
  })

  it('falls back to the first row as the Tab stop when the selected row is collapsed away', async () => {
    const view = await mount()
    view.reveal('/root/src/index.ts')
    await tick()
    expect(tabStops(view)).toEqual(['/root/src/index.ts'])
    clickTwisty(view, '/root/src')
    expect(tabStops(view)).toEqual(['/root/empty'])
  })

  it('ignores keys with a modifier, and keys under an open alert', async () => {
    const view = await mount()
    rowFor(view, '/root/empty')!.focus()
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', metaKey: true, bubbles: true }))
    expect(document.activeElement).toBe(rowFor(view, '/root/empty'))
    rowMenu(view, '/root/a.txt', 'Move to Trash')
    press('ArrowDown')
    expect(document.activeElement).toBe(rowFor(view, '/root/empty'))
    dismissAlert(view, 'Cancel')
    press('ArrowDown')
    expect(document.activeElement).toBe(rowFor(view, '/root/src'))
  })

  it('moves between visible rows with Up and Down, stopping at the ends', async () => {
    const view = await mount()
    rowFor(view, '/root/empty')!.focus()
    press('ArrowUp')
    expect(document.activeElement).toBe(rowFor(view, '/root/empty'))
    press('ArrowDown')
    press('ArrowDown')
    expect(document.activeElement).toBe(rowFor(view, '/root/a.txt'))
    expect(selected(view)).toEqual(['/root/a.txt'])
    press('ArrowDown')
    expect(document.activeElement).toBe(rowFor(view, '/root/a.txt'))
  })

  it('opens a folder with Right, then steps into it; Left steps out to the parent, then closes it', async () => {
    const view = await mount()
    rowFor(view, '/root/src')!.focus()
    press('ArrowRight')
    expect(rowFor(view, '/root/src')!.getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(rowFor(view, '/root/src'))
    press('ArrowRight')
    expect(document.activeElement).toBe(rowFor(view, '/root/src/index.ts'))
    press('ArrowLeft')
    expect(document.activeElement).toBe(rowFor(view, '/root/src'))
    press('ArrowLeft')
    expect(rowFor(view, '/root/src/index.ts')).toBeNull()
    expect(document.activeElement).toBe(rowFor(view, '/root/src'))
  })

  it('opens a file with Enter, and toggles a folder', async () => {
    const opened: string[] = []
    const view = await mount(undefined, { onOpen: (path) => opened.push(path) })
    rowFor(view, '/root/a.txt')!.focus()
    press('Enter')
    expect(opened).toEqual(['/root/a.txt'])
    rowFor(view, '/root/src')!.focus()
    press('Enter')
    expect(rowFor(view, '/root/src/index.ts')).not.toBeNull()
    expect(opened).toEqual(['/root/a.txt'])
  })
})

describe('FileTreeView reveal and selection', () => {
  const deepTree: Tree = {
    ...basicTree,
    '/root/src': [{ path: '/root/src/lib', name: 'lib', isDirectory: true }],
    '/root/src/lib': [{ path: '/root/src/lib/deep.ts', name: 'deep.ts', isDirectory: false }],
  }

  it('expands every folder above the file, then selects its row and scrolls it into view once it is drawn', async () => {
    const scrolled: Element[] = []
    const scrollIntoView = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {
      scrolled.push(this)
    })
    const view = await mount(stubApi(deepTree))
    expect(rowFor(view, '/root/src/lib/deep.ts')).toBeNull()

    view.reveal('/root/src/lib/deep.ts')
    await tick()

    expect(selected(view)).toEqual(['/root/src/lib/deep.ts'])
    expect(scrolled).toEqual([rowFor(view, '/root/src/lib/deep.ts')])

    // A later render must not scroll the reader back to it.
    treeChanged()
    await tick()
    expect(selected(view)).toEqual(['/root/src/lib/deep.ts'])
    expect(scrolled).toHaveLength(1)

    scrollIntoView.mockRestore()
  })

  it('forgets a scroll whose row never turns up, so the file appearing later does not jump the tree', async () => {
    const tree: Tree = { ...deepTree, '/root/src/lib': [] }
    const scrollIntoView = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {})
    const view = await mount(stubApi(tree))

    view.reveal('/root/src/lib/deep.ts')
    await tick()
    expect(rowFor(view, '/root/src/lib')).not.toBeNull()

    tree['/root/src/lib'] = [{ path: '/root/src/lib/deep.ts', name: 'deep.ts', isDirectory: false }]
    treeChanged()
    await tick()
    expect(rowFor(view, '/root/src/lib/deep.ts')).not.toBeNull()
    expect(scrollIntoView).not.toHaveBeenCalled()

    scrollIntoView.mockRestore()
  })

  it('moves the selection to a file the reader clicks, without rebuilding the row', async () => {
    const view = await mount()
    view.reveal('/root/src/index.ts')
    await tick()

    const row = rowFor(view, '/root/a.txt')!
    clickName(view, '/root/a.txt')
    expect(rowFor(view, '/root/a.txt')).toBe(row)
    expect(selected(view)).toEqual(['/root/a.txt'])
  })
})

describe('FileTreeView clicks', () => {
  it('fires onOpen on a single click and additionally onOpenPinned on the second click of a double click', async () => {
    const onOpen = vi.fn()
    const onOpenPinned = vi.fn()
    const view = await mount(undefined, { onOpen, onOpenPinned })

    clickName(view, '/root/a.txt', 1)
    expect(onOpen.mock.calls).toEqual([['/root/a.txt']])
    expect(onOpenPinned).not.toHaveBeenCalled()

    clickName(view, '/root/a.txt', 2)
    expect(onOpen).toHaveBeenCalledTimes(2)
    expect(onOpenPinned.mock.calls).toEqual([['/root/a.txt']])
  })

  it('does nothing on a directory click, single or double', async () => {
    const onOpen = vi.fn()
    const onOpenPinned = vi.fn()
    const view = await mount(undefined, { onOpen, onOpenPinned })

    clickName(view, '/root/src', 1)
    clickName(view, '/root/src', 2)
    expect(onOpen).not.toHaveBeenCalled()
    expect(onOpenPinned).not.toHaveBeenCalled()
  })
})

describe('FileTreeView copy button', () => {
  it('copies the relative path on a plain click and the absolute path on a shift click, without opening the file', async () => {
    const copyToClipboard = vi.fn()
    const onOpen = vi.fn()
    const view = await mount(undefined, { copyToClipboard, onOpen })

    const copyButton = copyButtonOf(view, '/root/a.txt')
    copyButton.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(copyToClipboard).toHaveBeenLastCalledWith('a.txt')
    copyButton.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))
    expect(copyToClipboard).toHaveBeenLastCalledWith('/root/a.txt')
    expect(onOpen).not.toHaveBeenCalled()
  })

  it('reverts to the copy icon only once COPY_RESET_MS has actually elapsed, not before', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('steward', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {}, copyToClipboard: () => {} })
    views.push(view)
    view.show(workspace())
    await vi.advanceTimersByTimeAsync(0)

    const copyButton = copyButtonOf(view, '/root/a.txt')
    copyButton.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(copyButton.querySelector('.codicon-check')).not.toBeNull()

    await vi.advanceTimersByTimeAsync(COPY_RESET_MS - 1)
    expect(copyButton.querySelector('.codicon-check')).not.toBeNull()

    await vi.advanceTimersByTimeAsync(1)
    expect(copyButton.querySelector('.codicon-check')).toBeNull()
    expect(copyButton.querySelector('.codicon-copy')).not.toBeNull()
  })
})

describe('FileTreeView context menu', () => {
  it("follows the Swift app's order — create, then rename/reveal, then copy, then trash — with separators between each group", async () => {
    const view = await mount()

    rowFor(view, '/root/a.txt')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    const menu = getByRole(document.body, 'menu')
    const entries = [...menu.children].map((child) => (child.getAttribute('role') === 'separator' ? 'separator' : child.textContent))
    expect(entries).toEqual([
      'New File…',
      'New Folder…',
      'separator',
      'Rename…',
      'Reveal in Finder',
      'separator',
      'Copy Path',
      'Copy Relative Path',
      'Copy Name',
      'separator',
      'Move to Trash',
      'separator',
      'Refresh',
    ])
  })

  it.each([
    ['Copy Path', '/root/a.txt'],
    ['Copy Relative Path', 'a.txt'],
    ['Copy Name', 'a.txt'],
  ])('%s copies %s', async (label, copied) => {
    const copyToClipboard = vi.fn()
    const view = await mount(undefined, { copyToClipboard })

    rowMenu(view, '/root/a.txt', label)
    expect(copyToClipboard.mock.calls).toEqual([[copied]])
  })

  it("sends the workspace id and path through to the bridge's reveal call", async () => {
    const view = await mount()
    rowMenu(view, '/root/a.txt', 'Reveal in Finder')
    expect(revealCalls).toEqual([['a', '/root/a.txt']])
  })
})

describe('FileTreeView refresh without a watcher signal', () => {
  /** basicTree with `a.txt` removed on disk, as a missed FSEvents event would leave it. */
  async function staleView(kind: 'file' | 'missing'): Promise<{ view: FileTreeView; tree: Tree }> {
    const tree = structuredClone(basicTree)
    const api = stubApi(tree)
    api.files.pathKind = () => Promise.resolve(kind)
    const view = await mount(api)
    tree['/root'] = (tree['/root'] as DirectoryEntry[]).filter((entry) => entry.path !== '/root/a.txt')
    expect(rowFor(view, '/root/a.txt')).not.toBeNull()
    return { view, tree }
  }

  it.each([
    { kind: 'missing', listed: false },
    { kind: 'file', listed: true },
  ] as const)('re-lists only when a clicked file is gone from disk (pathKind $kind)', async ({ kind, listed }) => {
    const { view } = await staleView(kind)
    clickName(view, '/root/a.txt')
    await tick()
    expect(rowFor(view, '/root/a.txt') !== null).toBe(listed)
  })

  it('re-lists from Refresh in both context menus', async () => {
    const { view, tree } = await staleView('file')
    rowMenu(view, '/root/src', 'Refresh')
    await tick()
    expect(rowFor(view, '/root/a.txt')).toBeNull()

    ;(tree['/root'] as DirectoryEntry[]).push({ path: '/root/new.txt', name: 'new.txt', isDirectory: false })
    backgroundMenu(view, 'Refresh')
    await tick()
    expect(rowFor(view, '/root/new.txt')).not.toBeNull()
  })

  it('keeps the old rows on screen while a refresh is listing', async () => {
    let holding = false
    const view = await mount(
      stubApi(basicTree, (_workspaceID, dirPath) => (holding ? new Promise<ListResult>(() => {}) : Promise.resolve(listResultFor(basicTree, dirPath)))),
    )
    holding = true

    backgroundMenu(view, 'Refresh')
    await tick()

    expect(rowFor(view, '/root/a.txt')).not.toBeNull()
  })

  it('re-lists only the folders still on screen, not every folder ever listed', async () => {
    const tree: Tree = {
      ...basicTree,
      '/root/src': [{ path: '/root/src/lib', name: 'lib', isDirectory: true }],
      '/root/src/lib': [],
    }
    const listed: string[] = []
    const view = await mount(
      stubApi(tree, (_workspaceID, dirPath) => {
        listed.push(dirPath)
        return Promise.resolve(listResultFor(tree, dirPath))
      }),
    )
    clickTwisty(view, '/root/src')
    await tick()
    expect(listed).toContain('/root/src/lib')
    clickTwisty(view, '/root/src')
    listed.length = 0

    treeChanged()
    await tick()

    expect(listed.toSorted()).toEqual(['/root', '/root/empty', '/root/src'])
  })

  it('drops a missing-file answer that lands after a switch to another workspace', async () => {
    let answer: ((kind: 'missing') => void) | null = null
    const listed: string[] = []
    const tree = { ...basicTree, '/other': [] }
    const api = stubApi(tree, (_workspaceID, dirPath) => {
      listed.push(dirPath)
      return Promise.resolve(listResultFor(tree, dirPath))
    })
    api.files.pathKind = () => new Promise((resolve) => (answer = resolve))
    const view = await mount(api, {}, { id: 'w1' })
    clickName(view, '/root/a.txt')
    view.show(workspace({ id: 'w2', path: '/other' }))
    await tick()
    listed.length = 0

    answer!('missing')
    await tick()
    expect(listed).toEqual([])

    view.show(workspace({ id: 'w1' }))
    await tick()
    listed.length = 0
    clickName(view, '/root/a.txt')
    answer!('missing')
    await tick()
    expect(listed).toContain('/root')
  })
})

describe('FileTreeView tree-change signal', () => {
  it('rebuilds from the root on a treeChanged signal, keeping the expansion set', async () => {
    const tree = structuredClone(basicTree)
    const view = await mount(stubApi(tree))
    clickTwisty(view, '/root/src')

    ;(tree['/root/src'] as DirectoryEntry[]).push({ path: '/root/src/new.ts', name: 'new.ts', isDirectory: false })
    treeChanged()
    await tick()

    expect(rowFor(view, '/root/src')!.getAttribute('aria-expanded')).toBe('true')
    expect(rowFor(view, '/root/src/new.ts')).not.toBeNull()
  })

  it('ignores a signal for another workspace or one with treeChanged false, even when the tree actually changed', async () => {
    const tree = structuredClone(basicTree)
    const view = await mount(stubApi(tree))

    ;(tree['/root'] as DirectoryEntry[]).push({ path: '/root/new.txt', name: 'new.txt', isDirectory: false })
    treeChanged('other-workspace')
    fireChanged('a', { paths: ['/root/a.txt'], treeChanged: false, statusChanged: true, refsChanged: false })
    await tick()
    expect(rowFor(view, '/root/new.txt')).toBeNull()

    treeChanged()
    await tick()
    expect(rowFor(view, '/root/new.txt')).not.toBeNull()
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
    await mount(stubApi({}, list))

    settle('/root', 0, dirs)
    await tick() // peeks both directories: the stale loads

    treeChanged() // clears the cache and the pending set
    settle('/root', 1, dirs)
    await tick() // peeks both again: the fresh loads, which now own both pending slots

    settle('/root/src', 0, []) // the stale peek of src lands last, after its own replacement started
    await tick()
    settle('/root/lib', 1, []) // any later render is the moment a freed slot would be re-filled
    await tick()

    expect(calls.filter((path) => path === '/root/src')).toHaveLength(2)
  })

  it('lets a fresh reload win over a stale in-flight one from before a tree-change signal', async () => {
    const resolvers: Array<(result: ListResult) => void> = []
    const list = (_workspaceID: string, dirPath: string): Promise<ListResult> => {
      if (dirPath !== '/root') return Promise.resolve(listResultFor(basicTree, dirPath))
      return new Promise((resolve) => resolvers.push(resolve))
    }
    const view = await mount(stubApi(basicTree, list)) // starts the stale root load

    treeChanged() // starts the fresh root load
    expect(resolvers).toHaveLength(2)

    // The fresh load settles first; the stale one, issued before the signal, lands after it.
    resolvers[1]!({ kind: 'ok', entries: [{ path: '/root/NEW.txt', name: 'NEW.txt', isDirectory: false }] })
    await tick()
    resolvers[0]!({ kind: 'ok', entries: [{ path: '/root/OLD.txt', name: 'OLD.txt', isDirectory: false }] })
    await tick()

    expect(rowFor(view, '/root/NEW.txt')).not.toBeNull()
    expect(rowFor(view, '/root/OLD.txt')).toBeNull()
  })
})

describe('FileTreeView create', () => {
  it("targets a directory row's own path, a file row's parent, and the root from the background menu", async () => {
    const view = await mount()

    rowMenu(view, '/root/src', 'New File…')
    commitPrompt('untitled.ts')
    await tick()
    expect(createCalls.at(-1)).toEqual(['a', '/root/src', 'file', 'untitled.ts'])

    rowMenu(view, '/root/a.txt', 'New Folder…')
    commitPrompt('newdir')
    await tick()
    expect(createCalls.at(-1)).toEqual(['a', '/root', 'folder', 'newdir'])

    view.el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }))
    expect(queryAllByRole(document.body, 'menuitem').map((item) => item.textContent)).toEqual(['New File…', 'New Folder…', 'Refresh'])
    clickMenuItem('New File…')
    commitPrompt('top-level.txt')
    await tick()
    expect(createCalls.at(-1)).toEqual(['a', '/root', 'file', 'top-level.txt'])
  })

  it('on success, expands the target directory and opens a new file (but not a new folder) in the preview tab', async () => {
    const onOpen = vi.fn()
    const view = await mount(undefined, { onOpen })

    rowMenu(view, '/root/src', 'New File…')
    commitPrompt('new.txt')
    await tick()
    expect(onOpen.mock.calls).toEqual([['/root/src/new.txt']])
    expect(rowFor(view, '/root/src')!.getAttribute('aria-expanded')).toBe('true')

    rowMenu(view, '/root/empty', 'New Folder…')
    commitPrompt('nested')
    await tick()
    expect(onOpen).toHaveBeenCalledTimes(1)
  })

  // `generation` also advances on every watcher-driven rebuild, and the watcher's real debounce is
  // 200ms — well inside the round trip of an ordinary create.
  it('does not drop the outcome when a watcher signal bumps the generation mid-operation', async () => {
    let resolveCreate: ((outcome: CreateOutcome) => void) | undefined
    const create = (): Promise<CreateOutcome> => new Promise((resolve) => (resolveCreate = resolve))
    const onOpen = vi.fn()
    const view = await mount(stubApi(basicTree, undefined, { create }), { onOpen })

    rowMenu(view, '/root/a.txt', 'New File…')
    commitPrompt('new.txt')
    await tick()
    treeChanged()
    await tick()

    resolveCreate?.({ kind: 'created', path: '/root/new.txt' })
    await tick()

    expect(onOpen).toHaveBeenCalledWith('/root/new.txt')
  })

  it.each([
    { label: 'New File…', calls: createCalls },
    { label: 'Rename…', calls: renameCalls },
  ])('$label blocks Return on an invalid name, inline, instead of committing and failing after the fact', async ({ label, calls }) => {
    const view = await mount()
    rowMenu(view, '/root/a.txt', label)
    commitPrompt('a/b')
    await tick()

    expect(calls).toEqual([])
    expect(getByRole(document.body, 'alert').textContent).toBe('A name can’t contain “/”.')
  })
})

describe('FileTreeView rename', () => {
  it('seeds the prompt with the current basename', async () => {
    const view = await mount()
    rowMenu(view, '/root/a.txt', 'Rename…')
    expect((getByRole(document.body, 'textbox') as HTMLInputElement).value).toBe('a.txt')
  })

  it('refuses a rename with the exact message when an open tab under the path is dirty, and never calls the bridge', async () => {
    const view = await mount(undefined, { hasUnsavedEditsUnder: (path) => path === '/root/a.txt' })

    rowMenu(view, '/root/a.txt', 'Rename…')
    commitPrompt('b.txt')
    await tick()

    expect(renameCalls).toEqual([])
    expectFailure(view, 'Save your changes to “a.txt” before renaming it.')
  })

  it.each([
    // A `path` that differs from the source, so closing the new path reads differently from the old.
    { name: 'renamed closes tabs at and under the OLD path, not the new one', outcome: { kind: 'renamed', path: '/root/elsewhere/b.txt' }, closed: ['/root/a.txt'] },
    { name: 'unchanged closes no tabs and shows no alert', outcome: { kind: 'unchanged' }, closed: [] },
  ] as const)('$name', async ({ outcome, closed: expected }) => {
    const closed: string[] = []
    const view = await mount(stubApi(basicTree, undefined, { rename: () => Promise.resolve(outcome) }), { closeTabsUnder: (path) => closed.push(path) })

    rowMenu(view, '/root/a.txt', 'Rename…')
    commitPrompt('b.txt')
    await tick()

    expect(renameCalls).toEqual([['a', '/root/a.txt', 'b.txt']])
    expect(closed).toEqual(expected)
    expect(queryByRole(view.el, 'alertdialog')).toBeNull()
  })
})

describe('FileTreeView drag and drop', () => {
  it("dragstart sets FILE_DRAG_TYPE to the row's path", async () => {
    const view = await mount()

    const store: Record<string, string> = {}
    const transfer = fakeTransfer([], store)
    rowFor(view, '/root/a.txt')!.dispatchEvent(dragEvent('dragstart', transfer))
    expect(store[FILE_DRAG_TYPE]).toBe('/root/a.txt')
    expect(transfer.effectAllowed).toBe('move')
  })

  it('accepts and lights a folder row, and only that row, for a Steward drag but not a Finder drag', async () => {
    const view = await mount()

    const finder = dragEvent('dragover', fakeTransfer(['Files']))
    rowFor(view, '/root/src')!.dispatchEvent(finder)
    expect(finder.defaultPrevented).toBe(false)
    expect(rowFor(view, '/root/src')!.classList.contains('file-row--drop-target')).toBe(false)

    const transfer = fakeTransfer([FILE_DRAG_TYPE])
    const own = dragEvent('dragover', transfer)
    rowFor(view, '/root/src')!.dispatchEvent(own)
    expect(own.defaultPrevented).toBe(true)
    expect(transfer.dropEffect).toBe('move')
    expect(rowFor(view, '/root/src')!.classList.contains('file-row--drop-target')).toBe(true)
    // The row's own stopPropagation keeps this from also lighting the tree's root drop zone.
    expect(view.el.classList.contains('file-tree--drop-target')).toBe(false)
  })

  it.each([
    { name: "a file row moves into that file's parent", target: (view: FileTreeView) => rowFor(view, '/root/a.txt')! },
    { name: 'the list background moves into the workspace root', target: (view: FileTreeView) => view.el },
  ])('a drop on $name', async ({ target }) => {
    const view = await mount()
    drop(target(view), '/root/src/index.ts')
    await tick()
    expect(moveCalls).toEqual([['a', '/root/src/index.ts', '/root']])
  })

  it('a drop with no FILE_DRAG_TYPE payload still calls preventDefault, so the browser takes no default action', async () => {
    const view = await mount()

    const event = dragEvent('drop', fakeTransfer([]))
    view.el.dispatchEvent(event)
    await tick()

    expect(event.defaultPrevented).toBe(true)
    expect(moveCalls).toEqual([])
  })

  it('dragleave to a row still inside the list keeps the root drop-target lit', async () => {
    const view = await mount()

    view.el.dispatchEvent(dragEvent('dragover', fakeTransfer([FILE_DRAG_TYPE])))
    expect(view.el.classList.contains('file-tree--drop-target')).toBe(true)

    const leave = dragEvent('dragleave', fakeTransfer([FILE_DRAG_TYPE]))
    Object.defineProperty(leave, 'relatedTarget', { value: rowFor(view, '/root/a.txt') })
    view.el.dispatchEvent(leave)
    expect(view.el.classList.contains('file-tree--drop-target')).toBe(true)

    const leaveOut = dragEvent('dragleave', fakeTransfer([FILE_DRAG_TYPE]))
    Object.defineProperty(leaveOut, 'relatedTarget', { value: document.body })
    view.el.dispatchEvent(leaveOut)
    expect(view.el.classList.contains('file-tree--drop-target')).toBe(false)
  })

  it('a drop whose source is outside the root calls files.move not at all and shows no alert', async () => {
    const view = await mount()
    drop(rowFor(view, '/root/a.txt')!, '/elsewhere/x.txt')
    await tick()
    expect(moveCalls).toEqual([])
    expect(queryByRole(view.el, 'alertdialog')).toBeNull()
  })

  it('a drop whose source has unsaved edits shows the alert and calls files.move not at all', async () => {
    const view = await mount(undefined, { hasUnsavedEditsUnder: (path) => path === '/root/src/index.ts' })
    drop(rowFor(view, '/root/a.txt')!, '/root/src/index.ts')
    await tick()
    expect(moveCalls).toEqual([])
    expectFailure(view, 'Save your changes to “index.ts” before moving it.')
  })

  it('a "moved" result expands the destination, closes tabs under the source, and drops its selection', async () => {
    const closed: string[] = []
    const view = await mount(undefined, { closeTabsUnder: (path) => closed.push(path) })
    view.reveal('/root/a.txt')
    expect(selected(view)).toEqual(['/root/a.txt'])

    drop(rowFor(view, '/root/src')!, '/root/a.txt')
    await tick()

    expect(moveCalls).toEqual([['a', '/root/a.txt', '/root/src']])
    expect(closed).toEqual(['/root/a.txt'])
    expect(rowFor(view, '/root/src/index.ts')).not.toBeNull()
    // The fixture still lists the old path, so a stale selection would light that row up again.
    treeChanged()
    await tick()
    expect(selected(view)).toEqual([])
  })
})

describe('FileTreeView trash', () => {
  // A plain file is the row that tells `isDirectory && !isSymlink` from plain `!isSymlink`.
  it.each([
    { name: 'a real directory', entry: { path: '/root/src', name: 'src', isDirectory: true }, message: '“src” and everything inside it will be moved to the Trash. You can restore it from there.' },
    { name: 'a symlink to a directory', entry: { path: '/root/src', name: 'src', isDirectory: true, isSymlink: true }, message: '“src” will be moved to the Trash. You can restore it from there.' },
    { name: 'a plain file', entry: { path: '/root/src', name: 'src', isDirectory: false }, message: '“src” will be moved to the Trash. You can restore it from there.' },
  ])('confirms first, with the right wording for $name', async ({ entry, message }) => {
    const view = await mount(stubApi({ '/root': [entry], '/root/src': [] }))

    rowMenu(view, '/root/src', 'Move to Trash')
    expect(nameOf(alertOf(view))).toBe('Move “src” to the Trash?')
    expect(queryByText(alertOf(view), message)).not.toBeNull()
    expect(trashCalls).toEqual([])
  })

  it.each([
    { name: 'the Cancel button', cancel: (view: FileTreeView) => dismissAlert(view, 'Cancel') },
    { name: 'Escape', cancel: () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) },
  ])('$name dismisses the confirmation without trashing or closing tabs', async ({ cancel }) => {
    const closed: string[] = []
    const view = await mount(undefined, { closeTabsUnder: (path) => closed.push(path) })

    rowMenu(view, '/root/a.txt', 'Move to Trash')
    // happy-dom loads no CSS, so this class is the only sign the button is drawn as destructive.
    expect(getByRole(alertOf(view), 'button', { name: 'Move to Trash' }).classList.contains('viewer-alert__button--destructive')).toBe(true)
    cancel(view)

    expect(queryByRole(view.el, 'alertdialog')).toBeNull()
    expect(trashCalls).toEqual([])
    expect(closed).toEqual([])
  })

  it('on confirm, calls trash and closes tabs at and under the path', async () => {
    const closed: string[] = []
    const view = await mount(undefined, { closeTabsUnder: (path) => closed.push(path) })

    rowMenu(view, '/root/a.txt', 'Move to Trash')
    dismissAlert(view, 'Move to Trash')
    await tick()

    expect(trashCalls).toEqual([['a', '/root/a.txt']])
    expect(closed).toEqual(['/root/a.txt'])
  })
})

describe('FileTreeView operation failures', () => {
  it.each([
    {
      name: 'create',
      ops: { create: () => Promise.resolve({ kind: 'failed', message: '“new.txt” already exists in this folder.' }) },
      act: (view: FileTreeView) => {
        rowMenu(view, '/root/a.txt', 'New File…')
        commitPrompt('new.txt')
      },
      message: '“new.txt” already exists in this folder.',
    },
    {
      name: 'rename',
      ops: { rename: () => Promise.resolve({ kind: 'failed', message: '“b.txt” already exists.' }) },
      act: (view: FileTreeView) => {
        rowMenu(view, '/root/a.txt', 'Rename…')
        commitPrompt('b.txt')
      },
      message: '“b.txt” already exists.',
    },
    {
      name: 'move',
      ops: { move: () => Promise.resolve({ kind: 'failed', message: '“a.txt” already exists in “src”.' }) },
      act: (view: FileTreeView) => drop(rowFor(view, '/root/src')!, '/root/a.txt'),
      message: '“a.txt” already exists in “src”.',
    },
    {
      name: 'trash',
      ops: { trash: () => Promise.resolve('Couldn’t move a.txt to the Trash: permission denied') },
      act: (view: FileTreeView) => {
        rowMenu(view, '/root/a.txt', 'Move to Trash')
        dismissAlert(view, 'Move to Trash')
      },
      message: 'Couldn’t move a.txt to the Trash: permission denied',
    },
  ] satisfies ReadonlyArray<{ name: string; ops: FileOps; act: (view: FileTreeView) => void; message: string }>)(
    'surfaces a $name failure in the tree\'s own "Operation Failed" alert',
    async ({ ops, act, message }) => {
      const view = await mount(stubApi(basicTree, undefined, ops))
      act(view)
      await tick()
      expectFailure(view, message)
    },
  )
})
