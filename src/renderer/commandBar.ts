import { display as displayShortcut, parsedShortcut } from '../shared/commandShortcut.ts'
import type { CommandStatus } from '../shared/session.ts'
import type { WorkspaceCommand } from '../shared/workspace.ts'
import { copyToClipboard } from './clipboard.ts'
import { h, onlyMouse, type View } from './dom.ts'
import { openContextMenu } from './fileTreeMenu.ts'

export interface CommandBarOptions {
  /** Shows a tab's terminal: `null` for the shell, else the command's own pane. */
  readonly onSelect: (command: WorkspaceCommand | null) => void
  /** Runs a command in its own pane. */
  readonly onRun: (command: WorkspaceCommand) => void
  /**
   * Opens the workspace settings prompt. Null while the config is unparseable, disabling the "+"
   * rather than opening a sheet whose edits the store's `canMutate` guard would drop
   * (`WorkspaceCommandsView.swift`).
   */
  readonly onOpenSettings: (() => void) | null
}

/** The command's tooltip: its shell text, plus its shortcut's display in parentheses when it has a
 * parseable one — e.g. `make build (⇧⌘B)` (`WorkspaceCommandsView.helpText`). */
function helpText(command: WorkspaceCommand): string {
  const shortcut = parsedShortcut(command)
  return shortcut === null ? command.command : `${command.command} (${displayShortcut(shortcut)})`
}

type StatusName = 'idle' | 'running' | 'succeeded' | 'failed'

function statusName(status: CommandStatus): StatusName {
  if (typeof status === 'string') return status
  return status.exitCode === 0 ? 'succeeded' : 'failed'
}

const STATUS_TEXT: Record<StatusName, string> = {
  idle: 'Not run',
  running: 'Running',
  succeeded: 'Finished',
  failed: 'Failed',
}

/**
 * The tabs above the shell: `zsh`, then one per workspace command, in order, in a horizontally
 * scrolling strip so a long list never pushes the trailing "+" out of reach. A command tab's dot is
 * its last run. Clicking a command that never ran, or the tab already shown, runs it; any other
 * click only shows it.
 */
export class CommandBarView implements View {
  readonly el: HTMLElement
  private readonly stripEl: HTMLElement
  private readonly addButtonEl: HTMLButtonElement
  private onOpenSettings: (() => void) | null
  private commands: readonly WorkspaceCommand[] = []
  private readonly statuses = new Map<string, CommandStatus>()
  private selected: string | null = null

  constructor(
    commands: readonly WorkspaceCommand[],
    private readonly options: CommandBarOptions,
  ) {
    this.onOpenSettings = options.onOpenSettings
    this.stripEl = h('div', { class: 'command-bar__strip', role: 'tablist', 'aria-label': 'Terminals' })
    const scrollEl = h('div', { class: 'command-bar__scroll' }, this.stripEl)
    this.addButtonEl = h(
      'button',
      {
        class: 'command-bar__add',
        type: 'button',
        title: 'Manage commands in workspace settings',
        'aria-label': 'Manage commands',
        disabled: this.onOpenSettings === null,
        onClick: () => this.onOpenSettings?.(),
      },
      '+',
    ) as HTMLButtonElement
    this.el = h('div', { class: 'command-bar' }, scrollEl, this.addButtonEl)
    this.update(commands)
  }

  /** The tab shown: `null` for the shell. */
  get selectedCommand(): string | null {
    return this.selected
  }

  /** Rebuilds the strip from `commands` — the constructor's own first render, and
   * `WorkspacePanesView.show()`'s re-render for a workspace whose commands changed underneath an
   * unchanged id. Passing `onOpenSettings` also refreshes the "+"'s handler and disabled state,
   * for the same re-show: the id is unchanged but the workspace object or `canMutate()` may not be. */
  update(commands: readonly WorkspaceCommand[], onOpenSettings?: (() => void) | null): void {
    if (onOpenSettings !== undefined) {
      this.onOpenSettings = onOpenSettings
      this.addButtonEl.disabled = onOpenSettings === null
    }
    // A hand-edited config can repeat a name; main runs the first, so only the first gets a tab.
    const names = new Set<string>()
    this.commands = commands.filter((command) => !names.has(command.name) && names.add(command.name))
    // A command removed and added back is a new one: main forgot its pane.
    for (const name of [...this.statuses.keys()]) if (!names.has(name)) this.statuses.delete(name)
    this.render()
  }

  status(name: string): CommandStatus {
    return this.statuses.get(name) ?? 'idle'
  }

  select(name: string | null): void {
    this.selected = name
    this.render()
  }

  /** Ignored for a name the strip does not list: a late exit must not outlive the command's removal. */
  setStatus(name: string, status: CommandStatus): void {
    if (!this.commands.some((command) => command.name === name)) return
    this.statuses.set(name, status)
    this.render()
  }

  private render(): void {
    const shellTab = this.tab('zsh', this.selected === null, () => this.options.onSelect(null), {
      title: 'Shell',
      icon: h('span', { class: 'command-bar__icon codicon codicon-terminal', 'aria-hidden': 'true' }),
    })
    const tail =
      this.commands.length === 0
        ? [h('div', { class: 'command-bar__empty' }, 'No commands — add one with +')]
        : this.commands.map((command) => this.commandTab(command))
    this.stripEl.replaceChildren(shellTab, ...tail)
  }

  private commandTab(command: WorkspaceCommand): HTMLElement {
    const status = statusName(this.statuses.get(command.name) ?? 'idle')
    const isSelected = this.selected === command.name
    const onClick = (): void => {
      if (status === 'idle' || (isSelected && status !== 'running')) this.options.onRun(command)
      else this.options.onSelect(command)
    }
    const el = this.tab(command.name, isSelected, onClick, {
      title: helpText(command),
      icon: h('span', {
        class: `command-bar__status command-bar__status--${status}${status === 'idle' ? ' codicon codicon-play' : ''}`,
        'aria-hidden': 'true',
      }),
    })
    el.dataset['status'] = status
    el.setAttribute('aria-description', STATUS_TEXT[status])
    el.addEventListener('contextmenu', onlyMouse((event) => this.openCopyMenu(event, command)))
    return el
  }

  private tab(
    label: string,
    selected: boolean,
    onClick: () => void,
    { title, icon }: { title: string; icon: HTMLElement },
  ): HTMLElement {
    return h(
      'button',
      {
        class: 'command-bar__command',
        type: 'button',
        role: 'tab',
        'aria-selected': String(selected),
        title,
        onClick: onlyMouse(onClick),
      },
      icon,
      h('span', {}, label),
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
