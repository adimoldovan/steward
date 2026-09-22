import { h } from './dom.ts'
import { dragPanelByHeader } from './dragPanel.ts'
import { clampToViewport, mountOverlay, onDocumentEscape } from './overlay.ts'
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

/** Matches `sidebar.css`'s `.settings-prompt` rule, for the same reason `namePrompt.ts` holds its own. */
const PROMPT_WIDTH_PX = 320
/** A guess, used only to place the prompt before it exists to measure.
 * The Commands section can make the real box run to several times this — `max-height:
 * 80vh; overflow-y: auto` in `sidebar.css` bounds how *tall* the box may grow, it does not move
 * it — so `openSettingsPrompt` re-clamps `top` against the element's real height once it is in the
 * DOM and this guess no longer matters. */
const PROMPT_HEIGHT_PX = 120

export interface SettingsPromptValues {
  readonly claudeCommand: string
  readonly remoteCommand: string
  /** The raw field text; trimming is the caller's, like the other command fields. */
  readonly ghCommand: string
  /** The raw field text; trimming is the caller's. Never an invalid address — the prompt refuses to commit one. */
  readonly browserURL: string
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

/** The section footer (`WorkspaceSettingsView.swift:324-332`): a source-dependent prefix, then the pull requests text. */
export function issuesFooter(source: IssueSource): string {
  const prefix =
    source === 'github'
      ? "The issues pane lists this repo's GitHub issues. "
      : 'The issues pane lists cards from the Fizzy board above; enter its board ID. Pull requests stay on GitHub. '
  return (
    prefix +
    "Pull Requests filters the PR pane: Mine shows only PRs you're involved in, All shows every open PR, None hides the pane. Turning Issues off or Pull Requests to None stops that fetch; with both hidden the whole pane disappears, and with just one hidden the other fills the row."
  )
}

/** `PullRequestFilter.allCases`, in the picker's order. */
const PULL_REQUESTS_OPTIONS: ReadonlyArray<readonly [PullRequestFilter, string]> = [
  ['all', 'All'],
  ['mine', 'Mine'],
  ['noPullRequests', 'None'],
]

export interface SettingsPromptOptions {
  readonly initial: SettingsPromptValues
  /**
   * False hides the remote-command field entirely, rather than offering it and dropping what gets
   * typed: a plain worktree shares its parent's folder and depends on Claude session pinning, which
   * a remote prefix breaks (`workspaceMutations.ts`'s cascade guard skips plain worktrees on a *set*
   * for the same reason). The claude-command field is unaffected.
   */
  readonly showRemoteCommand: boolean
  /** What an empty claude field falls back to — the app-wide default (File ▸ Default Claude
   * Command…), which is `claude` unless it has been set. */
  readonly claudePlaceholder: string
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

/** Enabled only when both required fields have real content and any shortcut typed is usable. */
function canCommitCommand(name: string, command: string, state: ShortcutFieldState): boolean {
  if (name.trim() === '' || command.trim() === '') return false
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
 * The workspace settings StewardX honours — the claude command, the OrbStack remote-command prefix,
 * the `gh` command, the Browser's default address, auto-pull, the Issues list and its Fizzy board,
 * the Pull Requests filter, and the workspace's command list (f-105). Same positioned-overlay style
 * as `openNamePrompt` — Return commits every field, Escape and an outside click cancel — with the
 * Commands section swapping between a list and an add/edit form in place, rather than opening a second overlay: it stays a descendant of
 * `el`, so the existing outside-click check (`!el.contains(target)`) already treats a click inside
 * it as inside the prompt, and its own Enter is bound to its own fields, never the top-level
 * fields, so it can't fire the outer commit. Escape is one document-level handler for the whole
 * prompt: it cancels the open editor when there is one, and closes the prompt otherwise.
 */
export function openSettingsPrompt(event: MouseEvent, options: SettingsPromptOptions): () => void {
  event.preventDefault()
  const { left, top: initialTop } = clampToViewport(event.clientX, event.clientY, PROMPT_WIDTH_PX, PROMPT_HEIGHT_PX)
  let top = initialTop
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
      autoPullOnActivate: autoPullInput.checked,
      commands,
      issuesEnabled: issuesInput.checked,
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
    onKeydown,
  })
  const remoteInput = options.showRemoteCommand
    ? h('input', {
        class: 'settings-prompt__field settings-prompt__field--remote',
        type: 'text',
        value: options.initial.remoteCommand,
        placeholder: 'e.g. orb -m dev-vm',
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
  const browserWarningEl = h('div', { class: 'settings-prompt__browser-warning' })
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
  const autoPullInput = h('input', {
    class: 'settings-prompt__checkbox-input',
    type: 'checkbox',
    checked: options.initial.autoPullOnActivate,
  })

  let issueSource = options.initial.issueSource
  const issuesInput = h('input', {
    class: 'settings-prompt__issues',
    type: 'checkbox',
    checked: options.initial.issuesEnabled,
    onChange: () => renderIssues(),
  })
  const sourceInputs = (['github', 'fizzy'] as const).map((source) =>
    h('input', {
      class: `settings-prompt__source settings-prompt__source--${source}`,
      type: 'radio',
      name: 'settings-prompt-issue-source',
      value: source,
      checked: source === issueSource,
      onChange: () => {
        issueSource = source
        renderIssues()
      },
    }),
  )
  const boardInput = h('input', {
    class: 'settings-prompt__field settings-prompt__field--board',
    type: 'text',
    value: options.initial.fizzyBoardID,
    placeholder: 'Fizzy board ID',
    onKeydown,
  })
  const boardRowEl = h('div', { class: 'settings-prompt__board' }, h('label', { class: 'settings-prompt__label' }, 'Board ID'), boardInput)
  const issuesFooterEl = h('div', { class: 'settings-prompt__checkbox-footer settings-prompt__issues-footer' })
  const renderIssues = (): void => {
    const enabled = issuesInput.checked
    for (const input of sourceInputs) input.disabled = !enabled
    boardInput.disabled = !enabled
    boardRowEl.hidden = issueSource !== 'fizzy'
    issuesFooterEl.textContent = issuesFooter(issueSource)
  }
  renderIssues()

  let pullRequestsFilter = options.initial.pullRequestsFilter
  const pullRequestsOptions = PULL_REQUESTS_OPTIONS.map(([filter, title]) =>
    h(
      'label',
      {},
      h('input', {
        class: `settings-prompt__pull-requests settings-prompt__pull-requests--${filter}`,
        type: 'radio',
        name: 'settings-prompt-pull-requests',
        value: filter,
        checked: filter === pullRequestsFilter,
        onChange: () => {
          pullRequestsFilter = filter
        },
      }),
      h('span', {}, title),
    ),
  )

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
        : h('div', {}, ...commands.map((command, index) => commandRow(command, index))),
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
        '+ Add Command',
      ),
    )
  }

  function commandRow(command: WorkspaceCommand, index: number): HTMLElement {
    const shortcut = parsedShortcut(command)
    return h(
      'div',
      { class: 'settings-prompt__command-row' },
      h(
        'div',
        { class: 'settings-prompt__command-text' },
        h('span', { class: 'settings-prompt__command-name' }, command.name),
        h('span', { class: 'settings-prompt__command-command' }, command.command),
      ),
      shortcut === null ? null : h('span', { class: 'settings-prompt__command-shortcut' }, displayShortcut(shortcut)),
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
          onClick: () => {
            commands = removeCommand(commands, index)
            renderCommandsSection()
          },
        },
        'Delete',
      ),
    )
  }

  function commandEditor(target: number | 'add'): HTMLElement {
    const existing = target === 'add' ? null : (commands[target] ?? null)
    const excludeIndex = target === 'add' ? null : target
    const taken = shortcutDisplays(commands, excludeIndex)

    const saveEdit = (): void => {
      const state = classifyShortcutField(shortcutInput.value, taken)
      if (!canCommitCommand(nameInput.value, commandInput.value, state)) return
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
      errorEl.textContent = shortcutFieldMessage(state) ?? ''
      saveButton.disabled = !canCommitCommand(nameInput.value, commandInput.value, state)
    }

    const nameInput = h('input', {
      class: 'settings-prompt__field',
      type: 'text',
      value: existing?.name ?? '',
      placeholder: 'Name',
      onKeydown: onFieldKeydown,
      onInput: refresh,
    })
    const commandInput = h('input', {
      class: 'settings-prompt__field',
      type: 'text',
      value: existing?.command ?? '',
      placeholder: 'Command',
      onKeydown: onFieldKeydown,
      onInput: refresh,
    })
    const shortcutInput = h('input', {
      class: 'settings-prompt__field',
      type: 'text',
      value: existing?.shortcut ?? '',
      placeholder: 'Shortcut (optional)',
      onKeydown: onFieldKeydown,
      onInput: refresh,
    })
    const errorEl = h('div', { class: 'settings-prompt__command-error' })
    const saveButton = h(
      'button',
      { class: 'settings-prompt__command-save', type: 'button', onClick: saveEdit },
      target === 'add' ? 'Add' : 'Save',
    )

    const editorEl = h(
      'div',
      { class: 'settings-prompt__command-editor' },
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

  const bodyEl = h(
    'div',
    { class: 'panel-body settings-prompt__body' },
    h('label', { class: 'settings-prompt__label' }, 'Claude Command'),
    claudeInput,
    options.showRemoteCommand ? h('label', { class: 'settings-prompt__label' }, 'Remote Command') : null,
    remoteInput,
    h('label', { class: 'settings-prompt__label' }, 'Issues & Pull Requests'),
    h('label', { class: 'settings-prompt__checkbox' }, issuesInput, h('span', {}, 'Issues')),
    h(
      'div',
      { class: 'settings-prompt__sources', role: 'radiogroup', 'aria-label': 'Source' },
      h('span', { class: 'settings-prompt__label' }, 'Source'),
      h('label', {}, sourceInputs[0]!, h('span', {}, 'GitHub')),
      h('label', {}, sourceInputs[1]!, h('span', {}, 'Fizzy')),
    ),
    boardRowEl,
    h(
      'div',
      { class: 'settings-prompt__sources', role: 'radiogroup', 'aria-label': 'Pull Requests' },
      h('span', { class: 'settings-prompt__label' }, 'Pull Requests'),
      ...pullRequestsOptions,
    ),
    issuesFooterEl,
    h('label', { class: 'settings-prompt__label' }, 'GitHub CLI'),
    ghInput,
    h(
      'div',
      { class: 'settings-prompt__checkbox-footer' },
      "Command run for this workspace's GitHub issues, pull requests, and PR checkout. Leave blank for the default gh; set an alias like ghe to reach an enterprise GitHub instance.",
    ),
    h('label', { class: 'settings-prompt__label' }, 'Default URL'),
    browserInput,
    browserWarningEl,
    h(
      'div',
      { class: 'settings-prompt__checkbox-footer' },
      'The address the Browser tab opens at when this workspace opens, e.g. http://localhost:3000 for a local dev server. Leave blank for about:blank.',
    ),
    h(
      'label',
      { class: 'settings-prompt__checkbox' },
      autoPullInput,
      h('span', {}, 'Auto-pull from origin on activate'),
    ),
    h(
      'div',
      { class: 'settings-prompt__checkbox-footer' },
      'When this workspace becomes active, fast-forward its current branch from origin if that branch tracks an upstream. Only ever fast-forwards (never merges) and does nothing on a diverged or untracked branch; failures are silent.',
    ),
    h('label', { class: 'settings-prompt__label' }, 'Commands'),
    commandsSectionEl,
  )
  // The header sits outside the scrolling body: inside it, the handle would scroll out of reach.
  const headerEl = h(
    'div',
    { class: 'panel-drag-header' },
    h('div', { class: 'panel-drag-header__title' }, 'Workspace Settings'),
  )
  const footerEl = h(
    'div',
    { class: 'panel-footer' },
    h('button', { class: 'panel-button settings-prompt__cancel', type: 'button', onClick: () => close() }, 'Cancel'),
    h('button', { class: 'panel-button panel-button--primary settings-prompt__done', type: 'button', onClick: commit }, 'Done'),
  )
  const el = h(
    'div',
    { class: 'settings-prompt', style: `left: ${left}px; top: ${top}px` },
    headerEl,
    bodyEl,
    footerEl,
  )
  dragPanelByHeader(el, headerEl)
  // `mountOverlay`'s own Escape stays gated off (`shouldCloseOnEscape: () => false`) — this handler
  // owns Escape instead, so it always does something: cancel the open edit, or close the prompt.
  const unbindEditorEscape = onDocumentEscape(() => {
    if (editTarget !== null) cancelEdit()
    else close()
  })
  const close = mountOverlay(el, { shouldCloseOnEscape: () => false, onClose: unbindEditorEscape })
  // Re-clamp against the element's real height now that it's laid out:
  // the Commands section can make the box far taller than `PROMPT_HEIGHT_PX` guessed, and a
  // right-click low in the sidebar would otherwise place the bottom of the box below the
  // viewport with no way to scroll a `position: fixed` element into view.
  const measuredHeight = el.getBoundingClientRect().height
  if (measuredHeight > 0) {
    top = clampToViewport(event.clientX, event.clientY, PROMPT_WIDTH_PX, measuredHeight).top
    el.style.top = `${top}px`
  }
  claudeInput.focus()
  claudeInput.select()
  return close
}
