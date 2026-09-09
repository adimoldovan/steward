import { h, type View } from './dom.ts'
import { SplitterView } from './splitter.ts'
import { TerminalPaneView } from './terminalPane.ts'
import { sessionKey, type PaneKind } from '../shared/session.ts'
import type { Workspace } from '../shared/workspace.ts'

const DEFAULT_RATIO = 0.5

/**
 * The detail side of the window: claude over shell for the selected workspace. Both xterm views
 * are thrown away on every switch and the ptys behind them are not — twelve warm workspaces is
 * twenty-four ptys, which are cheap, and twenty-four xterm instances, which are not.
 */
export class WorkspacePanesView implements View {
  readonly el = h('div', { class: 'workspace-panes' })
  private panes: Record<PaneKind, TerminalPaneView> | null = null
  private splitter: SplitterView | null = null
  private emptyEl: HTMLElement | null = null
  private workspaceID: string | null = null
  private generation = 0
  private ratio = DEFAULT_RATIO
  private readonly disposers: Array<() => void> = []

  constructor() {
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
    if (id === this.workspaceID) return
    this.workspaceID = id
    this.teardown()
    const generation = ++this.generation
    if (workspace === null) {
      this.showEmpty()
      return
    }
    const claude = new TerminalPaneView(sessionKey(workspace.id, 'claude'))
    const shell = new TerminalPaneView(sessionKey(workspace.id, 'shell'))
    this.panes = { claude, shell }
    this.splitter = new SplitterView(claude.el, shell.el, this.ratio, (ratio) => this.saveRatio(ratio))
    this.el.append(this.splitter.el)
    // Mounted before the session round trip, so the panes draw and take focus straight away.
    claude.mount()
    shell.mount()
    this.start(workspace.id, generation).catch((error: unknown) => {
      console.warn('Failed to open the workspace terminals', error)
    })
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
