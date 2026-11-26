import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkspacePanesView } from '../../../src/renderer/workspacePanes.ts'
import type { StewardApi } from '../../../src/preload/preload.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'

/**
 * Constructs a real `WorkspacePanesView` — no existing test in this suite does, but it needs no
 * more than a `StewardApi` stub: xterm's `Terminal.open`/`ResizeObserver` both work under
 * happy-dom with nothing special stubbed.
 */
function workspace(overrides: Partial<Workspace> = {}): Workspace {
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
    commands: [{ name: 'build', command: 'make build', shortcut: null }],
    ...overrides,
  }
}

function stubApi(): StewardApi {
  return {
    terminals: {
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
      splitRatio: () => Promise.resolve(0.5),
      sidebarWidth: () => Promise.resolve(260),
      setSidebarWidth: () => Promise.resolve(),
      setSplitRatio: () => Promise.resolve(),
    },
  } as unknown as StewardApi
}

/** Class names of the shell side's direct children, in order. */
function shellSideChildren(): string[] {
  return [...document.querySelectorAll('.workspace-panes__shell-side > *')].map((el) => el.className)
}

afterEach(() => {
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

describe('WorkspacePanesView', () => {
  // MUTATION: omitting the bar from `.workspace-panes__shell-side` (mounting only the shell
  // terminal) leaves this red — the whole claim is that the bar sits above the shell inside
  // the splitter's existing second child, not as a third pane.
  it('mounts the command bar above the shell terminal, inside the splitter\'s shell side', () => {
    vi.stubGlobal('steward', stubApi())
    const panes = new WorkspacePanesView({ onOpenSettings: () => {}, canMutate: () => true, onTyped: () => {} })
    document.body.append(panes.el)

    panes.show(workspace())

    expect(shellSideChildren()).toEqual(['command-bar', 'terminal-pane'])
    panes.dispose()
  })

  // MUTATION: `onOpenSettings: this.options.canMutate() ? (event) => … : null` collapsed to
  // always take the enabled branch leaves this red — the disabled "+" is a rule, and nothing else
  // pins the ternary that joins the two already-tested
  // halves (`CommandBarView` honouring a null callback, `canMutate` tracking the parse).
  it('disables the bar\'s "+" exactly when canMutate() says the config cannot be mutated', () => {
    vi.stubGlobal('steward', stubApi())
    const mutable = new WorkspacePanesView({ onOpenSettings: () => {}, canMutate: () => true, onTyped: () => {} })
    document.body.append(mutable.el)
    mutable.show(workspace({ id: 'a' }))
    expect((document.querySelector('.command-bar__add') as HTMLButtonElement).disabled).toBe(false)
    mutable.dispose()
    document.body.replaceChildren()

    const frozen = new WorkspacePanesView({ onOpenSettings: () => {}, canMutate: () => false, onTyped: () => {} })
    document.body.append(frozen.el)
    frozen.show(workspace({ id: 'b' }))
    expect((document.querySelector('.command-bar__add') as HTMLButtonElement).disabled).toBe(true)
    frozen.dispose()
  })

  // A re-select of the workspace already showing (same id, fresh
  // data — the shape `sidebar.ts`'s `load()` now produces after an in-app command edit) refreshes
  // the bar's buttons without rebuilding the terminals or the splitter.
  it('refreshes the bar in place on a same-id re-show, rebuilding neither terminal', () => {
    vi.stubGlobal('steward', stubApi())
    const panes = new WorkspacePanesView({ onOpenSettings: () => {}, canMutate: () => true, onTyped: () => {} })
    document.body.append(panes.el)
    panes.show(workspace({ commands: [{ name: 'build', command: 'make build', shortcut: null }] }))
    const shellSideBefore = document.querySelector('.workspace-panes__shell-side')
    const commandLabels = (): string[] =>
      [...document.querySelectorAll('.command-bar__command')].map((el) => el.textContent ?? '')
    expect(commandLabels()).toEqual(['build'])

    panes.show(
      workspace({
        commands: [
          { name: 'build', command: 'make build', shortcut: null },
          { name: 'test', command: 'make test', shortcut: null },
        ],
      }),
    )

    expect(commandLabels()).toEqual(['build', 'test'])
    expect(document.querySelector('.workspace-panes__shell-side')).toBe(shellSideBefore)
    panes.dispose()
  })

  // MUTATION: reading the `workspace` parameter `show()` closed over — instead of `this.workspace`
  // — at click time leaves this red. A same-id re-show (the shape a `config:changed` after an edit
  // produces) must hand both callbacks the *new* object, not the one from the original mount.
  it('runs a command against the workspace from the latest same-id re-show, not the mount', () => {
    vi.stubGlobal('steward', stubApi())
    const write = vi.fn()
    ;(window.steward.terminals as unknown as { write: typeof write }).write = write
    const panes = new WorkspacePanesView({ onOpenSettings: () => {}, canMutate: () => true, onTyped: () => {} })
    document.body.append(panes.el)
    panes.show(workspace({ path: '/code/steward' }))

    panes.show(workspace({ path: '/code/steward-renamed' }))
    document.querySelector('.command-bar__command')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))

    expect(write).toHaveBeenCalledTimes(1)
    expect(write.mock.calls[0]![1] as string).toContain('/code/steward-renamed')
    expect(write.mock.calls[0]![1] as string).not.toContain('/code/steward\'')
    panes.dispose()
  })

  // Same defect, the settings half: the "+"'s prompt must seed from the edited workspace, not the
  // pre-edit one the bar was first mounted with — the exact data-loss path the review found.
  it('opens settings for the workspace from the latest same-id re-show, not the mount', () => {
    vi.stubGlobal('steward', stubApi())
    const onOpenSettings = vi.fn()
    const panes = new WorkspacePanesView({ onOpenSettings, canMutate: () => true, onTyped: () => {} })
    document.body.append(panes.el)
    panes.show(workspace({ claudeCommand: 'claude' }))

    panes.show(workspace({ claudeCommand: 'claude --resume' }))
    document.querySelector('.command-bar__add')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))

    expect(onOpenSettings).toHaveBeenCalledTimes(1)
    expect(onOpenSettings.mock.calls[0]![0]).toMatchObject({ claudeCommand: 'claude --resume' })
    panes.dispose()
  })

  // MUTATION: leaving the early-return path's `commandBar.update()` call at one argument (dropping
  // the re-evaluated `openSettingsHandler()`) leaves this red — the "+" stays enabled after
  // `canMutate()` flips false under an unchanged id, the same bug the row menus rule out elsewhere.
  it('disables the "+" on a same-id re-show once canMutate() turns false', () => {
    vi.stubGlobal('steward', stubApi())
    let mutable = true
    const panes = new WorkspacePanesView({ onOpenSettings: () => {}, canMutate: () => mutable, onTyped: () => {} })
    document.body.append(panes.el)
    panes.show(workspace())
    expect((document.querySelector('.command-bar__add') as HTMLButtonElement).disabled).toBe(false)

    mutable = false
    panes.show(workspace())

    expect((document.querySelector('.command-bar__add') as HTMLButtonElement).disabled).toBe(true)
    panes.dispose()
  })
})
