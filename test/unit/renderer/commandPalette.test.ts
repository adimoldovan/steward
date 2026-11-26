import { afterEach, describe, expect, it, vi } from 'vitest'
import { openCommandPalette } from '../../../src/renderer/commandPalette.ts'
import type { PaletteFileMatch } from '../../../src/shared/commandPalette.ts'
import type { StewardApi } from '../../../src/preload/preload.ts'
import { sessionKey } from '../../../src/shared/session.ts'
import type { Workspace, WorkspaceCommand } from '../../../src/shared/workspace.ts'

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function workspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: 'ws-1',
    name: 'steward',
    path: '/Users/me/code/steward',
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

function command(name: string, body: string, shortcut: string | null = null): WorkspaceCommand {
  return { name, command: body, shortcut }
}

interface Harness {
  writes: Array<{ key: string; data: string }>
  /** Every `workspaceID` `files.enumerate` was called with, in order. */
  enumerateCalls: string[]
  files: PaletteFileMatch[]
}

let harness: Harness

function stubApi(): StewardApi {
  harness = { writes: [], enumerateCalls: [], files: [] }
  return {
    versions: { electron: '1', node: '1', chrome: '1' },
    home: '/Users/test',
    dialog: {
      chooseFolder: () => Promise.resolve(null),
      chooseTextFile: () => Promise.resolve(null),
    },
    workspaces: {
      read: () => Promise.resolve({ ok: true as const, workspaces: [] }),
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
      mutate: () => Promise.resolve({ outcome: 'written' as const }),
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
      write: (key, data) => harness.writes.push({ key, data }),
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
      enumerate: (workspaceID) => {
        harness.enumerateCalls.push(workspaceID)
        return Promise.resolve(harness.files)
      },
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

function rowTitles(): string[] {
  return [...document.querySelectorAll('.command-palette__row-title')].map((el) => el.textContent ?? '')
}

function headers(): string[] {
  return [...document.querySelectorAll('.command-palette__header')].map((el) => el.textContent ?? '')
}

function paletteRows(): HTMLElement[] {
  return [...document.querySelectorAll('.command-palette__row')] as HTMLElement[]
}

function selectedIndex(): number {
  return paletteRows().findIndex((el) => el.classList.contains('command-palette__row--selected'))
}

function field(): HTMLInputElement {
  return document.querySelector('.command-palette__field')!
}

function press(key: string): void {
  field().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
}

function type(text: string): void {
  field().value = text
  field().dispatchEvent(new Event('input', { bubbles: true }))
}

afterEach(() => {
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

describe('openCommandPalette', () => {
  it('opens on the full command list, in input order, with no files and row 0 highlighted', async () => {
    vi.stubGlobal('steward', stubApi())
    harness.files = [{ path: '/repo/Main.swift', relativePath: 'Main.swift' }]
    const ws = workspace({ commands: [command('test', 'swift test'), command('build', 'make build')] })

    openCommandPalette(ws, { onOpenFile: () => {}, onClose: () => {} })
    await tick()

    expect(headers()).toEqual(['Commands'])
    expect(rowTitles()).toEqual(['test', 'build'])
    expect(selectedIndex()).toBe(0)
  })

  it('enumerates files once per opening and only re-filters the cached list on each keystroke', async () => {
    vi.stubGlobal('steward', stubApi())
    harness.files = [
      { path: '/repo/Main.swift', relativePath: 'Main.swift' },
      { path: '/repo/other.txt', relativePath: 'other.txt' },
    ]
    const ws = workspace({ commands: [command('build', 'make build')] })

    openCommandPalette(ws, { onOpenFile: () => {}, onClose: () => {} })
    await tick()

    type('m')
    type('ma')
    type('mai')
    await tick()

    // Once, and for this workspace — not, say, an empty id a stub would silently accept.
    expect(harness.enumerateCalls).toEqual([ws.id])
    expect(rowTitles()).toEqual(['Main.swift'])
  })

  it('lists commands before files, each under its own header', async () => {
    vi.stubGlobal('steward', stubApi())
    harness.files = [{ path: '/repo/build.sh', relativePath: 'build.sh' }]
    const ws = workspace({ commands: [command('build', 'make build')] })

    openCommandPalette(ws, { onOpenFile: () => {}, onClose: () => {} })
    await tick()
    type('build')
    await tick()

    expect(headers()).toEqual(['Commands', 'Files'])
    expect(rowTitles()).toEqual(['build', 'build.sh'])
  })

  it('clamps the highlight at both ends instead of wrapping', async () => {
    vi.stubGlobal('steward', stubApi())
    const ws = workspace({ commands: [command('a', 'echo a'), command('b', 'echo b')] })

    openCommandPalette(ws, { onOpenFile: () => {}, onClose: () => {} })
    await tick()

    press('ArrowUp')
    expect(selectedIndex()).toBe(0)

    press('ArrowDown')
    expect(selectedIndex()).toBe(1)
    press('ArrowDown')
    expect(selectedIndex()).toBe(1)
  })

  // Hovering used to call the same full `render()` a keystroke does, rebuilding
  // every row element on each mouse move across the list. Pinning it against DOM node identity,
  // not just `selectedIndex()`, is the point — a regressed hover handler could still move the
  // class to the right row while replacing every element to do it.
  it('hovering a row toggles the selected class on the existing elements, without rebuilding the list', async () => {
    vi.stubGlobal('steward', stubApi())
    const ws = workspace({ commands: [command('a', 'echo a'), command('b', 'echo b')] })

    openCommandPalette(ws, { onOpenFile: () => {}, onClose: () => {} })
    await tick()
    const before = paletteRows()
    expect(selectedIndex()).toBe(0)

    before[1]!.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }))

    expect(selectedIndex()).toBe(1)
    const after = paletteRows()
    expect(after[0]).toBe(before[0])
    expect(after[1]).toBe(before[1])

    // The point of hover-to-select, not just hover-to-highlight: Enter must run the hovered row.
    press('Enter')
    expect(harness.writes).toEqual([{ key: sessionKey('ws-1', 'shell'), data: '( cd \'/Users/me/code/steward\' && echo b )\n' }])
  })

  it('resets the highlight to row 0 on every keystroke, not just when the palette opens', async () => {
    vi.stubGlobal('steward', stubApi())
    const ws = workspace({ commands: [command('alpha', 'echo a'), command('beta', 'echo b')] })

    openCommandPalette(ws, { onOpenFile: () => {}, onClose: () => {} })
    await tick()

    press('ArrowDown')
    expect(selectedIndex()).toBe(1)

    // Narrows the rows from two to one — a stale highlight (still 1) would point past the new
    // list's only row and Enter would run nothing, or the wrong command once more rows come back.
    type('beta')
    expect(rowTitles()).toEqual(['beta'])
    expect(selectedIndex()).toBe(0)
  })

  it('runs the highlighted command in the shell pane as a cd-scoped line, then closes', async () => {
    vi.stubGlobal('steward', stubApi())
    const ws = workspace({ id: 'ws-9', path: "/Users/me/o'brien", commands: [command('build', 'make build')] })
    const onClose = vi.fn()

    openCommandPalette(ws, { onOpenFile: () => {}, onClose })
    await tick()
    press('Enter')

    expect(harness.writes).toEqual([
      { key: sessionKey('ws-9', 'shell'), data: "( cd '/Users/me/o'\\''brien' && make build )\n" },
    ])
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(document.querySelector('.command-palette')).toBeNull()
  })

  it('routes a remote workspace command to its translated VM root', async () => {
    vi.stubGlobal('steward', stubApi())
    const ws = workspace({
      remoteCommand: 'orb -m dev-vm',
      path: '/Users/me/OrbStack/dev-vm/srv/app',
      commands: [command('build', 'make build')],
    })

    openCommandPalette(ws, { onOpenFile: () => {}, onClose: () => {} })
    await tick()
    press('Enter')

    expect(harness.writes).toEqual([{ key: sessionKey('ws-1', 'shell'), data: "( cd '/srv/app' && make build )\n" }])
  })

  it('opens and pins the highlighted file, the same as the browser double-click, then closes', async () => {
    vi.stubGlobal('steward', stubApi())
    harness.files = [{ path: '/repo/notes.txt', relativePath: 'notes.txt' }]
    const ws = workspace({ commands: [] })
    const onOpenFile = vi.fn()
    const onClose = vi.fn()

    openCommandPalette(ws, { onOpenFile, onClose })
    await tick()
    type('notes')
    await tick()
    press('Enter')

    expect(onOpenFile).toHaveBeenCalledWith('/repo/notes.txt')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('does nothing on Enter when there are no rows', async () => {
    vi.stubGlobal('steward', stubApi())
    const ws = workspace({ commands: [] })
    const onOpenFile = vi.fn()
    const onClose = vi.fn()

    openCommandPalette(ws, { onOpenFile, onClose })
    await tick()
    type('nothing matches this')
    await tick()
    press('Enter')

    expect(onOpenFile).not.toHaveBeenCalled()
    expect(harness.writes).toEqual([])
    expect(onClose).not.toHaveBeenCalled()
    expect(document.querySelector('.command-palette')).not.toBeNull()
  })

  it('closes on Escape and on an outside click, telling its owner each time', async () => {
    vi.stubGlobal('steward', stubApi())
    const onClose = vi.fn()
    openCommandPalette(workspace({ commands: [] }), { onOpenFile: () => {}, onClose })
    await tick()

    press('Escape')
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(document.querySelector('.command-palette')).toBeNull()

    openCommandPalette(workspace({ commands: [] }), { onOpenFile: () => {}, onClose })
    await tick()
    document.querySelector('.command-palette')!.dispatchEvent(new Event('mousedown', { bubbles: true }))
    expect(onClose).toHaveBeenCalledTimes(2)
    expect(document.querySelector('.command-palette')).toBeNull()
  })

  // MUTATION: binding Escape to the search field alone (as this used to) instead of the document
  // leaves this red — once focus leaves the field, Escape must still close the palette.
  it('closes on Escape even after focus has left the search field', async () => {
    vi.stubGlobal('steward', stubApi())
    const onClose = vi.fn()
    openCommandPalette(workspace({ commands: [] }), { onOpenFile: () => {}, onClose })
    await tick()
    field().blur()

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(document.querySelector('.command-palette')).toBeNull()
  })

  it('shows a command row its parsed shortcut', async () => {
    vi.stubGlobal('steward', stubApi())
    const ws = workspace({ commands: [command('build', 'make build', 'cmd+shift+b')] })

    openCommandPalette(ws, { onOpenFile: () => {}, onClose: () => {} })
    await tick()

    expect(document.querySelector('.command-palette__row-shortcut')?.textContent).toBe('⇧⌘B')
  })

  it('the returned closer is idempotent and callable directly, as the ⌘K toggle uses it', async () => {
    vi.stubGlobal('steward', stubApi())
    const onClose = vi.fn()
    const close = openCommandPalette(workspace({ commands: [] }), { onOpenFile: () => {}, onClose })
    await tick()

    close()
    close()

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(document.querySelector('.command-palette')).toBeNull()
  })
})
