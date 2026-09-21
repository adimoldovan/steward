import { afterEach, describe, expect, it, vi } from 'vitest'
import type { StewardXApi } from '../../../src/preload/preload.ts'
import { sessionKey } from '../../../src/shared/session.ts'
import type { Workspace, WorkspaceCommand } from '../../../src/shared/workspace.ts'

/**
 * Imports the real `main.ts` under a full `StewardXApi` stub and drives it through a real
 * `keydown` on `document` — the only way to prove the two rules that live *only* in that file's
 * own wiring: that its ⌘K listener uses `isBareCommandKeydown`
 * (not a bare `event.metaKey` check), and that `bindCommandShortcuts` is actually called, not
 * merely defined. `commandShortcuts.test.ts` proves both functions in isolation; this proves
 * `main.ts` wires them in.
 *
 * `main.ts` has top-level side effects (it builds the whole app on import), so every stub has to
 * be in place — and `#root` in the DOM — *before* the dynamic `import()` below runs; a static
 * top-level import would execute before this file's own setup code gets a chance to run at all.
 * `uiState.wordWrap` never resolves, which is what keeps `FileViewerView` from ever building a
 * live Monaco editor — happy-dom has no canvas for one (`editor.test.ts` notes the same ceiling).
 */

function workspace(commands: WorkspaceCommand[]): Workspace {
  return {
    id: 'ws-1',
    name: 'steward',
    path: '/code/steward',
    parentID: null,
    group: null,
    archivedAt: null,
    plainWorktree: false,
    claudeCommand: null,
    remoteCommand: null,
    ghCommand: null,
    browserURL: null,
    workStatus: null,
    autoPullOnActivate: null,
    issuesEnabled: null,
    issueSource: null,
    fizzyBoardID: null,
    pullRequestsEnabled: null,
    pullRequestsFilter: null,
    commands,
  }
}

interface Harness {
  writes: Array<{ key: string; data: string }>
  /** Every id `workspaces.activated` was called with — auto-pull's selection trigger. */
  activated: string[]
  /** `menu.on`'s registrations, so a test can fire a menu item the way the main process would. */
  menu: Map<string, (checked: boolean) => void>
  /** The two lifecycle handlers main.ts registers, so a test can ask them what main would. */
  lifecycle: {
    /** How many lifecycle handlers were registered when the renderer said it was ready, or null before it did. */
    readyAfter?: number | null
    dirtyDocuments?: Parameters<StewardXApi['lifecycle']['onDirtyDocuments']>[0]
    saveDocuments?: Parameters<StewardXApi['lifecycle']['onSaveDocuments']>[0]
  }
}

let harness: Harness

function stubApi(ws: Workspace): StewardXApi {
  harness = { writes: [], activated: [], menu: new Map(), lifecycle: {} }
  return {
    versions: { electron: '1', node: '1', chrome: '1' },
    home: '/Users/test',
    dialog: {
      chooseFolder: () => Promise.resolve(null),
      chooseTextFile: () => Promise.resolve(null),
    },
    workspaces: {
      read: () => Promise.resolve({ ok: true as const, workspaces: [ws] }),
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
      activated: (id) => harness.activated.push(id),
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
      // Never resolves: keeps `FileViewerView` from ever constructing a live Monaco editor.
      wordWrap: () => new Promise<boolean>(() => {}),
      setWordWrap: () => Promise.resolve(),
      fileTreeVisible: () => Promise.resolve(false),
      sidebarVisible: () => Promise.resolve(true),
      setSidebarVisible: () => Promise.resolve(),
      columnRatios: () => Promise.resolve(null),
      setColumnRatios: () => {},
      openFiles: () => Promise.resolve(null),
      setOpenFiles: () => {},
    },
    menu: {
      on: (channel, callback) => {
        harness.menu.set(channel, callback as (checked: boolean) => void)
        return () => harness.menu.delete(channel)
      },
    },
    terminals: {
      domRenderer: false,
      open: () => Promise.resolve(),
      attach: () => Promise.resolve({ buffered: '', alive: false }),
      detach: () => {},
      write: (key, data) => harness.writes.push({ key, data }),
      writeBinary: () => {},
      resize: () => {},
      restart: () => Promise.resolve(true),
      setForeground: () => {},
      stop: () => {},
      onData: () => () => {},
      onExit: () => () => {},
      state: () => Promise.resolve({ running: [], attention: [] }),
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
      openOnGitHub: () => {}, openPullRequest: () => {}, openURL: () => {}, openPreviewLink: () => {},
    },
    remoteLists: { issues: () => Promise.resolve({ status: 'ok' as const, items: [] }), issuesBrowseURL: () => Promise.resolve(null), pullRequests: () => Promise.resolve({ status: 'ok' as const, items: [] }), pullRequestsBrowseURL: () => Promise.resolve(null), searchPullRequests: () => Promise.resolve({ status: 'ok' as const, items: [] }), onRefresh: () => () => {} },
    linear: { keyStatus: () => Promise.resolve('notConfigured' as const), saveKey: () => Promise.resolve(false), lookUp: () => Promise.resolve(null) },
    lifecycle: {
      onDirtyDocuments: (cb) => ((harness.lifecycle.dirtyDocuments = cb), () => {}),
      onSaveDocuments: (cb) => ((harness.lifecycle.saveDocuments = cb), () => {}),
      ready: () => {
        harness.lifecycle.readyAfter = [harness.lifecycle.dirtyDocuments, harness.lifecycle.saveDocuments].filter(Boolean).length
      },
    },
    activity: {
      entries: () => Promise.resolve([]),
      onRefresh: () => () => {},
    },
  }
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function press(init: KeyboardEventInit): void {
  document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }))
}

async function boot(ws: Workspace): Promise<void> {
  document.body.innerHTML = '<div id="root"></div>'
  vi.stubGlobal('stewardx', stubApi(ws))
  vi.resetModules()
  await import('../../../src/renderer/main.ts')
  await tick()
  document.querySelector('.sidebar-row--workspace')!.dispatchEvent(new Event('click', { bubbles: true }))
  await tick()
}

afterEach(() => {
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

describe('main.ts wiring', () => {
  it('binds a workspace command shortcut for real, through bindCommandShortcuts', async () => {
    const ws = workspace([{ name: 'build', command: 'make build', shortcut: 'cmd+shift+b' }])
    await boot(ws)

    press({ key: 'B', code: 'KeyB', metaKey: true, shiftKey: true })

    expect(harness.writes).toEqual([{ key: sessionKey('ws-1', 'shell'), data: "( cd '/code/steward' && make build )\n" }])
  }, 20_000)

  // Auto-pull's selection trigger (f-103): nothing else in the renderer's selection path
  // reaches main, so a click that does not report the id leaves the whole feature with one trigger.
  it('reports the selected workspace to main as activated', async () => {
    await boot(workspace([]))

    expect(harness.activated).toEqual(['ws-1'])
  }, 20_000)

  // Without these two registrations main's quit guard gets no answer and asks "Quit anyway?".
  it('answers main’s lifecycle questions from the file viewer', async () => {
    await boot(workspace([]))

    expect(harness.lifecycle.dirtyDocuments?.(null)).toEqual([])
    expect(await harness.lifecycle.saveDocuments?.([])).toEqual({ cancelled: false, failed: [] })
  }, 20_000)

  // Main counts a renderer that has not said ready as holding nothing, so the signal must follow both handlers.
  it('tells main it is ready once both lifecycle handlers are registered', async () => {
    await boot(workspace([]))

    expect(harness.lifecycle.readyAfter).toBe(2)
  }, 20_000)

  // MUTATION: reverting the ⌘K listener to `!event.metaKey || event.key.toLowerCase() !== 'k'`
  // leaves this red — ⇧⌘K would open the palette *and* run the bound command.
  it('⇧⌘K runs its bound command and does not open the palette', async () => {
    const ws = workspace([{ name: 'shiftcmdk', command: 'echo shiftcmdk', shortcut: 'cmd+shift+k' }])
    await boot(ws)

    press({ key: 'K', code: 'KeyK', metaKey: true, shiftKey: true })

    expect(harness.writes).toEqual([{ key: sessionKey('ws-1', 'shell'), data: "( cd '/code/steward' && echo shiftcmdk )\n" }])
    expect(document.querySelector('.command-palette')).toBeNull()
  }, 20_000)

  // The archived modal is z-1100 and the sidebar's worktree alert is a full-screen scrim at
  // z-1300, so opening the modal under one would put it where the user cannot see it *and* register
  // its Escape handler last, swallowing the key the alert was waiting for. The menu item cannot be
  // disabled from here, so the click is refused instead.
  it('refuses View ▸ Show Archived Worktrees while another overlay is up, rather than mounting it under one', async () => {
    await boot(workspace([]))
    const showArchived = harness.menu.get('menu:showArchived')
    expect(showArchived, 'expected main.ts to bind menu:showArchived').toBeDefined()

    showArchived!(false)
    await tick()
    expect(document.querySelector('.archived-modal')).not.toBeNull()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await tick()
    expect(document.querySelector('.archived-modal')).toBeNull()

    // Now with an overlay already open: the palette stands in for the worktree alert, since both
    // register with the same owner and that registration is all the gate reads.
    press({ key: 'k', metaKey: true })
    await tick()
    expect(document.querySelector('.command-palette')).not.toBeNull()

    showArchived!(false)
    await tick()

    expect(document.querySelector('.archived-modal')).toBeNull()
    expect(document.querySelector('.command-palette')).not.toBeNull()
  }, 20_000)

  it('bare ⌘K still opens the palette', async () => {
    const ws = workspace([])
    await boot(ws)

    press({ key: 'k', metaKey: true })

    expect(document.querySelector('.command-palette')).not.toBeNull()
  }, 20_000)
})
