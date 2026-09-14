import { display as displayShortcut, parsedShortcut } from '../shared/commandShortcut.ts'
import type { WorkspaceCommand } from '../shared/workspace.ts'
import { copyToClipboard } from './clipboard.ts'
import { h, onlyMouse, type View } from './dom.ts'
import { openContextMenu } from './fileTreeMenu.ts'

export interface CommandBarOptions {
  /** Runs a command — a button click. */
  readonly onRun: (command: WorkspaceCommand) => void
  /**
   * Opens the workspace settings prompt (task 10a), positioned at the click. Null while the
   * config is unparseable, disabling the "+" rather than opening a sheet whose edits the store's
   * `canMutate` guard would drop (`WorkspaceCommandsView.swift`).
   */
  readonly onOpenSettings: ((event: MouseEvent) => void) | null
}

/** The command's tooltip: its shell text, plus its shortcut's display in parentheses when it has a
 * parseable one — e.g. `make build (⇧⌘B)` (`WorkspaceCommandsView.helpText`). */
function helpText(command: WorkspaceCommand): string {
  const shortcut = parsedShortcut(command)
  return shortcut === null ? command.command : `${command.command} (${displayShortcut(shortcut)})`
}

/**
 * The command bar (#29 port): one button per workspace command, in order, in a horizontally
 * scrolling strip so a long list never pushes the trailing "+" out of reach, plus the empty state.
 * Mounted as a fixed-height header inside the shell side of the two-pane splitter (P5-R58) rather
 * than as `WorkspaceCommandsView`'s own middle pane — StewardX's `SplitterView` takes exactly two
 * children.
 */
export class CommandBarView implements View {
  readonly el: HTMLElement
  private readonly stripEl: HTMLElement
  private readonly addButtonEl: HTMLButtonElement
  private onOpenSettings: ((event: MouseEvent) => void) | null

  constructor(
    commands: readonly WorkspaceCommand[],
    private readonly options: CommandBarOptions,
  ) {
    this.onOpenSettings = options.onOpenSettings
    this.stripEl = h('div', { class: 'command-bar__strip' })
    const scrollEl = h('div', { class: 'command-bar__scroll' }, this.stripEl)
    this.addButtonEl = h(
      'button',
      {
        class: 'command-bar__add',
        type: 'button',
        title: 'Manage commands in workspace settings',
        'aria-label': 'Manage commands',
        disabled: this.onOpenSettings === null,
        onClick: onlyMouse((event) => this.onOpenSettings?.(event)),
      },
      '+',
    ) as HTMLButtonElement
    this.el = h('div', { class: 'command-bar' }, scrollEl, this.addButtonEl)
    this.update(commands)
  }

  /** Rebuilds the strip from `commands` — the constructor's own first render, and
   * `WorkspacePanesView.show()`'s re-render for a workspace whose commands changed underneath an
   * unchanged id. Passing `onOpenSettings` also refreshes the "+"'s handler and disabled state,
   * for the same re-show: the id is unchanged but the workspace object or `canMutate()` may not be. */
  update(commands: readonly WorkspaceCommand[], onOpenSettings?: ((event: MouseEvent) => void) | null): void {
    if (onOpenSettings !== undefined) {
      this.onOpenSettings = onOpenSettings
      this.addButtonEl.disabled = onOpenSettings === null
    }
    if (commands.length === 0) {
      this.stripEl.replaceChildren(h('div', { class: 'command-bar__empty' }, 'No commands — add one with +'))
      return
    }
    this.stripEl.replaceChildren(...commands.map((command) => this.commandButton(command)))
  }

  private commandButton(command: WorkspaceCommand): HTMLElement {
    return h(
      'button',
      {
        class: 'command-bar__command',
        type: 'button',
        title: helpText(command),
        onClick: onlyMouse(() => this.options.onRun(command)),
        onContextmenu: onlyMouse((event) => this.openCopyMenu(event, command)),
      },
      command.name,
    )
  }

  /** Right-click ▸ "Copy command": puts `command.command` (the runnable text) on the clipboard,
   * not `command.name` (the label) — the invariant `WorkspaceCommandsView.writeCommand` calls out
   * as worth a test. */
  private openCopyMenu(event: MouseEvent, command: WorkspaceCommand): void {
    openContextMenu(event, [
      {
        label: 'Copy command',
        run: () => copyToClipboard(command.command),
      },
    ])
  }

  dispose(): void {
    this.el.remove()
  }
}
