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
    parked: false,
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
  /** How many times Home's Add Workspace button asked main for the folder picker. */
  adds: number
  /** `menu.on`'s registrations, so a test can fire a menu item the way the main process would. */
  menu: Map<string, (checked: boolean) => void>
  /** Every command StewardX Settings committed. */
  claudeCommands: string[]
  startCommands: Array<{ issue: string; pullRequest: string }>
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
  harness = { writes: [], activated: [], adds: 0, menu: new Map(), claudeCommands: [], startCommands: [], lifecycle: {} }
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
      add: () => {
        harness.adds += 1
      },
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
      // Not `DEFAULT_CLAUDE_COMMAND`: the seeding test would read green off the fallback.
      startCommands: () => Promise.resolve({ issue: '/implement-and-review-fix-loop', pullRequest: '/read-only-review' }),
      setStartCommands: (commands) => {
        harness.startCommands.push(commands)
        return Promise.resolve()
      },
      defaultClaudeCommand: () => Promise.resolve('sv claude'),
      setDefaultClaudeCommand: (command: string) => {
        harness.claudeCommands.push(command)
        return Promise.resolve()
      },
      // Never resolves: keeps `FileViewerView` from ever constructing a live Monaco editor.
      wordWrap: () => new Promise<boolean>(() => {}),
      setWordWrap: () => Promise.resolve(),
      fileTreeVisible: () => Promise.resolve(false),
      setFileTreeVisible: () => Promise.resolve(),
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
      typed: () => {},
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

  // The archived list is a section of Home, so the menu item clears the selection to show it — but
  // not from under an open overlay, which would be left editing a workspace no longer on screen.
  it('View ▸ Show Archived Worktrees opens Home, and is refused while another overlay is up', async () => {
    await boot(workspace([]))
    const home = document.querySelector<HTMLElement>('.home-view')!
    const showArchived = harness.menu.get('menu:showArchived')
    expect(showArchived, 'expected main.ts to bind menu:showArchived').toBeDefined()
    expect(home.hidden).toBe(true)

    // The palette stands in for any overlay: all of them register with the same owner.
    press({ key: 'k', metaKey: true })
    await tick()
    expect(document.querySelector('.command-palette')).not.toBeNull()
    showArchived!(false)
    await tick()
    expect(home.hidden).toBe(true)

    press({ key: 'k', metaKey: true })
    await tick()
    expect(document.querySelector('.command-palette')).toBeNull()
    const read = vi.spyOn(window.stewardx.workspaces, 'read')
    showArchived!(false)
    await tick()

    expect(read, 'Home re-reads on show, so its retention captions are current').toHaveBeenCalled()
    expect(home.hidden).toBe(false)
    expect(home.querySelector('.archived-section')).not.toBeNull()
    expect(document.querySelector('.sidebar-row--selected')).toBeNull()

    read.mockClear()
    showArchived!(false)
    expect(read, 'and again when Home is already up').toHaveBeenCalled()
  }, 20_000)

  it("asks main for the folder picker from Home's Add Workspace button", async () => {
    await boot(workspace([]))

    document.querySelector('.home-view__add')!.dispatchEvent(new Event('click', { bubbles: true }))

    expect(harness.adds).toBe(1)
  }, 20_000)

  // The one wiring nothing else covers: main is what turns the menu item into a prompt, and the
  // prompt's text into the app-wide setting.
  it('commits StewardX Settings to the app-wide settings, seeded with the current ones', async () => {
    await boot(workspace([]))
    const openPrompt = harness.menu.get('menu:appSettings')
    expect(openPrompt, 'expected main.ts to bind menu:appSettings').toBeDefined()

    openPrompt!(false)
    await tick()
    const [claude, issue, pullRequest] = [...document.querySelectorAll<HTMLInputElement>('[aria-label="StewardX Settings"] input')]
    expect([claude?.value, issue?.value, pullRequest?.value]).toEqual(['sv claude', '/implement-and-review-fix-loop', '/read-only-review'])

    claude!.value = 'sv claude --model opus'
    issue!.value = '/fix'
    pullRequest!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await tick()

    expect(harness.claudeCommands).toEqual(['sv claude --model opus'])
    expect(harness.startCommands).toEqual([{ issue: '/fix', pullRequest: '/read-only-review' }])
    expect(document.querySelector('[aria-label="StewardX Settings"]')).toBeNull()
  }, 20_000)

  // The read is awaited, so the guard has to run again after it: two menu clicks in that window
  // would otherwise mount two prompts, and only the second could ever be closed.
  it('refuses to open its prompt over an overlay that appears while the setting is read', async () => {
    await boot(workspace([]))
    const openPrompt = harness.menu.get('menu:appSettings')!

    // Positive control: with nothing up, it opens.
    openPrompt(false)
    await tick()
    expect(document.querySelector('[aria-label="StewardX Settings"]')).not.toBeNull()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await tick()

    // An overlay opened *while* the setting is being read: the menu click lands first, the palette
    // second, and the guard that catches it is the one after the await.
    openPrompt(false)
    press({ key: 'k', metaKey: true })
    await tick()

    expect(document.querySelector('.command-palette')).not.toBeNull()
    expect(document.querySelector('[aria-label="StewardX Settings"]')).toBeNull()
  }, 20_000)

  // `overlay.ts`: a pairing it cannot order by z-index has to be closed where it is created, and
  // this prompt is the only overlay main.ts creates itself.
  it('closes its own prompt before File ▸ Workspace Settings… opens a sheet over it', async () => {
    await boot(workspace([]))

    harness.menu.get('menu:appSettings')!(false)
    await tick()
    expect(document.querySelector('[aria-label="StewardX Settings"]')).not.toBeNull()

    harness.menu.get('menu:openSettings')!(false)
    await tick()

    expect(document.querySelector('[aria-label="StewardX Settings"]')).toBeNull()
    expect(document.querySelector('[aria-label="Workspace Settings"]')).not.toBeNull()
  }, 20_000)

  // The sidebar's own prompt is closed rather than counted as an overlay in the way, as it was
  // before the prompts had a scrim.
  it('replaces the sidebar\'s own prompt with File ▸ Workspace Settings…', async () => {
    await boot(workspace([]))
    document.querySelector('.sidebar-row--workspace')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    const rename = [...document.querySelectorAll('.file-tree-menu__item')].find((item) => item.textContent === 'Rename…')
    rename!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await tick()
    expect(document.querySelector('.name-prompt')).not.toBeNull()

    harness.menu.get('menu:openSettings')!(false)
    await tick()

    expect(document.querySelector('.name-prompt')).toBeNull()
    expect(document.querySelector('.settings-prompt')).not.toBeNull()
  }, 20_000)

  // A prompt main.ts does not own (the palette here, a file-tree prompt in the app) stays up, and a
  // second scrim over it would close both on one click.
  it('refuses File ▸ Workspace Settings… over an overlay it does not own', async () => {
    await boot(workspace([]))
    press({ key: 'k', metaKey: true })
    await tick()
    expect(document.querySelector('.command-palette')).not.toBeNull()

    harness.menu.get('menu:openSettings')!(false)
    await tick()

    expect(document.querySelector('.settings-prompt')).toBeNull()
  }, 20_000)

  it('bare ⌘K still opens the palette', async () => {
    const ws = workspace([])
    await boot(ws)

    press({ key: 'k', metaKey: true })

    expect(document.querySelector('.command-palette')).not.toBeNull()
  }, 20_000)
})
