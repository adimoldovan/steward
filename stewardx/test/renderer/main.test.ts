import { afterEach, describe, expect, it, vi } from 'vitest'
import type { StewardXApi } from '../../src/preload/preload.ts'
import { sessionKey } from '../../src/shared/session.ts'
import type { Workspace, WorkspaceCommand } from '../../src/shared/workspace.ts'

/**
 * Imports the real `main.ts` under a full `StewardXApi` stub and drives it through a real
 * `keydown` on `document` — the only way to prove the two rules that live *only* in that file's
 * own wiring (task 10b fix round 1, finding 6): that its ⌘K listener uses `isBareCommandKeydown`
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
    workStatus: null,
    autoPullOnActivate: null,
    commands,
  }
}

interface Harness {
  writes: Array<{ key: string; data: string }>
}

let harness: Harness

function stubApi(ws: Workspace): StewardXApi {
  harness = { writes: [] }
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
      branches: () => Promise.resolve({}),
      onBranchesChanged: () => () => {},
      mutate: () => Promise.resolve({ outcome: 'written' as const }),
      confirmRemove: () => Promise.resolve(false),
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
      splitRatio: () => Promise.resolve(0.5),
      setSplitRatio: () => Promise.resolve(),
      // Never resolves: keeps `FileViewerView` from ever constructing a live Monaco editor.
      wordWrap: () => new Promise<boolean>(() => {}),
      setWordWrap: () => Promise.resolve(),
      fileTreeVisible: () => Promise.resolve(false),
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
      write: (key, data) => harness.writes.push({ key, data }),
      writeBinary: () => {},
      resize: () => {},
      restart: () => Promise.resolve(true),
      setForeground: () => {},
      onData: () => () => {},
      onExit: () => () => {},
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
      openOnGitHub: () => {},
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
  await import('../../src/renderer/main.ts')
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

  // MUTATION: reverting the ⌘K listener to `!event.metaKey || event.key.toLowerCase() !== 'k'`
  // (the task 9b bug) leaves this red — ⇧⌘K would open the palette *and* run the bound command.
  it('⇧⌘K runs its bound command and does not open the palette (task 9b collision)', async () => {
    const ws = workspace([{ name: 'shiftcmdk', command: 'echo shiftcmdk', shortcut: 'cmd+shift+k' }])
    await boot(ws)

    press({ key: 'K', code: 'KeyK', metaKey: true, shiftKey: true })

    expect(harness.writes).toEqual([{ key: sessionKey('ws-1', 'shell'), data: "( cd '/code/steward' && echo shiftcmdk )\n" }])
    expect(document.querySelector('.command-palette')).toBeNull()
  }, 20_000)

  it('bare ⌘K still opens the palette', async () => {
    const ws = workspace([])
    await boot(ws)

    press({ key: 'k', metaKey: true })

    expect(document.querySelector('.command-palette')).not.toBeNull()
  }, 20_000)
})
