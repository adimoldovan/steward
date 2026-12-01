import { commandList } from '../shared/workspace.ts'
import { commandKey, parseSessionKey, sessionKey, type PaneKind } from '../shared/session.ts'
import type { Workspace, WorkspaceCommand } from '../shared/workspace.ts'
import { CommandBarView } from './commandBar.ts'
import { h, type View } from './dom.ts'
import { SplitterView } from './splitter.ts'
import { TerminalPaneView } from './terminalPane.ts'

const DEFAULT_RATIO = 0.5

export interface WorkspacePanesOptions {
  /** Opens the workspace settings prompt for the command bar's "+" — the same overlay
   * a row's own Settings… menu item opens (`SidebarView.openSettingsForWorkspace`). */
  readonly onOpenSettings: (workspace: Workspace) => void
  /** Whether the config currently parses — `SidebarView.canMutateNow`, read fresh on every show()
   * rather than cached, so the bar's "+" agrees with the sidebar's own mutating affordances. */
  readonly canMutate: () => boolean
  /** Input reached either terminal of this workspace — `SidebarView.offerUnpark`. */
  readonly onTyped: (workspaceID: string) => void
}

/**
 * The detail side of the window: claude over shell for the selected workspace. Both xterm views
 * are thrown away on every switch and the ptys behind them are not — twelve warm workspaces is
 * twenty-four ptys, which are cheap, and twenty-four xterm instances, which are not.
 *
 * The command bar — the shell's tab strip — sits above the shell terminal, inside the splitter's
 * shell side, rather than as a third pane: `SplitterView` takes exactly two children, and the
 * bar is a fixed-height header the shell side owns, not a pane the splitter resizes. The saved
 * ratio still divides claude against the shell side as a whole — bar included — same as it did
 * against the bare shell terminal before the bar existed.
 *
 * A command tab shows that command's own pty. Only the shown one has an xterm view; the shell's
 * stays mounted and hidden, so switching back to `zsh` replays nothing.
 */
export class WorkspacePanesView implements View {
  readonly el = h('div', { class: 'workspace-panes' })
  private panes: Record<PaneKind, TerminalPaneView> | null = null
  private commandBar: CommandBarView | null = null
  private commandPane: TerminalPaneView | null = null
  private shellSideEl: HTMLElement | null = null
  private offCommandExit: (() => void) | null = null
  private splitter: SplitterView | null = null
  private emptyEl: HTMLElement | null = null
  private workspaceID: string | null = null
  /** The workspace `onRun`/`onOpenSettings` read at call time, rather than the `show()` parameter
   * they'd otherwise close over — so a same-id re-show (an edit's `config:changed`) can't leave
   * either callback armed with the pre-edit object. */
  private workspace: Workspace | null = null
  private generation = 0
  private ratio = DEFAULT_RATIO
  private readonly disposers: Array<() => void> = []

  constructor(private readonly options: WorkspacePanesOptions) {
    window.addEventListener('blur', this.onWindowBlur)
    window.addEventListener('focus', this.onWindowFocus)
    this.disposers.push(
      () => window.removeEventListener('blur', this.onWindowBlur),
      () => window.removeEventListener('focus', this.onWindowFocus),
    )
    this.showEmpty()
    void this.loadRatio()
  }

  show(workspace: Workspace | null): void {
    const id = workspace?.id ?? null
    // Attention is defined against the foreground workspace, so every selection change reports one.
    window.steward.terminals.setForeground(id)
    if (id === this.workspaceID) {
      // A re-select of the workspace already showing, with fresh data — a command added, edited or
      // removed since. Only the bar's own content refreshes; the terminals and the splitter's saved
      // ratio are untouched. `this.workspace` and the "+"'s handler/disabled state refresh too, so
      // neither stays armed with the pre-edit object or a stale `canMutate()` read.
      if (workspace !== null) {
        this.workspace = workspace
        this.commandBar?.update(commandList(workspace), this.openSettingsHandler())
        const shown = this.commandBar?.selectedCommand ?? null
        if (shown !== null && !commandList(workspace).some((command) => command.name === shown)) this.showShell()
      }
      return
    }
    this.workspaceID = id
    this.workspace = workspace
    this.teardown()
    const generation = ++this.generation
    if (workspace === null) {
      this.showEmpty()
      return
    }
    const onTyped = (): void => this.options.onTyped(workspace.id)
    const claudeKey = sessionKey(workspace.id, 'claude')
    const claude = new TerminalPaneView(claudeKey, undefined, (data) => {
      onTyped()
      window.steward.terminals.typed(claudeKey, data)
    })
    const shell = new TerminalPaneView(sessionKey(workspace.id, 'shell'), undefined, onTyped)
    this.panes = { claude, shell }
    const commandBar = new CommandBarView(commandList(workspace), {
      onSelect: (command) => (command === null ? this.focusPane('shell') : this.showCommand(command.name)),
      onRun: (command) => this.runCommand(command),
      onOpenSettings: this.openSettingsHandler(),
    })
    this.commandBar = commandBar
    const shellSideEl = h('div', { class: 'workspace-panes__shell-side' }, commandBar.el, shell.el)
    this.shellSideEl = shellSideEl
    this.offCommandExit = window.steward.terminals.onExit((key, exitCode) => {
      const parsed = parseSessionKey(key)
      if (parsed !== null && 'command' in parsed && parsed.workspaceID === workspace.id) {
        commandBar.setStatus(parsed.command, { exitCode })
      }
    })
    void this.loadCommandStatuses(workspace.id, generation)
    this.splitter = new SplitterView(claude.el, shellSideEl, this.ratio, (ratio) => this.saveRatio(ratio))
    this.el.append(this.splitter.el)
    // Mounted before the session round trip, so the panes draw and take focus straight away.
    claude.mount()
    shell.mount()
    this.start(workspace.id, generation).catch((error: unknown) => {
      console.warn('Failed to open the workspace terminals', error)
    })
  }

  /** Built fresh on every `show()` (mount or same-id re-show), so it always reflects the current
   * `canMutate()` read and, once called, the current `this.workspace` — never one captured stale. */
  private openSettingsHandler(): (() => void) | null {
    if (!this.options.canMutate()) return null
    return () => {
      if (this.workspace !== null) this.options.onOpenSettings(this.workspace)
    }
  }

  focusPane(pane: PaneKind): void {
    if (pane === 'shell') this.showShell()
    this.panes?.[pane].focus()
  }

  /**
   * Runs `command` of the workspace on screen in its own pane and shows that pane. A command that
   * already runs is only shown. The palette and the command shortcuts come here too.
   */
  runCommand(command: WorkspaceCommand): void {
    const workspaceID = this.workspaceID
    const bar = this.commandBar
    if (workspaceID === null || bar === null) return
    const generation = this.generation
    // Main starts no second run, so a running command's view stays: a rebuild would replay its scrollback.
    const fresh = bar.status(command.name) !== 'running'
    bar.setStatus(command.name, 'running')
    window.steward.terminals.runCommand(workspaceID, command.name).then(
      (status) => {
        if (generation !== this.generation) return
        bar.setStatus(command.name, status)
        // Nothing ran: the config does not parse, or no longer has the command.
        if (status === 'idle') return
        // Attached only now: a pane attached before its pty exists reads as exited.
        this.showCommand(command.name, fresh)
      },
      (error: unknown) => {
        console.warn('Failed to run a workspace command', error)
        if (generation === this.generation) bar.setStatus(command.name, 'idle')
      },
    )
  }

  private showShell(): void {
    this.commandPane?.dispose()
    this.commandPane = null
    this.commandBar?.select(null)
    if (this.panes !== null) this.panes.shell.el.hidden = false
  }

  /** `fresh` rebuilds a view already shown, so a re-run's pane is attached to the new pty. */
  private showCommand(name: string, fresh = false): void {
    const workspaceID = this.workspaceID
    const bar = this.commandBar
    if (workspaceID === null || bar === null || this.panes === null || this.shellSideEl === null) return
    if (!fresh && bar.selectedCommand === name && this.commandPane !== null) return
    this.commandPane?.dispose()
    const pane = new TerminalPaneView(
      commandKey(workspaceID, name),
      undefined,
      () => this.options.onTyped(workspaceID),
      () => bar.setStatus(name, 'running'),
    )
    this.commandPane = pane
    this.panes.shell.el.hidden = true
    this.shellSideEl.append(pane.el)
    bar.select(name)
    pane.mount()
    pane.focus()
    pane.start().catch((error: unknown) => console.warn('Failed to open a command pane', error))
  }

  private async loadCommandStatuses(workspaceID: string, generation: number): Promise<void> {
    let statuses: Awaited<ReturnType<typeof window.steward.terminals.commandStatuses>>
    try {
      statuses = await window.steward.terminals.commandStatuses(workspaceID)
    } catch (error) {
      console.warn('Failed to read the command statuses', error)
      return
    }
    if (generation !== this.generation) return
    for (const [name, status] of Object.entries(statuses)) this.commandBar?.setStatus(name, status)
  }

  private async start(workspaceID: string, generation: number): Promise<void> {
    await window.steward.terminals.open(workspaceID)
    const panes = this.panes
    if (generation !== this.generation || panes === null) return
    await Promise.all([panes.claude.start(), panes.shell.start()])
  }

  private readonly onWindowBlur = (): void => window.steward.terminals.setForeground(null)

  private readonly onWindowFocus = (): void => window.steward.terminals.setForeground(this.workspaceID)

  private async loadRatio(): Promise<void> {
    let ratio: number
    try {
      ratio = await window.steward.uiState.splitRatio()
    } catch (error) {
      console.warn('Failed to read the split ratio', error)
      return
    }
    this.ratio = ratio
    // A selection can land before this read resolves, leaving a splitter built at the default.
    this.splitter?.setRatio(ratio)
  }

  private saveRatio(ratio: number): void {
    this.ratio = ratio
    window.steward.uiState.setSplitRatio(ratio).catch((error: unknown) => {
      console.warn('Failed to save the split ratio', error)
    })
  }

  private showEmpty(): void {
    this.emptyEl = h('div', { class: 'panes-empty' }, 'No workspace selected')
    this.el.append(this.emptyEl)
  }

  private teardown(): void {
    if (this.panes !== null) {
      this.panes.claude.dispose()
      this.panes.shell.dispose()
      this.panes = null
    }
    this.offCommandExit?.()
    this.offCommandExit = null
    this.commandPane?.dispose()
    this.commandPane = null
    this.commandBar?.dispose()
    this.commandBar = null
    this.shellSideEl = null
    this.splitter?.dispose()
    this.splitter = null
    this.emptyEl?.remove()
    this.emptyEl = null
  }

  dispose(): void {
    for (const dispose of this.disposers) dispose()
    this.disposers.length = 0
    this.teardown()
    this.el.remove()
  }
}
