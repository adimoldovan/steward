import { h, type View } from './dom.ts'
import { DEFAULT_CLAUDE_COMMAND } from '../shared/claudeCommand.ts'
import { DEFAULT_START_COMMANDS } from '../shared/startCommands.ts'

/**
 * The home view's StewardX Settings section: the app-wide settings, as opposed to a workspace's own.
 * A field saves on `change` — Return, or leaving it. Trimming, and reading blank as the default, is main's.
 */
export class AppSettingsView implements View {
  readonly el: HTMLElement
  private readonly claudeInput: HTMLInputElement
  private readonly issueInput: HTMLInputElement
  private readonly pullRequestInput: HTMLInputElement
  private loadGeneration = 0
  /** Saves run one after another, and a read waits for them: main's read does not queue behind its
   *  writes, so a read sent just after a blur could return the old file and put it back in the field. */
  private pendingSave: Promise<void> = Promise.resolve()

  /** `onClaudeCommandSaved` runs once the default Claude command is written, so the sidebar can re-read it. */
  constructor(onClaudeCommandSaved: () => void) {
    const { uiState } = window.stewardx
    const field = (placeholder: string, label: string, save: () => Promise<void>): HTMLInputElement =>
      h('input', {
        class: 'settings-prompt__field',
        type: 'text',
        placeholder,
        'aria-label': label,
        // Until a read works: a blank start command saves as the default, so saving one field from
        // empty inputs would reset the other.
        disabled: true,
        onChange: () => {
          this.pendingSave = this.pendingSave.then(save).catch((error: unknown) => {
            console.warn(`Saving ${label} failed`, error)
          })
        },
      })
    const saveStart = (): Promise<void> =>
      uiState.setStartCommands({ issue: this.issueInput.value, pullRequest: this.pullRequestInput.value })
    this.claudeInput = field(DEFAULT_CLAUDE_COMMAND, 'Default Claude Command', () =>
      uiState.setDefaultClaudeCommand(this.claudeInput.value).then(onClaudeCommandSaved),
    )
    this.issueInput = field(DEFAULT_START_COMMANDS.issue, 'Issue Command', saveStart)
    this.pullRequestInput = field(DEFAULT_START_COMMANDS.pullRequest, 'Pull Request Command', saveStart)
    const label = (text: string): HTMLElement => h('label', { class: 'settings-prompt__label' }, text)
    const footer = (text: string): HTMLElement => h('div', { class: 'settings-prompt__checkbox-footer' }, text)
    this.el = h(
      'section',
      { class: 'app-settings', 'aria-label': 'StewardX Settings' },
      h('h2', { class: 'home-view__heading' }, 'StewardX Settings'),
      label('Default Claude Command'),
      this.claudeInput,
      footer('What a workspace with no Claude command of its own runs, e.g. sv claude. Remote workspaces ignore it.'),
      label('Issue Command'),
      this.issueInput,
      footer("Sent to Claude, with the issue's id (g-34, f-113), by an issue's Implement in New Worktree."),
      label('Pull Request Command'),
      this.pullRequestInput,
      footer("Sent to Claude, with the pull request's number, by a pull request's Review in New Worktree."),
    )
  }

  /** Fills the fields from main. A field with focus is left alone, so a re-read never eats typing. */
  async load(): Promise<void> {
    const generation = (this.loadGeneration += 1)
    const saves = this.pendingSave
    await saves
    if (generation !== this.loadGeneration) return
    const { uiState } = window.stewardx
    const [claudeCommand, start] = await Promise.all([uiState.defaultClaudeCommand(), uiState.startCommands()])
    if (generation !== this.loadGeneration) return
    // A save queued during the read may have landed after it, so its answer may be older than the fields.
    if (saves !== this.pendingSave) return this.load()
    for (const [input, value] of [
      [this.claudeInput, claudeCommand],
      [this.issueInput, start.issue],
      [this.pullRequestInput, start.pullRequest],
    ] as const) {
      if (document.activeElement !== input) input.value = value
      input.disabled = false
    }
  }

  focus(): void {
    this.claudeInput.focus()
    this.claudeInput.select()
  }

  dispose(): void {
    this.el.remove()
  }
}
