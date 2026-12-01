import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkspacePanesView } from '../../../src/renderer/workspacePanes.ts'
import type { StewardApi } from '../../../src/preload/preload.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'
import { getByRole, queryAllByRole } from '../helpers/query.ts'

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
    expect((getByRole(document, 'button', { name: 'Manage commands' }) as HTMLButtonElement).disabled).toBe(false)
    mutable.dispose()
    document.body.replaceChildren()

    const frozen = new WorkspacePanesView({ onOpenSettings: () => {}, canMutate: () => false, onTyped: () => {} })
    document.body.append(frozen.el)
    frozen.show(workspace({ id: 'b' }))
    expect((getByRole(document, 'button', { name: 'Manage commands' }) as HTMLButtonElement).disabled).toBe(true)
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
      queryAllByRole(getByRole(document, 'tablist', { name: 'Terminals' }), 'tab').map((el) => el.textContent ?? '')
    expect(commandLabels()).toEqual(['zsh', 'build'])

    panes.show(
      workspace({
        commands: [
          { name: 'build', command: 'make build', shortcut: null },
          { name: 'test', command: 'make test', shortcut: null },
        ],
      }),
    )

    expect(commandLabels()).toEqual(['zsh', 'build', 'test'])
    expect(document.querySelector('.workspace-panes__shell-side')).toBe(shellSideBefore)
    panes.dispose()
  })

  // MUTATION: attaching the command pane before `runCommand` resolves leaves the first assertion
  // red — a pane attached before its pty exists reads as exited.
  it('runs a command tab in its own pane, hides the shell, and shows the shell again from zsh', async () => {
    vi.stubGlobal('steward', stubApi())
    const runs: Array<[string, string]> = []
    let finishRun: () => void = () => {}
    const exitListeners: Array<(key: string, exitCode: number) => void> = []
    Object.assign(window.steward.terminals, {
      runCommand: (workspaceID: string, name: string) => {
        runs.push([workspaceID, name])
        return new Promise((resolve) => (finishRun = () => resolve('running')))
      },
      commandStatuses: () => Promise.resolve({}),
      onExit: (cb: (key: string, exitCode: number) => void) => (exitListeners.push(cb), () => {}),
    })
    const panes = new WorkspacePanesView({ onOpenSettings: () => {}, canMutate: () => true, onTyped: () => {} })
    document.body.append(panes.el)
    panes.show(workspace())
    const tab = (name: string): HTMLElement => getByRole(document, 'tab', { name })

    tab('build').click()
    expect(shellSideChildren()).toEqual(['command-bar', 'terminal-pane'])
    finishRun()
    await Promise.resolve()
    await Promise.resolve()

    expect(runs).toEqual([['ws-1', 'build']])
    expect(shellSideChildren()).toEqual(['command-bar', 'terminal-pane', 'terminal-pane'])
    const [shellEl] = document.querySelectorAll<HTMLElement>('.workspace-panes__shell-side > .terminal-pane')
    expect(shellEl!.hidden).toBe(true)
    expect(tab('build').getAttribute('aria-selected')).toBe('true')
    expect(tab('build').dataset['status']).toBe('running')

    for (const listener of exitListeners) listener('ws-1\u0000cmd:build', 3)
    expect(tab('build').dataset['status']).toBe('failed')

    tab('zsh').click()
    expect(shellSideChildren()).toEqual(['command-bar', 'terminal-pane'])
    expect(shellEl!.hidden).toBe(false)
    expect(shellEl!.contains(document.activeElement)).toBe(true)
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
    getByRole(document, 'button', { name: 'Manage commands' }).dispatchEvent(new MouseEvent('click', { bubbles: true }))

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
    expect((getByRole(document, 'button', { name: 'Manage commands' }) as HTMLButtonElement).disabled).toBe(false)

    mutable = false
    panes.show(workspace())

    expect((getByRole(document, 'button', { name: 'Manage commands' }) as HTMLButtonElement).disabled).toBe(true)
    panes.dispose()
  })

  describe('command tabs', () => {
    /** Command runs answered by hand, and every exit listener, so a test can play main's part. */
    function commandApi(): {
      runs: Array<{ workspaceID: string; name: string; resolve: (status: unknown) => void }>
      exit: (key: string, code: number) => void
    } {
      vi.stubGlobal('steward', stubApi())
      const runs: Array<{ workspaceID: string; name: string; resolve: (status: unknown) => void }> = []
      const listeners: Array<(key: string, code: number) => void> = []
      Object.assign(window.steward.terminals, {
        runCommand: (workspaceID: string, name: string) =>
          new Promise((resolve) => runs.push({ workspaceID, name, resolve })),
        commandStatuses: () => Promise.resolve({ build: { exitCode: 0 } }),
        onExit: (cb: (key: string, code: number) => void) => (listeners.push(cb), () => {}),
      })
      return { runs, exit: (key, code) => listeners.forEach((listener) => listener(key, code)) }
    }

    const settle = async (): Promise<void> => {
      for (let i = 0; i < 3; i += 1) await Promise.resolve()
    }
    const tab = (name: string): HTMLElement => getByRole(document, 'tab', { name })
    const view = (): WorkspacePanesView => {
      const panes = new WorkspacePanesView({ onOpenSettings: () => {}, canMutate: () => true, onTyped: () => {} })
      document.body.append(panes.el)
      return panes
    }

    it('shows the statuses main holds when the workspace is shown', async () => {
      commandApi()
      const panes = view()
      panes.show(workspace())
      await settle()

      expect(tab('build').dataset['status']).toBe('succeeded')
      panes.dispose()
    })

    // MUTATION: dropping the `status === 'idle'` return leaves this red — the pane would attach to no pty.
    it('mounts no pane, and stops the spinner, when nothing ran', async () => {
      const api = commandApi()
      const panes = view()
      panes.show(workspace({ commands: [{ name: 'test', command: 'make test', shortcut: null }] }))
      tab('test').click()
      expect(tab('test').dataset['status']).toBe('running')

      api.runs[0]!.resolve('idle')
      await settle()

      expect(tab('test').dataset['status']).toBe('idle')
      expect(shellSideChildren()).toEqual(['command-bar', 'terminal-pane'])
      panes.dispose()
    })

    // MUTATION: always passing `fresh` to `showCommand` leaves this red.
    it('keeps the view of a command that already runs when it is run again', async () => {
      const api = commandApi()
      const panes = view()
      const test = { name: 'test', command: 'make test', shortcut: null }
      panes.show(workspace({ commands: [test] }))
      panes.runCommand(test)
      api.runs[0]!.resolve('running')
      await settle()
      const first = document.querySelectorAll('.workspace-panes__shell-side > .terminal-pane')[1]

      panes.runCommand(test)
      api.runs[1]!.resolve('running')
      await settle()

      expect(document.querySelectorAll('.workspace-panes__shell-side > .terminal-pane')[1]).toBe(first)
      panes.dispose()
    })

    it('stops the spinner when the run call fails', async () => {
      commandApi()
      Object.assign(window.steward.terminals, { runCommand: () => Promise.reject(new Error('gone')) })
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const panes = view()
      panes.show(workspace({ commands: [{ name: 'test', command: 'make test', shortcut: null }] }))

      tab('test').click()
      await settle()

      expect(tab('test').dataset['status']).toBe('idle')
      expect(shellSideChildren()).toEqual(['command-bar', 'terminal-pane'])
      panes.dispose()
    })

    it('drops a run reply that comes after a switch to another workspace', async () => {
      const api = commandApi()
      const panes = view()
      panes.show(workspace({ commands: [{ name: 'test', command: 'make test', shortcut: null }] }))
      tab('test').click()
      panes.show(workspace({ id: 'ws-2', commands: [{ name: 'test', command: 'make test', shortcut: null }] }))

      api.runs[0]!.resolve('running')
      await settle()

      expect(shellSideChildren()).toEqual(['command-bar', 'terminal-pane'])
      expect(tab('test').dataset['status']).toBe('idle')
      panes.dispose()
    })

    it("ignores another workspace's command exits", async () => {
      const api = commandApi()
      const panes = view()
      panes.show(workspace({ commands: [{ name: 'test', command: 'make test', shortcut: null }] }))

      api.exit('ws-2\u0000cmd:test', 1)

      expect(tab('test').dataset['status']).toBe('idle')
      api.exit('ws-1\u0000cmd:test', 1)
      expect(tab('test').dataset['status']).toBe('failed')
      panes.dispose()
    })

    it('goes back to the shell when a re-show drops the command on screen', async () => {
      const api = commandApi()
      const panes = view()
      panes.show(workspace({ commands: [{ name: 'test', command: 'make test', shortcut: null }] }))
      tab('test').click()
      api.runs[0]!.resolve('running')
      await settle()
      expect(shellSideChildren()).toHaveLength(3)

      panes.show(workspace({ commands: [] }))

      expect(shellSideChildren()).toEqual(['command-bar', 'terminal-pane'])
      expect(tab('zsh').getAttribute('aria-selected')).toBe('true')
      panes.dispose()
    })
  })
})
