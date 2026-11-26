import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FileTreeView } from '../../../src/renderer/fileTree.ts'
import { COPY_RESET_MS, FILE_DRAG_TYPE } from '../../../src/renderer/fileTreeRows.ts'
import type { DirectoryEntry, ListResult, WatchSignal } from '../../../src/shared/fileSystem.ts'
import type { CreateOutcome, MoveOutcome, RenameOutcome } from '../../../src/shared/fileOperations.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'
import type { StewardApi } from '../../../src/preload/preload.ts'

/** Finds a `.file-tree-menu__item` by its exact label and clicks it — the menu is a flat list, so
 * a label is a stabler handle than a positional index once items reorder. */
function clickMenuItem(label: string): void {
  const items = [...document.body.querySelectorAll('.file-tree-menu__item')]
  const item = items.find((candidate) => candidate.textContent === label)
  if (item === undefined) throw new Error(`no menu item labelled "${label}" (has: ${items.map((i) => i.textContent).join(', ')})`)
  item.dispatchEvent(new MouseEvent('click', { bubbles: true }))
}

/** Types `value` into the open `openNamePrompt` field and commits it with Return. */
function commitPrompt(value: string): void {
  const input = document.body.querySelector('.name-prompt__field') as HTMLInputElement
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
}

function dismissAlert(view: FileTreeView, label: string): void {
  const buttons = [...view.el.querySelectorAll('.viewer-alert__button')]
  const button = buttons.find((candidate) => candidate.textContent === label)
  if (button === undefined) throw new Error(`no alert button labelled "${label}"`)
  button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
}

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

const watchCalls: string[] = []
const unwatchCalls: string[] = []
const revealCalls: Array<[string, string]> = []
const createCalls: Array<[string, string, 'file' | 'folder', string]> = []
const renameCalls: Array<[string, string, string]> = []
const moveCalls: Array<[string, string, string]> = []
const trashCalls: Array<[string, string]> = []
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

/** Overridable results for the three disk operations — defaults are the ordinary success shape. */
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
  return {
    versions: { electron: '1', node: '1', chrome: '1' },
    home: '/Users/test',
    dialog: {
      chooseFolder: () => Promise.resolve(null),
      chooseTextFile: () => Promise.resolve(null),
    },
    workspaces: {
      read: () => Promise.resolve({ ok: true, workspaces: [] }),
      gitRepos: () => Promise.resolve([]),
      logos: () => Promise.resolve({}),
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
      list: list ?? ((_workspaceID, dirPath) => Promise.resolve(listResultFor(tree, dirPath))),
      enumerate: () => Promise.resolve([]),
      read: () => Promise.resolve({ kind: 'denied' }),
      pathKind: () => Promise.resolve('file'),
      bytes: () => Promise.resolve(null),
      write: () => Promise.resolve({ outcome: 'denied' }),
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
  createCalls.length = 0
  renameCalls.length = 0
  moveCalls.length = 0
  trashCalls.length = 0
  changedHandlers = new Set()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function rowFor(view: FileTreeView, path: string): HTMLElement | null {
  return view.el.querySelector(`[data-path="${path}"]`)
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

describe('FileTreeView row rendering', () => {
  it('renders one row per entry, sorted directories-first, and indents children one step deeper', async () => {
    vi.stubGlobal('steward', stubApi(basicTree))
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
    vi.stubGlobal('steward', stubApi(basicTree))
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
    vi.stubGlobal('steward', stubApi(tree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace())
    await tick()

    expect(view.el.querySelector('.file-tree-message__title')?.textContent).toBe('Empty Folder')
    expect(view.el.querySelector('.file-row')).toBeNull()

    tree['/root'] = [{ path: '/root/a.txt', name: 'a.txt', isDirectory: false }]
    fireChanged('a', { paths: null, treeChanged: true, statusChanged: true, refsChanged: false })
    await tick()

    expect(view.el.querySelector('.file-tree-message')).toBeNull()
    expect(rowFor(view, '/root/a.txt')).not.toBeNull()

    view.dispose()
  })

  it('shows Folder Unavailable, with the root path, for a root that is missing or not a directory — distinct from an empty one', async () => {
    vi.stubGlobal('steward', stubApi({ '/dead-mount': 'unavailable' }))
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
    vi.stubGlobal('steward', stubApi(tree))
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
    vi.stubGlobal('steward', stubApi(basicTree))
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
    vi.stubGlobal('steward', stubApi({ ...basicTree, ...otherTree }))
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

describe('FileTreeView reveal', () => {
  const deepTree: Tree = {
    ...basicTree,
    '/root/src': [{ path: '/root/src/lib', name: 'lib', isDirectory: true }],
    '/root/src/lib': [{ path: '/root/src/lib/deep.ts', name: 'deep.ts', isDirectory: false }],
  }

  it('expands every folder above the file, then selects its row and scrolls it into view once it is drawn', async () => {
    vi.stubGlobal('steward', stubApi(deepTree))
    const scrolled: Element[] = []
    const scrollIntoView = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {
      scrolled.push(this)
    })
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace())
    await tick()
    expect(rowFor(view, '/root/src/lib/deep.ts')).toBeNull()

    view.reveal('/root/src/lib/deep.ts')
    await tick()

    const row = rowFor(view, '/root/src/lib/deep.ts')
    expect(row?.classList.contains('file-row--selected')).toBe(true)
    expect(view.el.querySelectorAll('.file-row--selected')).toHaveLength(1)
    expect(scrolled).toEqual([row])

    // A later render must not scroll the reader back to it.
    fireChanged('a', { paths: null, treeChanged: true, statusChanged: true, refsChanged: false })
    await tick()
    expect(rowFor(view, '/root/src/lib/deep.ts')?.classList.contains('file-row--selected')).toBe(true)
    expect(scrolled).toHaveLength(1)

    scrollIntoView.mockRestore()
    view.dispose()
  })

  it('forgets a scroll whose row never turns up, so the file appearing later does not jump the tree', async () => {
    const tree: Tree = { ...deepTree, '/root/src/lib': [] }
    vi.stubGlobal('steward', stubApi(tree))
    const scrollIntoView = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {})
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace())
    await tick()

    view.reveal('/root/src/lib/deep.ts')
    await tick()
    expect(rowFor(view, '/root/src/lib')).not.toBeNull()
    expect(scrollIntoView).not.toHaveBeenCalled()

    tree['/root/src/lib'] = [{ path: '/root/src/lib/deep.ts', name: 'deep.ts', isDirectory: false }]
    fireChanged('a', { paths: null, treeChanged: true, statusChanged: true, refsChanged: false })
    await tick()
    expect(rowFor(view, '/root/src/lib/deep.ts')).not.toBeNull()
    expect(scrollIntoView).not.toHaveBeenCalled()

    scrollIntoView.mockRestore()
    view.dispose()
  })

  it('drops the selection when the selected file is moved away', async () => {
    vi.stubGlobal('steward', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace())
    await tick()
    view.reveal('/root/a.txt')
    expect(rowFor(view, '/root/a.txt')?.classList.contains('file-row--selected')).toBe(true)

    rowFor(view, '/root/src')!.dispatchEvent(dragEvent('drop', fakeTransfer([FILE_DRAG_TYPE], { [FILE_DRAG_TYPE]: '/root/a.txt' })))
    await tick()
    expect(moveCalls).toEqual([['a', '/root/a.txt', '/root/src']])
    // The fixture still lists the old path, so a stale selection would light that row up again.
    fireChanged('a', { paths: null, treeChanged: true, statusChanged: true, refsChanged: false })
    await tick()
    expect(view.el.querySelector('.file-row--selected')).toBeNull()
    view.dispose()
  })

  it('moves the selection to a file the reader clicks, without rebuilding the row', async () => {
    vi.stubGlobal('steward', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace())
    await tick()
    view.reveal('/root/src/index.ts')
    await tick()

    const row = rowFor(view, '/root/a.txt')!
    row.querySelector('.file-row__main')!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
    expect(rowFor(view, '/root/a.txt')).toBe(row)
    expect(row.classList.contains('file-row--selected')).toBe(true)
    expect(rowFor(view, '/root/src/index.ts')?.classList.contains('file-row--selected')).toBe(false)
    view.dispose()
  })

  it('drops the selection on a switch to another workspace', async () => {
    vi.stubGlobal('steward', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace({ id: 'w1' }))
    await tick()
    view.reveal('/root/a.txt')
    expect(rowFor(view, '/root/a.txt')?.classList.contains('file-row--selected')).toBe(true)

    view.show(workspace({ id: 'w2' }))
    await tick()
    expect(rowFor(view, '/root/a.txt')).not.toBeNull()
    expect(view.el.querySelector('.file-row--selected')).toBeNull()
    view.dispose()
  })
})

describe('FileTreeView row identity', () => {
  it("keeps an unaffected row's own DOM element across a render triggered elsewhere, so a click sequence on it can't be interrupted mid-gesture", async () => {
    vi.stubGlobal('steward', stubApi(basicTree))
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
    vi.stubGlobal('steward', stubApi(basicTree))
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
    vi.stubGlobal('steward', stubApi(basicTree))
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
    vi.stubGlobal('steward', stubApi(basicTree))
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
    vi.stubGlobal('steward', stubApi(basicTree))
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
    vi.stubGlobal('steward', stubApi(basicTree))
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
  it("follows the Swift app's order — create, then rename/reveal, then copy, then trash — with separators between each group", async () => {
    vi.stubGlobal('steward', stubApi(basicTree))
    const copyToClipboard = vi.fn()
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {}, copyToClipboard })
    view.show(workspace())
    await tick()

    rowFor(view, '/root/a.txt')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    const menu = document.body.querySelector('.file-tree-menu')!
    const entries = [...menu.children].map((child) =>
      child.classList.contains('file-tree-menu__separator') ? 'separator' : child.textContent,
    )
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

    clickMenuItem('Copy Path')
    expect(copyToClipboard).toHaveBeenLastCalledWith('/root/a.txt')

    rowFor(view, '/root/a.txt')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    clickMenuItem('Copy Relative Path')
    expect(copyToClipboard).toHaveBeenLastCalledWith('a.txt')

    view.dispose()
  })

  it('copies the file name from Copy Name and closes the menu', async () => {
    vi.stubGlobal('steward', stubApi(basicTree))
    const copyToClipboard = vi.fn()
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {}, copyToClipboard })
    view.show(workspace())
    await tick()

    rowFor(view, '/root/a.txt')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    clickMenuItem('Copy Name')
    expect(copyToClipboard).toHaveBeenLastCalledWith('a.txt')
    expect(document.body.querySelector('.file-tree-menu')).toBeNull()

    view.dispose()
  })

  it("sends the workspace id and path through to the bridge's reveal call", async () => {
    vi.stubGlobal('steward', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace({ id: 'w1' }))
    await tick()

    rowFor(view, '/root/a.txt')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    clickMenuItem('Reveal in Finder')
    expect(revealCalls).toEqual([['w1', '/root/a.txt']])

    view.dispose()
  })

  it('closes a menu left open in one workspace when the view switches to another', async () => {
    vi.stubGlobal('steward', stubApi({ ...basicTree, '/other': [] }))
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
      vi.stubGlobal('steward', stubApi(basicTree))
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
    vi.stubGlobal('steward', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace({ id: 'w1' }))
    view.show(workspace({ id: 'w2' }))
    view.dispose()

    expect(watchCalls).toEqual([])
    expect(unwatchCalls).toEqual([])
  })
})

describe('FileTreeView refresh without a watcher signal', () => {
  /** basicTree with `a.txt` removed on disk, as a missed FSEvents event would leave it. */
  async function staleView(kind: 'file' | 'missing'): Promise<{ view: FileTreeView; tree: Tree }> {
    const tree = structuredClone(basicTree)
    const api = stubApi(tree)
    api.files.pathKind = () => Promise.resolve(kind)
    vi.stubGlobal('steward', api)
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace({ id: 'w1' }))
    await tick()
    const rootEntries = tree['/root']
    if (rootEntries !== undefined && rootEntries !== 'unavailable') {
      tree['/root'] = rootEntries.filter((entry) => entry.path !== '/root/a.txt')
    }
    expect(rowFor(view, '/root/a.txt')).not.toBeNull()
    return { view, tree }
  }

  it('re-lists when a clicked file is gone from disk', async () => {
    const { view } = await staleView('missing')
    rowFor(view, '/root/a.txt')!.querySelector('.file-row__main')!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
    await tick()

    expect(rowFor(view, '/root/a.txt')).toBeNull()
    view.dispose()
  })

  it('keeps the listing when the clicked file is still there', async () => {
    const { view } = await staleView('file')
    rowFor(view, '/root/a.txt')!.querySelector('.file-row__main')!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
    await tick()

    expect(rowFor(view, '/root/a.txt')).not.toBeNull()
    view.dispose()
  })

  it('keeps the old rows on screen while a refresh is listing', async () => {
    const tree = structuredClone(basicTree)
    let holding = false
    vi.stubGlobal(
      'steward',
      stubApi(tree, (_workspaceID, dirPath) =>
        holding ? new Promise<ListResult>(() => {}) : Promise.resolve(listResultFor(tree, dirPath)),
      ),
    )
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace({ id: 'w1' }))
    await tick()
    holding = true

    view.el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }))
    clickMenuItem('Refresh')
    await tick()

    expect(rowFor(view, '/root/a.txt')).not.toBeNull()
    view.dispose()
  })

  it('re-lists only the folders still on screen, not every folder ever listed', async () => {
    const tree: Tree = {
      ...structuredClone(basicTree),
      '/root/src': [{ path: '/root/src/lib', name: 'lib', isDirectory: true }],
      '/root/src/lib': [],
    }
    const listed: string[] = []
    vi.stubGlobal(
      'steward',
      stubApi(tree, (_workspaceID, dirPath) => {
        listed.push(dirPath)
        return Promise.resolve(listResultFor(tree, dirPath))
      }),
    )
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace({ id: 'w1' }))
    await tick()
    const twisty = (): Element => rowFor(view, '/root/src')!.querySelector('.file-row__twisty')!
    twisty().dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await tick()
    expect(listed).toContain('/root/src/lib')
    twisty().dispatchEvent(new MouseEvent('click', { bubbles: true }))
    listed.length = 0

    fireChanged('w1', { paths: null, treeChanged: true, statusChanged: false, refsChanged: false })
    await tick()

    expect(listed.toSorted()).toEqual(['/root', '/root/empty', '/root/src'])
    view.dispose()
  })

  it('drops a missing-file answer that lands after a switch to another workspace', async () => {
    const tree = { ...structuredClone(basicTree), '/other': [] }
    let answer: ((kind: 'missing') => void) | null = null
    const listed: string[] = []
    const api = stubApi(tree, (_workspaceID, dirPath) => {
      listed.push(dirPath)
      return Promise.resolve(listResultFor(tree, dirPath))
    })
    api.files.pathKind = () => new Promise((resolve) => (answer = resolve))
    vi.stubGlobal('steward', api)
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace({ id: 'w1' }))
    await tick()
    rowFor(view, '/root/a.txt')!.querySelector('.file-row__main')!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
    view.show(workspace({ id: 'w2', path: '/other' }))
    await tick()
    listed.length = 0

    answer!('missing')
    await tick()

    expect(listed).toEqual([])
    view.dispose()
  })

  it('re-lists from Refresh in both context menus', async () => {
    const { view, tree } = await staleView('file')
    rowFor(view, '/root/src')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    clickMenuItem('Refresh')
    await tick()
    expect(rowFor(view, '/root/a.txt')).toBeNull()

    const rootEntries = tree['/root']
    if (rootEntries !== undefined && rootEntries !== 'unavailable') {
      rootEntries.push({ path: '/root/new.txt', name: 'new.txt', isDirectory: false })
    }
    view.el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }))
    clickMenuItem('Refresh')
    await tick()
    expect(rowFor(view, '/root/new.txt')).not.toBeNull()
    view.dispose()
  })
})

describe('FileTreeView tree-change signal', () => {
  it('rebuilds from the root on a treeChanged signal, keeping the expansion set', async () => {
    const tree = structuredClone(basicTree)
    vi.stubGlobal('steward', stubApi(tree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace({ id: 'w1' }))
    await tick()
    rowFor(view, '/root/src')!.querySelector('.file-row__twisty')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(rowFor(view, '/root/src/index.ts')).not.toBeNull()

    const srcEntries = tree['/root/src']
    if (srcEntries !== undefined && srcEntries !== 'unavailable') {
      srcEntries.push({ path: '/root/src/new.ts', name: 'new.ts', isDirectory: false })
    }
    fireChanged('w1', { paths: null, treeChanged: true, statusChanged: true, refsChanged: false })
    await tick()

    expect(rowFor(view, '/root/src')!.querySelector('.codicon-chevron-down')).not.toBeNull()
    expect(rowFor(view, '/root/src/new.ts')).not.toBeNull()

    view.dispose()
  })

  it('ignores a signal for another workspace or one with treeChanged false, even when the underlying tree actually changed', async () => {
    const tree = structuredClone(basicTree)
    vi.stubGlobal('steward', stubApi(tree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace({ id: 'w1' }))
    await tick()

    tree['/root'] = [
      ...(tree['/root'] as DirectoryEntry[]),
      { path: '/root/new.txt', name: 'new.txt', isDirectory: false },
    ]
    fireChanged('other-workspace', { paths: null, treeChanged: true, statusChanged: true, refsChanged: false })
    fireChanged('w1', { paths: ['/root/a.txt'], treeChanged: false, statusChanged: true, refsChanged: false })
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
    vi.stubGlobal('steward', stubApi({}, list))

    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace({ id: 'w1' }))
    settle('/root', 0, dirs)
    await tick() // peeks both directories: the stale loads

    fireChanged('w1', { paths: null, treeChanged: true, statusChanged: true, refsChanged: false }) // clears the cache and the pending set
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
    vi.stubGlobal('steward', stubApi(basicTree, list))

    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace({ id: 'w1' })) // starts the stale root load

    fireChanged('w1', { paths: null, treeChanged: true, statusChanged: true, refsChanged: false }) // starts the fresh root load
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

describe('FileTreeView create at the root', () => {
  it('offers New File…/New Folder… targeting the root when the right-click lands on the background, not a row', async () => {
    vi.stubGlobal('steward', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace())
    await tick()

    view.el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }))
    const items = [...document.body.querySelectorAll('.file-tree-menu__item')].map((item) => item.textContent)
    expect(items).toEqual(['New File…', 'New Folder…', 'Refresh'])

    clickMenuItem('New File…')
    commitPrompt('top-level.txt')
    await tick()
    expect(createCalls.at(-1)).toEqual(['a', '/root', 'file', 'top-level.txt'])

    view.dispose()
  })

  it('does not open the root menu for a right-click that landed on a row', async () => {
    vi.stubGlobal('steward', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace())
    await tick()

    rowFor(view, '/root/a.txt')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    const items = [...document.body.querySelectorAll('.file-tree-menu__item')].map((item) => item.textContent)
    // The row's own nine-item menu, not the three-item root menu.
    expect(items).toContain('Move to Trash')
    expect(items).not.toEqual(['New File…', 'New Folder…', 'Refresh'])

    view.dispose()
  })
})

describe('FileTreeView create', () => {
  it("targets a directory row's own path, and a file row's parent", async () => {
    vi.stubGlobal('steward', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace())
    await tick()

    rowFor(view, '/root/src')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    clickMenuItem('New File…')
    commitPrompt('untitled.ts')
    await tick()
    expect(createCalls.at(-1)).toEqual(['a', '/root/src', 'file', 'untitled.ts'])

    rowFor(view, '/root/a.txt')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    clickMenuItem('New Folder…')
    commitPrompt('newdir')
    await tick()
    expect(createCalls.at(-1)).toEqual(['a', '/root', 'folder', 'newdir'])

    view.dispose()
  })

  it('on success, expands the target directory and opens a new file (but not a new folder) in the preview tab', async () => {
    vi.stubGlobal('steward', stubApi(basicTree))
    const onOpen = vi.fn()
    const view = new FileTreeView({ onOpen, onOpenPinned: () => {} })
    view.show(workspace())
    await tick()

    rowFor(view, '/root/empty')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    clickMenuItem('New File…')
    commitPrompt('new.txt')
    await tick()
    expect(onOpen).toHaveBeenCalledWith('/root/empty/new.txt')

    rowFor(view, '/root/empty')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    clickMenuItem('New Folder…')
    commitPrompt('nested')
    await tick()
    // Still only the one call, from the file above — a folder is revealed in place, never opened.
    expect(onOpen).toHaveBeenCalledTimes(1)

    view.dispose()
  })

  // `generation` also advances on every watcher-driven rebuild (`onFilesChanged`), and the
  // watcher's real debounce is 200ms — well inside the round trip of an ordinary create. A stray
  // signal landing mid-flight must not make the operation's own result vanish.
  it('does not drop the outcome when a watcher signal bumps the generation mid-operation', async () => {
    let resolveCreate: ((outcome: CreateOutcome) => void) | undefined
    const create = (): Promise<CreateOutcome> =>
      new Promise((resolve) => {
        resolveCreate = resolve
      })
    vi.stubGlobal('steward', stubApi(basicTree, undefined, { create }))
    const onOpen = vi.fn()
    const view = new FileTreeView({ onOpen, onOpenPinned: () => {} })
    view.show(workspace({ id: 'w1' }))
    await tick()

    rowFor(view, '/root/a.txt')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    clickMenuItem('New File…')
    commitPrompt('new.txt')
    await tick()

    // A tree-change signal lands while the create is still awaiting its bridge result.
    fireChanged('w1', { paths: null, treeChanged: true, statusChanged: true, refsChanged: false })
    await tick()

    resolveCreate?.({ kind: 'created', path: '/root/new.txt' })
    await tick()

    expect(onOpen).toHaveBeenCalledWith('/root/new.txt')

    view.dispose()
  })

  it('surfaces a create failure in the tree\'s own "Operation Failed" alert', async () => {
    vi.stubGlobal(
      'steward',
      stubApi(basicTree, undefined, {
        create: () => Promise.resolve({ kind: 'failed', message: '“new.txt” already exists in this folder.' }),
      }),
    )
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace())
    await tick()

    rowFor(view, '/root/a.txt')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    clickMenuItem('New File…')
    commitPrompt('new.txt')
    await tick()

    expect(view.el.querySelector('.viewer-alert__title')?.textContent).toBe('Operation Failed')
    expect(view.el.querySelector('.viewer-alert__message')?.textContent).toBe('“new.txt” already exists in this folder.')

    view.dispose()
  })

  it('blocks Return on an invalid name, inline, instead of committing and failing after the fact', async () => {
    vi.stubGlobal('steward', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace())
    await tick()

    rowFor(view, '/root/a.txt')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    clickMenuItem('New File…')
    commitPrompt('a/b')
    await tick()

    expect(createCalls).toEqual([])
    expect(document.body.querySelector('.name-prompt__error')?.textContent).toBe('A name can’t contain “/”.')

    view.dispose()
  })
})

describe('FileTreeView rename', () => {
  it('seeds the prompt with the current basename', async () => {
    vi.stubGlobal('steward', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace())
    await tick()

    rowFor(view, '/root/a.txt')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    clickMenuItem('Rename…')
    expect((document.body.querySelector('.name-prompt__field') as HTMLInputElement).value).toBe('a.txt')

    view.dispose()
  })

  // `beginCreate` wires `validate`; nothing pinned that `beginRename` does too.
  it('blocks Return on an invalid new name, inline, instead of committing and failing after the fact', async () => {
    vi.stubGlobal('steward', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace())
    await tick()

    rowFor(view, '/root/a.txt')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    clickMenuItem('Rename…')
    commitPrompt('a/b')
    await tick()

    expect(renameCalls).toEqual([])
    expect(document.body.querySelector('.name-prompt__error')?.textContent).toBe('A name can’t contain “/”.')

    view.dispose()
  })

  it('refuses a rename with the exact message when an open tab under the path is dirty, and never calls the bridge', async () => {
    vi.stubGlobal('steward', stubApi(basicTree))
    const view = new FileTreeView({
      onOpen: () => {},
      onOpenPinned: () => {},
      hasUnsavedEditsUnder: (path) => path === '/root/a.txt',
    })
    view.show(workspace())
    await tick()

    rowFor(view, '/root/a.txt')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    clickMenuItem('Rename…')
    commitPrompt('b.txt')
    await tick()

    expect(renameCalls).toEqual([])
    expect(view.el.querySelector('.viewer-alert__title')?.textContent).toBe('Operation Failed')
    expect(view.el.querySelector('.viewer-alert__message')?.textContent).toBe(
      'Save your changes to “a.txt” before renaming it.',
    )

    view.dispose()
  })

  it('on success, closes tabs at and under the OLD path — not the new one the bridge hands back', async () => {
    vi.stubGlobal(
      'steward',
      // A rename outcome whose `path` genuinely differs from the source, so a call with the new
      // path reads differently from a call with the old one — the default stub echoes the
      // input path, which can't tell the two apart.
      stubApi(basicTree, undefined, { rename: () => Promise.resolve({ kind: 'renamed', path: '/root/elsewhere/b.txt' }) }),
    )
    const closed: string[] = []
    const view = new FileTreeView({
      onOpen: () => {},
      onOpenPinned: () => {},
      closeTabsUnder: (path) => closed.push(path),
    })
    view.show(workspace())
    await tick()

    rowFor(view, '/root/a.txt')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    clickMenuItem('Rename…')
    commitPrompt('b.txt')
    await tick()

    expect(renameCalls).toEqual([['a', '/root/a.txt', 'b.txt']])
    expect(closed).toEqual(['/root/a.txt'])
    expect(closed).not.toContain('/root/elsewhere/b.txt')

    view.dispose()
  })

  it('an "unchanged" outcome closes no tabs and shows no alert', async () => {
    vi.stubGlobal(
      'steward',
      stubApi(basicTree, undefined, { rename: () => Promise.resolve({ kind: 'unchanged' }) }),
    )
    const closed: string[] = []
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {}, closeTabsUnder: (path) => closed.push(path) })
    view.show(workspace())
    await tick()

    rowFor(view, '/root/a.txt')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    clickMenuItem('Rename…')
    commitPrompt('a.txt')
    await tick()

    expect(closed).toEqual([])
    expect(view.el.querySelector('.viewer-alert')).toBeNull()

    view.dispose()
  })
})

describe('FileTreeView drag and drop', () => {
  it("dragstart sets FILE_DRAG_TYPE to the row's path", async () => {
    vi.stubGlobal('steward', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace())
    await tick()

    const store: Record<string, string> = {}
    const transfer = fakeTransfer([], store)
    rowFor(view, '/root/a.txt')!.dispatchEvent(dragEvent('dragstart', transfer))
    expect(store[FILE_DRAG_TYPE]).toBe('/root/a.txt')
    expect(transfer.effectAllowed).toBe('move')

    view.dispose()
  })

  it('dragover carrying FILE_DRAG_TYPE over a folder row calls preventDefault and lights that row, and only that row', async () => {
    vi.stubGlobal('steward', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace())
    await tick()

    const transfer = fakeTransfer([FILE_DRAG_TYPE])
    const event = dragEvent('dragover', transfer)
    rowFor(view, '/root/src')!.dispatchEvent(event)

    expect(event.defaultPrevented).toBe(true)
    expect(transfer.dropEffect).toBe('move')
    expect(rowFor(view, '/root/src')!.classList.contains('file-row--drop-target')).toBe(true)
    // The row's own stopPropagation is what keeps this from also lighting the tree's root drop
    // zone — the f-184 sympathy lighting we deliberately do not build.
    expect(view.el.classList.contains('file-tree--drop-target')).toBe(false)

    view.dispose()
  })

  it('dragover carrying only Files (a Finder drag) does not call preventDefault and lights nothing', async () => {
    vi.stubGlobal('steward', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace())
    await tick()

    const event = dragEvent('dragover', fakeTransfer(['Files']))
    rowFor(view, '/root/src')!.dispatchEvent(event)

    expect(event.defaultPrevented).toBe(false)
    expect(rowFor(view, '/root/src')!.classList.contains('file-row--drop-target')).toBe(false)

    view.dispose()
  })

  it("drop on a file row calls files.move with that file's parent directory", async () => {
    vi.stubGlobal('steward', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace())
    await tick()

    const store = { [FILE_DRAG_TYPE]: '/root/src/index.ts' }
    rowFor(view, '/root/a.txt')!.dispatchEvent(dragEvent('drop', fakeTransfer([FILE_DRAG_TYPE], store)))
    await tick()

    expect(moveCalls).toEqual([['a', '/root/src/index.ts', '/root']])

    view.dispose()
  })

  it('drop on the list background calls files.move with the workspace root', async () => {
    vi.stubGlobal('steward', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace())
    await tick()

    const store = { [FILE_DRAG_TYPE]: '/root/src/index.ts' }
    view.el.dispatchEvent(dragEvent('drop', fakeTransfer([FILE_DRAG_TYPE], store)))
    await tick()

    expect(moveCalls).toEqual([['a', '/root/src/index.ts', '/root']])

    view.dispose()
  })

  it('a drop with no FILE_DRAG_TYPE payload still calls preventDefault, so the browser takes no default action', async () => {
    vi.stubGlobal('steward', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace())
    await tick()

    const event = dragEvent('drop', fakeTransfer([]))
    view.el.dispatchEvent(event)
    await tick()

    expect(event.defaultPrevented).toBe(true)
    expect(moveCalls).toEqual([])

    view.dispose()
  })

  it('dragleave to a row still inside the list keeps the root drop-target lit', async () => {
    vi.stubGlobal('steward', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace())
    await tick()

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

    view.dispose()
  })

  it('a drop whose source is outside the root calls files.move not at all and shows no alert', async () => {
    vi.stubGlobal('steward', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace())
    await tick()

    const store = { [FILE_DRAG_TYPE]: '/elsewhere/x.txt' }
    rowFor(view, '/root/a.txt')!.dispatchEvent(dragEvent('drop', fakeTransfer([FILE_DRAG_TYPE], store)))
    await tick()

    expect(moveCalls).toEqual([])
    expect(view.el.querySelector('.viewer-alert')).toBeNull()

    view.dispose()
  })

  it('a drop whose source has unsaved edits shows the alert and calls files.move not at all', async () => {
    vi.stubGlobal('steward', stubApi(basicTree))
    const view = new FileTreeView({
      onOpen: () => {},
      onOpenPinned: () => {},
      hasUnsavedEditsUnder: (path) => path === '/root/src/index.ts',
    })
    view.show(workspace())
    await tick()

    const store = { [FILE_DRAG_TYPE]: '/root/src/index.ts' }
    rowFor(view, '/root/a.txt')!.dispatchEvent(dragEvent('drop', fakeTransfer([FILE_DRAG_TYPE], store)))
    await tick()

    expect(moveCalls).toEqual([])
    expect(view.el.querySelector('.viewer-alert__title')?.textContent).toBe('Operation Failed')
    expect(view.el.querySelector('.viewer-alert__message')?.textContent).toBe(
      'Save your changes to “index.ts” before moving it.',
    )

    view.dispose()
  })

  it('a "moved" result expands the destination and calls closeTabsUnder(source)', async () => {
    vi.stubGlobal(
      'steward',
      stubApi(basicTree, undefined, { move: () => Promise.resolve({ kind: 'moved', path: '/root/src/a.txt' }) }),
    )
    const closed: string[] = []
    const view = new FileTreeView({
      onOpen: () => {},
      onOpenPinned: () => {},
      closeTabsUnder: (path) => closed.push(path),
    })
    view.show(workspace())
    await tick()
    expect(rowFor(view, '/root/src/index.ts')).toBeNull()

    const store = { [FILE_DRAG_TYPE]: '/root/a.txt' }
    rowFor(view, '/root/src')!.dispatchEvent(dragEvent('drop', fakeTransfer([FILE_DRAG_TYPE], store)))
    await tick()

    expect(moveCalls).toEqual([['a', '/root/a.txt', '/root/src']])
    expect(closed).toEqual(['/root/a.txt'])
    expect(rowFor(view, '/root/src/index.ts')).not.toBeNull()

    view.dispose()
  })

  it('a "failed" result shows the "Operation Failed" alert', async () => {
    vi.stubGlobal(
      'steward',
      stubApi(basicTree, undefined, {
        move: () => Promise.resolve({ kind: 'failed', message: '“a.txt” already exists in “src”.' }),
      }),
    )
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace())
    await tick()

    const store = { [FILE_DRAG_TYPE]: '/root/a.txt' }
    rowFor(view, '/root/src')!.dispatchEvent(dragEvent('drop', fakeTransfer([FILE_DRAG_TYPE], store)))
    await tick()

    expect(view.el.querySelector('.viewer-alert__title')?.textContent).toBe('Operation Failed')
    expect(view.el.querySelector('.viewer-alert__message')?.textContent).toBe('“a.txt” already exists in “src”.')

    view.dispose()
  })
})

describe('FileTreeView trash', () => {
  it('confirms with subtree wording for a real directory, and calls neither trash nor closeTabsUnder on Cancel', async () => {
    const tree: Tree = {
      '/root': [{ path: '/root/src', name: 'src', isDirectory: true }],
      '/root/src': [],
    }
    vi.stubGlobal('steward', stubApi(tree))
    const closed: string[] = []
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {}, closeTabsUnder: (path) => closed.push(path) })
    view.show(workspace())
    await tick()

    rowFor(view, '/root/src')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    clickMenuItem('Move to Trash')
    expect(view.el.querySelector('.viewer-alert__title')?.textContent).toBe('Move “src” to the Trash?')
    expect(view.el.querySelector('.viewer-alert__message')?.textContent).toBe(
      '“src” and everything inside it will be moved to the Trash. You can restore it from there.',
    )
    // The destructive button, not merely a button labelled the same as the menu item.
    const trashButton = [...view.el.querySelectorAll('.viewer-alert__button')].find(
      (button) => button.textContent === 'Move to Trash',
    )
    expect(trashButton?.classList.contains('viewer-alert__button--destructive')).toBe(true)

    dismissAlert(view, 'Cancel')
    expect(trashCalls).toEqual([])
    expect(closed).toEqual([])

    view.dispose()
  })

  // MUTATION: no Escape handler (or one that doesn't check `kind === 'cancel'`) leaves this red —
  // matches `FileViewerView.onKeyDown`/`ChangedFilesView.onKeyDown`, and the Trash confirmation is
  // the one alert here that must never trap the user.
  it('cancels the trash confirmation on Escape, matching FileViewerView/ChangedFilesView', async () => {
    vi.stubGlobal('steward', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace())
    await tick()

    rowFor(view, '/root/a.txt')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    clickMenuItem('Move to Trash')
    expect(view.el.querySelector('.viewer-alert')).not.toBeNull()

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

    expect(view.el.querySelector('.viewer-alert')).toBeNull()
    expect(trashCalls).toEqual([])

    view.dispose()
  })

  it('drops the subtree wording for a symlink to a directory — trashing it removes only the link', async () => {
    const tree: Tree = {
      '/root': [{ path: '/root/link', name: 'link', isDirectory: true, isSymlink: true }],
      '/root/link': [],
    }
    vi.stubGlobal('steward', stubApi(tree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace())
    await tick()

    rowFor(view, '/root/link')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    clickMenuItem('Move to Trash')
    expect(view.el.querySelector('.viewer-alert__message')?.textContent).toBe(
      '“link” will be moved to the Trash. You can restore it from there.',
    )

    view.dispose()
  })

  // The two tests above (a real directory, a symlink to one) can't tell `entry.isDirectory &&
  // !entry.isSymlink` from plain `!entry.isSymlink` — both are directories. A plain file is the one
  // row that distinguishes them: `!entry.isSymlink` alone would announce it as having a subtree too.
  it('drops the subtree wording for a plain file', async () => {
    vi.stubGlobal('steward', stubApi(basicTree))
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace())
    await tick()

    rowFor(view, '/root/a.txt')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    clickMenuItem('Move to Trash')
    expect(view.el.querySelector('.viewer-alert__message')?.textContent).toBe(
      '“a.txt” will be moved to the Trash. You can restore it from there.',
    )

    view.dispose()
  })

  it('on confirm, calls trash and closes tabs at and under the path', async () => {
    vi.stubGlobal('steward', stubApi(basicTree))
    const closed: string[] = []
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {}, closeTabsUnder: (path) => closed.push(path) })
    view.show(workspace({ id: 'w1' }))
    await tick()

    rowFor(view, '/root/a.txt')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    clickMenuItem('Move to Trash')
    dismissAlert(view, 'Move to Trash')
    await tick()

    expect(trashCalls).toEqual([['w1', '/root/a.txt']])
    expect(closed).toEqual(['/root/a.txt'])

    view.dispose()
  })

  it('surfaces a trash failure in the "Operation Failed" alert', async () => {
    vi.stubGlobal(
      'steward',
      stubApi(basicTree, undefined, { trash: () => Promise.resolve('Couldn’t move a.txt to the Trash: permission denied') }),
    )
    const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
    view.show(workspace())
    await tick()

    rowFor(view, '/root/a.txt')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    clickMenuItem('Move to Trash')
    dismissAlert(view, 'Move to Trash')
    await tick()

    expect(view.el.querySelector('.viewer-alert__title')?.textContent).toBe('Operation Failed')
    expect(view.el.querySelector('.viewer-alert__message')?.textContent).toBe(
      'Couldn’t move a.txt to the Trash: permission denied',
    )

    view.dispose()
  })
})
