import { h } from './dom.ts'
import { dragPanelByHeader } from './dragPanel.ts'
import { mountOverlay, onDocumentEscape } from './overlay.ts'
import {
  display as displayShortcut,
  parse as parseShortcut,
  parsedShortcut,
  shortcutDisplays,
  type ParseFailureReason,
} from '../shared/commandShortcut.ts'
import type { PullRequestFilter } from '../shared/githubPullRequest.ts'
import type { IssueSource, WorkspaceCommand } from '../shared/workspace.ts'
import { DEFAULT_URL_WARNING, isValidDefaultURLSetting } from '../shared/browserAddress.ts'

export interface SettingsPromptValues {
  readonly claudeCommand: string
  readonly remoteCommand: string
  /** The raw field text; trimming is the caller's, like the other command fields. */
  readonly ghCommand: string
  /** The raw field text; trimming is the caller's. Never an invalid address — the prompt refuses to commit one. */
  readonly browserURL: string
  /** The raw field text; trimming is the caller's. */
  readonly archiveCommand: string
  /** Always an explicit boolean on commit — the tri-state (absent means on) only ever survives in
   * a config the sheet hasn't saved. */
  readonly autoPullOnActivate: boolean
  /** In display order. Trimmed and validated already — the editor is the only path that produces
   * an entry, and it refuses to commit an invalid one. */
  readonly commands: readonly WorkspaceCommand[]
  readonly issuesEnabled: boolean
  readonly issueSource: IssueSource
  /** The raw field text; trimming is the caller's, like the claude, remote and gh command fields. */
  readonly fizzyBoardID: string
  readonly pullRequestsFilter: PullRequestFilter
}

/** The section footer (`WorkspaceSettingsView.swift:324-332`): a source-dependent prefix, then the
 *  pull requests text. `null` is Issues set to Off, which has no source to describe. */
export function issuesFooter(source: IssueSource | null): string {
  const prefix =
    source === 'github'
      ? "The issues pane lists this repo's GitHub issues. "
      : source === 'fizzy'
        ? 'The issues pane lists cards from the Fizzy board above; enter its board ID. Pull requests stay on GitHub. '
        : ''
  return (
    prefix +
    "Pull Requests filters the PR pane: Mine shows only PRs you're involved in, All shows every open PR. Off hides a pane and stops its fetch; with both off the whole pane disappears, and with just one off the other fills the row."
  )
}

/** Issues off is a third choice beside the two sources, not a checkbox of its own. */
type IssuesPick = IssueSource | 'off'

const ISSUES_OPTIONS: ReadonlyArray<readonly [IssuesPick, string]> = [
  ['github', 'GitHub'],
  ['fizzy', 'Fizzy'],
  ['off', 'Off'],
]

/** `PullRequestFilter.allCases`, in the picker's order. */
const PULL_REQUESTS_OPTIONS: ReadonlyArray<readonly [PullRequestFilter, string]> = [
  ['all', 'All'],
  ['mine', 'Mine'],
  ['noPullRequests', 'Off'],
]

/** Native radios drawn as one segmented control, so the keyboard and the accessible names come for free. */
function segmented<T extends string>(
  label: string,
  name: string,
  options: ReadonlyArray<readonly [T, string]>,
  current: T,
  onPick: (value: T) => void,
): HTMLElement {
  return h(
    'div',
    { class: 'settings-prompt__segmented', role: 'radiogroup', 'aria-label': label },
    ...options.map(([value, title]) =>
      h(
        'label',
        { class: 'settings-prompt__segment' },
        h('input', { type: 'radio', name, value, checked: value === current, onChange: () => onPick(value) }),
        h('span', {}, title),
      ),
    ),
  )
}

export interface SettingsPromptOptions {
  readonly initial: SettingsPromptValues
  /**
   * False hides the remote-command field entirely, rather than offering it and dropping what gets
   * typed: a plain worktree shares its parent's folder and depends on Claude session pinning, which
   * a remote prefix breaks (`workspaceMutations.ts`'s cascade guard skips plain worktrees on a *set*
   * for the same reason). The claude-command field is unaffected.
   */
  readonly showRemoteCommand: boolean
  /** What an empty claude field falls back to — the app-wide default (Steward ▸
   * Settings…), which is `claude` unless it has been set. */
  readonly claudePlaceholder: string
  /** The workspace's name, under the sheet's title. */
  readonly workspaceName?: string
  /** The raw field text for both fields, plus the finished command list. Trimming and collapsing
   * blank to null are the caller's, same division of labor as `namePrompt.ts`. When the remote
   * field is hidden, `remoteCommand` is `initial.remoteCommand` unchanged —
   * there is nothing to commit. */
  readonly onCommit: (values: SettingsPromptValues) => void
}

const SHORTCUT_MESSAGES: Record<ParseFailureReason, string> = {
  reservedKey: 'That shortcut is reserved by the system or app. Try another key or modifiers, e.g. cmd+shift+s.',
  missingCommand: 'A shortcut must include ⌘, e.g. cmd+shift+b.',
  malformed: 'Not a valid shortcut. Use ⌘ plus one key, e.g. cmd+shift+b.',
}

/** The state of the editor's shortcut field, so the Save/Add button and the inline hint agree on
 * one classification (mirrors `WorkspaceSettingsView.swift`'s `ShortcutState`). */
type ShortcutFieldState =
  | { readonly kind: 'empty' }
  | { readonly kind: 'valid' }
  | { readonly kind: 'invalid'; readonly reason: ParseFailureReason }
  | { readonly kind: 'duplicate' }

/** Classifies the trimmed shortcut field: blank is `empty` (the shortcut is optional); otherwise it
 * must parse *and* not collide with another command's shortcut display (`taken`, from
 * `shortcutDisplays`) to be `valid`. */
function classifyShortcutField(raw: string, taken: ReadonlySet<string>): ShortcutFieldState {
  const trimmed = raw.trim()
  if (trimmed === '') return { kind: 'empty' }
  const result = parseShortcut(trimmed)
  if (!result.ok) return { kind: 'invalid', reason: result.reason }
  return taken.has(displayShortcut(result.value)) ? { kind: 'duplicate' } : { kind: 'valid' }
}

/** The inline hint for a shortcut that can't be used, or null for a blank or usable one. Each
 * invalid reason gets its own message — collapsing them loses exactly what a hand-edited config's
 * `ParseFailure` doc says the UI needs. */
function shortcutFieldMessage(state: ShortcutFieldState): string | null {
  switch (state.kind) {
    case 'empty':
    case 'valid':
      return null
    case 'invalid':
      return SHORTCUT_MESSAGES[state.reason]
    case 'duplicate':
      return 'That shortcut is already used by another command.'
  }
}

/**
 * Enabled only when both required fields have real content, the name is no other command's, and any
 * shortcut typed is usable. A name is a command's pane and status (`commandKey`), so two cannot share one.
 */
function canCommitCommand(name: string, command: string, state: ShortcutFieldState, takenNames: ReadonlySet<string>): boolean {
  if (name.trim() === '' || command.trim() === '' || takenNames.has(name.trim())) return false
  return state.kind === 'empty' || state.kind === 'valid'
}

/** Trims name and command, and collapses a blank shortcut to null — a stray space can't produce a
 * blank-labelled row or a no-op command. */
function buildCommand(name: string, command: string, shortcut: string): WorkspaceCommand {
  const trimmedShortcut = shortcut.trim()
  return { name: name.trim(), command: command.trim(), shortcut: trimmedShortcut === '' ? null : trimmedShortcut }
}

/** Commands are keyed by position, not by id: `target` is the index being replaced, or
 * `'add'` to append. Every other position keeps its slot. */
function commitCommand(
  commands: readonly WorkspaceCommand[],
  target: number | 'add',
  built: WorkspaceCommand,
): WorkspaceCommand[] {
  return target === 'add' ? [...commands, built] : commands.map((existing, i) => (i === target ? built : existing))
}

function removeCommand(commands: readonly WorkspaceCommand[], index: number): WorkspaceCommand[] {
  return commands.filter((_, i) => i !== index)
}

/**
 * The workspace settings Steward honours — the claude command, the OrbStack remote-command prefix,
 * the `gh` command, the Browser's default address, auto-pull, the Issues list and its Fizzy board,
 * the Pull Requests filter, and the workspace's command list (f-105). A centred sheet like
 * `openNamePrompt` — Return commits every field, Escape and an outside click cancel — with the
 * Commands section swapping between a list and an add/edit form in place, rather than opening a second overlay: it stays a descendant of
 * the panel, so the existing outside-click check already treats a click inside
 * it as inside the prompt, and its own Enter is bound to its own fields, never the top-level
 * fields, so it can't fire the outer commit. Escape is one document-level handler for the whole
 * prompt: it cancels the open editor when there is one, and closes the prompt otherwise.
 */
export function openSettingsPrompt(options: SettingsPromptOptions): () => void {
  let commands = [...options.initial.commands]
  /** The command editor's target: an index being edited, `'add'` for a new one, or null when the
   * Commands section shows the plain list. Also decides what the prompt's own Escape does: cancel
   * the open edit, or — with no edit open — close the whole prompt. */
  let editTarget: number | 'add' | null = null

  const commit = (): void => {
    // The inline warning is already showing; saving an address the Browser view cannot load is refused.
    if (!isValidDefaultURLSetting(browserInput.value)) return
    const values: SettingsPromptValues = {
      claudeCommand: claudeInput.value,
      remoteCommand: remoteInput === null ? options.initial.remoteCommand : remoteInput.value,
      ghCommand: ghInput.value,
      browserURL: browserInput.value,
      archiveCommand: archiveInput.value,
      autoPullOnActivate: autoPullInput.checked,
      commands,
      issuesEnabled,
      issueSource,
      fizzyBoardID: boardInput.value,
      pullRequestsFilter,
    }
    close()
    options.onCommit(values)
  }
  const onKeydown = (event: Event): void => {
    if (!(event instanceof KeyboardEvent)) return
    if (event.key === 'Enter') commit()
  }
  const claudeInput = h('input', {
    class: 'settings-prompt__field settings-prompt__field--claude',
    type: 'text',
    value: options.initial.claudeCommand,
    placeholder: options.claudePlaceholder,
    'aria-label': 'Claude Command',
    onKeydown,
  })
  const remoteInput = options.showRemoteCommand
    ? h('input', {
        class: 'settings-prompt__field settings-prompt__field--remote',
        type: 'text',
        value: options.initial.remoteCommand,
        placeholder: 'e.g. orb -m dev-vm',
        'aria-label': 'Remote Command',
        onKeydown,
      })
    : null
  // Shown for every workspace, a plain worktree included, as `WorkspaceSettingsView.swift:127-133` does.
  const ghInput = h('input', {
    class: 'settings-prompt__field settings-prompt__field--gh',
    type: 'text',
    value: options.initial.ghCommand,
    placeholder: 'gh',
    'aria-label': 'gh command',
    onKeydown,
  })
  const browserWarningEl = h('div', { class: 'settings-prompt__browser-warning', role: 'alert' })
  const renderBrowserWarning = (): void => {
    const valid = isValidDefaultURLSetting(browserInput.value)
    browserWarningEl.textContent = valid ? '' : DEFAULT_URL_WARNING
    browserWarningEl.hidden = valid
  }
  const browserInput = h('input', {
    class: 'settings-prompt__field settings-prompt__field--browser',
    type: 'text',
    value: options.initial.browserURL,
    placeholder: 'about:blank',
    'aria-label': 'Default URL',
    onKeydown,
    onInput: () => renderBrowserWarning(),
  })
  renderBrowserWarning()
  const archiveInput = h('input', {
    class: 'settings-prompt__field settings-prompt__field--archive',
    type: 'text',
    value: options.initial.archiveCommand,
    placeholder: 'e.g. npx wp-env stop',
    'aria-label': 'Archive command',
    onKeydown,
  })
  const autoPullInput = h('input', {
    class: 'settings-prompt__checkbox-input',
    type: 'checkbox',
    checked: options.initial.autoPullOnActivate,
  })

  let issueSource = options.initial.issueSource
  let issuesEnabled = options.initial.issuesEnabled
  const issuesControl = segmented('Issues', 'settings-prompt-issues', ISSUES_OPTIONS, issuesEnabled ? issueSource : 'off', (pick) => {
    // Off keeps the source it had, so switching Issues back on returns to the same board.
    issuesEnabled = pick !== 'off'
    if (pick !== 'off') issueSource = pick
    renderIssues()
  })
  const boardInput = h('input', {
    class: 'settings-prompt__field settings-prompt__field--board',
    type: 'text',
    value: options.initial.fizzyBoardID,
    placeholder: 'Fizzy board ID',
    'aria-label': 'Fizzy board ID',
    onKeydown,
  })
  const boardRowEl = h(
    'div',
    { class: 'settings-prompt__row', role: 'group', 'aria-label': 'Board ID' },
    h('label', { class: 'settings-prompt__label' }, 'Board ID'),
    h('div', { class: 'settings-prompt__control' }, boardInput),
  )
  const issuesFooterEl = h('div', { class: 'settings-prompt__checkbox-footer settings-prompt__issues-footer' })
  const renderIssues = (): void => {
    boardRowEl.hidden = !issuesEnabled || issueSource !== 'fizzy'
    issuesFooterEl.textContent = issuesFooter(issuesEnabled ? issueSource : null)
  }
  renderIssues()

  let pullRequestsFilter = options.initial.pullRequestsFilter
  const pullRequestsControl = segmented('Pull Requests', 'settings-prompt-pull-requests', PULL_REQUESTS_OPTIONS, pullRequestsFilter, (filter) => {
    pullRequestsFilter = filter
  })

  const commandsSectionEl = h('div', { class: 'settings-prompt__commands' })
  const renderCommandsSection = (): void => {
    commandsSectionEl.replaceChildren(editTarget === null ? commandsList() : commandEditor(editTarget))
    // Focus has to move after the element is connected to the document — `nameInput.focus()`
    // inside `commandEditor` itself is a no-op, since `replaceChildren`'s argument is built (and
    // returned) before it is attached.
    if (editTarget !== null) commandsSectionEl.querySelector('input')?.focus()
  }

  /** Discards an open edit and returns to the list view. Shared by the editor's own Cancel button
   * and the prompt's top-level Escape (which calls this instead of closing while an edit is open).
   * `claudeInput.focus()` keeps the Enter-commit path reachable — without it, focus stays on the
   * now-removed field and an Enter goes nowhere until the user clicks a field again. */
  const cancelEdit = (): void => {
    editTarget = null
    renderCommandsSection()
    claudeInput.focus()
  }

  function commandsList(): HTMLElement {
    return h(
      'div',
      { class: 'settings-prompt__commands-list' },
      commands.length === 0
        ? h('div', { class: 'settings-prompt__commands-empty' }, 'No commands yet.')
        : h('div', { role: 'list', 'aria-label': 'Commands' }, ...commands.map((command, index) => commandRow(command, index))),
      h(
        'button',
        {
          class: 'settings-prompt__add-command',
          type: 'button',
          onClick: () => {
            editTarget = 'add'
            renderCommandsSection()
          },
        },
        h('i', { class: 'codicon codicon-add', 'aria-hidden': 'true' }),
        'Add Command',
      ),
    )
  }

  function commandRow(command: WorkspaceCommand, index: number): HTMLElement {
    const shortcut = parsedShortcut(command)
    const nameID = crypto.randomUUID()
    return h(
      'div',
      {
        class: 'settings-prompt__command-row',
        role: 'listitem',
        'aria-labelledby': nameID,
        'aria-describedby': shortcut === null ? `${nameID}-command` : `${nameID}-command ${nameID}-shortcut`,
      },
      h(
        'div',
        { class: 'settings-prompt__command-text' },
        h('span', { class: 'settings-prompt__command-name', id: nameID }, command.name),
        h('span', { class: 'settings-prompt__command-command', id: `${nameID}-command` }, command.command),
      ),
      shortcut === null ? null : h('span', { class: 'settings-prompt__command-shortcut', id: `${nameID}-shortcut` }, displayShortcut(shortcut)),
      h(
        'button',
        {
          class: 'settings-prompt__command-edit',
          type: 'button',
          title: `Edit ${command.name}`,
          onClick: () => {
            editTarget = index
            renderCommandsSection()
          },
        },
        'Edit',
      ),
      h(
        'button',
        {
          class: 'settings-prompt__command-delete',
          type: 'button',
          title: `Delete ${command.name}`,
          'aria-label': 'Delete',
          onClick: () => {
            commands = removeCommand(commands, index)
            renderCommandsSection()
          },
        },
        h('i', { class: 'codicon codicon-close', 'aria-hidden': 'true' }),
      ),
    )
  }

  function commandEditor(target: number | 'add'): HTMLElement {
    const existing = target === 'add' ? null : (commands[target] ?? null)
    const excludeIndex = target === 'add' ? null : target
    const taken = shortcutDisplays(commands, excludeIndex)
    const takenNames = new Set(commands.filter((_, index) => index !== excludeIndex).map((command) => command.name))

    const saveEdit = (): void => {
      const state = classifyShortcutField(shortcutInput.value, taken)
      if (!canCommitCommand(nameInput.value, commandInput.value, state, takenNames)) return
      const built = buildCommand(nameInput.value, commandInput.value, shortcutInput.value)
      commands = commitCommand(commands, target, built)
      editTarget = null
      renderCommandsSection()
      claudeInput.focus()
    }
    // No Escape branch here — the top-level document listener (below) already calls `cancelEdit`
    // while an edit is open, and it fires for a keydown anywhere in the prompt, this field included.
    const onFieldKeydown = (event: Event): void => {
      if (!(event instanceof KeyboardEvent)) return
      if (event.key === 'Enter') saveEdit()
    }
    const refresh = (): void => {
      const state = classifyShortcutField(shortcutInput.value, taken)
      const nameTaken = takenNames.has(nameInput.value.trim())
      errorEl.textContent = nameTaken ? 'Another command has this name' : (shortcutFieldMessage(state) ?? '')
      saveButton.disabled = !canCommitCommand(nameInput.value, commandInput.value, state, takenNames)
    }

    const nameInput = h('input', {
      class: 'settings-prompt__field',
      type: 'text',
      value: existing?.name ?? '',
      placeholder: 'Name',
      'aria-label': 'Name',
      onKeydown: onFieldKeydown,
      onInput: refresh,
    })
    const commandInput = h('input', {
      class: 'settings-prompt__field',
      type: 'text',
      value: existing?.command ?? '',
      placeholder: 'Command',
      'aria-label': 'Command',
      onKeydown: onFieldKeydown,
      onInput: refresh,
    })
    const shortcutInput = h('input', {
      class: 'settings-prompt__field',
      type: 'text',
      value: existing?.shortcut ?? '',
      placeholder: 'Shortcut (optional)',
      'aria-label': 'Shortcut',
      onKeydown: onFieldKeydown,
      onInput: refresh,
    })
    const errorEl = h('div', { class: 'settings-prompt__command-error', role: 'alert' })
    const saveButton = h(
      'button',
      { class: 'settings-prompt__command-save', type: 'button', onClick: saveEdit },
      target === 'add' ? 'Add' : 'Save',
    )

    const editorEl = h(
      'div',
      { class: 'settings-prompt__command-editor', role: 'group', 'aria-label': 'Command editor' },
      h('label', { class: 'settings-prompt__label' }, 'Name'),
      nameInput,
      h('label', { class: 'settings-prompt__label' }, 'Command'),
      commandInput,
      h('label', { class: 'settings-prompt__label' }, 'Shortcut'),
      shortcutInput,
      errorEl,
      h(
        'div',
        { class: 'settings-prompt__command-editor-actions' },
        h(
          'button',
          { class: 'settings-prompt__command-cancel', type: 'button', onClick: cancelEdit },
          'Cancel',
        ),
        saveButton,
      ),
    )
    refresh()
    return editorEl
  }

  renderCommandsSection()

  const help = (text: string): HTMLElement => h('div', { class: 'settings-prompt__checkbox-footer' }, text)
  const sectionTitle = (text: string): HTMLElement => h('h3', { class: 'settings-prompt__section' }, text)
  /** A label in the left column; the control and its help text in the right. */
  const row = (label: string, ...control: (Node | null)[]): HTMLElement =>
    h(
      'div',
      { class: 'settings-prompt__row' },
      h('label', { class: 'settings-prompt__label' }, label),
      h('div', { class: 'settings-prompt__control' }, ...control),
    )

  const bodyEl = h(
    'div',
    { class: 'panel-body settings-prompt__body' },
    sectionTitle('Agent'),
    row('Claude Command', claudeInput),
    remoteInput === null ? null : row('Remote Command', remoteInput),
    sectionTitle('Issues & Pull Requests'),
    row('Issues', issuesControl),
    boardRowEl,
    row('Pull Requests', pullRequestsControl, issuesFooterEl),
    row(
      'GitHub CLI',
      ghInput,
      help("Command run for this workspace's GitHub issues, pull requests, and PR checkout. Leave blank for the default gh; set an alias like ghe to reach an enterprise GitHub instance."),
    ),
    sectionTitle('Browser & Lifecycle'),
    row(
      'Default URL',
      browserInput,
      browserWarningEl,
      help('The address the Browser tab opens at when this workspace opens, e.g. http://localhost:3000 for a local dev server. Leave blank for about:blank.'),
    ),
    row(
      'Archive Command',
      archiveInput,
      help("Runs in a worktree's folder before the worktree is archived, to stop what it left running, e.g. docker compose down. New git worktrees copy it; plain worktrees do not, since they share this folder. If it fails, the worktree is archived anyway."),
    ),
    row(
      'Auto-Pull',
      h('label', { class: 'settings-prompt__checkbox' }, autoPullInput, h('span', {}, 'Auto-pull from origin on activate')),
      help('When this workspace becomes active, fast-forward its current branch from origin if that branch tracks an upstream. Only ever fast-forwards (never merges) and does nothing on a diverged or untracked branch; failures are silent.'),
    ),
    sectionTitle('Commands'),
    commandsSectionEl,
  )
  // The header sits outside the scrolling body: inside it, the handle would scroll out of reach.
  const headerEl = h(
    'div',
    { class: 'panel-drag-header' },
    h('div', { class: 'panel-drag-header__title' }, 'Workspace Settings'),
    options.workspaceName === undefined ? null : h('div', { class: 'panel-drag-header__subtitle' }, options.workspaceName),
  )
  const footerEl = h(
    'div',
    { class: 'panel-footer' },
    h('button', { class: 'panel-button settings-prompt__cancel', type: 'button', onClick: () => close() }, 'Cancel'),
    h('button', { class: 'panel-button panel-button--primary settings-prompt__save', type: 'button', onClick: commit }, 'Save'),
  )
  const panelEl = h(
    'div',
    { class: 'settings-prompt__panel', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Workspace Settings' },
    headerEl,
    bodyEl,
    footerEl,
  )
  const el = h('div', { class: 'settings-prompt' }, panelEl)
  dragPanelByHeader(panelEl, headerEl)
  // `mountOverlay`'s own Escape stays gated off (`shouldCloseOnEscape: () => false`) — this handler
  // owns Escape instead, so it always does something: cancel the open edit, or close the prompt.
  const unbindEditorEscape = onDocumentEscape(() => {
    if (editTarget !== null) cancelEdit()
    else close()
  })
  const close = mountOverlay(el, { boundary: panelEl, shouldCloseOnEscape: () => false, onClose: unbindEditorEscape })
  claudeInput.focus()
  claudeInput.select()
  return close
}
