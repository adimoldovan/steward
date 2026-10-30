import { commandList } from '../shared/workspace.ts'
import { sessionKey, type PaneKind } from '../shared/session.ts'
import type { Workspace } from '../shared/workspace.ts'
import { CommandBarView } from './commandBar.ts'
import { h, type View } from './dom.ts'
import { SplitterView } from './splitter.ts'
import { TerminalPaneView } from './terminalPane.ts'
import { runWorkspaceCommand } from './workspaceCommand.ts'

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
 * The command bar sits above the shell terminal, inside the splitter's shell
 * side, rather than as a third pane: `SplitterView` takes exactly two children, and the
 * bar is a fixed-height header the shell side owns, not a pane the splitter resizes. The saved
 * ratio still divides claude against the shell side as a whole — bar included — same as it did
 * against the bare shell terminal before the bar existed.
 */
export class WorkspacePanesView implements View {
  readonly el = h('div', { class: 'workspace-panes' })
  private panes: Record<PaneKind, TerminalPaneView> | null = null
  private commandBar: CommandBarView | null = null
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
    window.stewardx.terminals.setForeground(id)
    if (id === this.workspaceID) {
      // A re-select of the workspace already showing, with fresh data — a command added, edited or
      // removed since. Only the bar's own content refreshes; the terminals and the splitter's saved
      // ratio are untouched. `this.workspace` and the "+"'s handler/disabled state refresh too, so
      // neither stays armed with the pre-edit object or a stale `canMutate()` read.
      if (workspace !== null) {
        this.workspace = workspace
        this.commandBar?.update(commandList(workspace), this.openSettingsHandler())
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
      window.stewardx.terminals.typed(claudeKey, data)
    })
    const shell = new TerminalPaneView(sessionKey(workspace.id, 'shell'), undefined, onTyped)
    this.panes = { claude, shell }
    const commandBar = new CommandBarView(commandList(workspace), {
      onRun: (command) => {
        if (this.workspace !== null) runWorkspaceCommand(this.workspace, command)
      },
      onOpenSettings: this.openSettingsHandler(),
    })
    this.commandBar = commandBar
    const shellSideEl = h('div', { class: 'workspace-panes__shell-side' }, commandBar.el, shell.el)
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
    this.panes?.[pane].focus()
  }

  private async start(workspaceID: string, generation: number): Promise<void> {
    await window.stewardx.terminals.open(workspaceID)
    const panes = this.panes
    if (generation !== this.generation || panes === null) return
    await Promise.all([panes.claude.start(), panes.shell.start()])
  }

  private readonly onWindowBlur = (): void => window.stewardx.terminals.setForeground(null)

  private readonly onWindowFocus = (): void => window.stewardx.terminals.setForeground(this.workspaceID)

  private async loadRatio(): Promise<void> {
    let ratio: number
    try {
      ratio = await window.stewardx.uiState.splitRatio()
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
    window.stewardx.uiState.setSplitRatio(ratio).catch((error: unknown) => {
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
    this.commandBar?.dispose()
    this.commandBar = null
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
